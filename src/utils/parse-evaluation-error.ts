import {
  Budget,
  ProviderError,
  RedeemerTagType,
  ScriptEvaluationError,
} from "@meshsdk/common";
import { deserializeTx } from "@meshsdk/core-cst";

import { parseHttpError, shorten } from "./parse-http-error";
import { ogmiosErrorKind, ogmiosErrorText } from "./parse-ogmios-error";

/** The words of the providers for what a script is run for */
const TAGS = new Map<string, RedeemerTagType>([
  ["spend", "SPEND"],
  ["mint", "MINT"],
  ["cert", "CERT"],
  ["certificate", "CERT"],
  ["publish", "CERT"],
  ["reward", "REWARD"],
  ["withdraw", "REWARD"],
  ["withdrawal", "REWARD"],
  ["vote", "VOTE"],
  ["voting", "VOTE"],
  ["propose", "PROPOSE"],
  ["proposing", "PROPOSE"],
]);

/** The redeemer tag for a provider's word */
export const toRedeemerTag = (purpose: string): RedeemerTagType => {
  const tag = TAGS.get(purpose.toLowerCase());
  if (!tag) throw new Error(`Unknown redeemer tag: ${purpose}`);
  return tag;
};

type Reason = { message: string; logs: string[]; budget?: Budget };

/** A failed script, and why it failed */
type Failure = Reason & { purpose: string; index: number };

/** Ogmios 6 has a list of them */
const failuresOf6 = (
  list: {
    validator: { purpose: string; index: number };
    error: { code: number; message: string; data?: any };
  }[],
): Failure[] =>
  list.map(({ validator, error }) => {
    const { validationError, reason, traces, budgetUsed } = error.data ?? {};
    return {
      purpose: validator.purpose,
      index: validator.index,
      message: validationError ?? reason ?? ogmiosErrorText(error),
      logs: traces ?? [],
      ...(budgetUsed && {
        budget: { mem: budgetUsed.memory, steps: budgetUsed.cpu },
      }),
    };
  });

/** Ogmios 5 has them by redeemer, each with one reason or a list: `{ "spend:0": [reason] }` */
const failuresOf5 = (byRedeemer: Record<string, any>): Failure[] =>
  Object.entries(byRedeemer).map(([redeemer, value]) => {
    const [purpose = "", index] = redeemer.split(":");
    const reasons: Record<string, any>[] = [value].flat();
    // A reason is an object with one field: `{ "validatorFailed": { error, traces } }`
    const details = reasons.map((reason) => Object.values(reason)[0]);
    return {
      purpose,
      index: Number(index),
      message: details
        .map(
          (detail, i) =>
            detail?.error ?? detail?.reason ?? JSON.stringify(reasons[i]),
        )
        .join("; "),
      logs: details.flatMap((detail) => detail?.traces ?? []),
    };
  });

/** What a script is run for, by the number of the tag in a transaction */
const PURPOSES = ["spend", "mint", "cert", "reward", "vote", "propose"];

/** The redeemer of a transaction with only one */
const onlyRedeemer = (tx: string): { purpose: string; index: number }[] => {
  try {
    const redeemers =
      deserializeTx(tx).witnessSet().redeemers()?.values() ?? [];
    const purpose = PURPOSES[redeemers[0]?.tag() ?? -1];
    return purpose && redeemers.length === 1
      ? [{ purpose, index: Number(redeemers[0]!.index()) }]
      : [];
  } catch {
    return [];
  }
};

const withLogs = ({ message, logs }: Reason): string =>
  logs.length > 0 ? `${message}\nLogs: ${logs.join("\n")}` : message;

const scriptsFailed = (failures: Failure[], cause: unknown) =>
  new ScriptEvaluationError(
    failures
      .map(({ purpose, index, ...reason }) => {
        const tag = TAGS.get(purpose) ?? purpose.toUpperCase();
        return `${tag} ${index}: ${withLogs(reason)}`;
      })
      .join("\n"),
    failures.flatMap(({ purpose, ...failure }) => {
      const tag = TAGS.get(purpose);
      return tag ? [{ tag, ...failure }] : [];
    }),
    { cause },
  );

/**
 * What to throw when a provider does not say which script failed. In a transaction with only one
 * redeemer it is the script of that one.
 */
export const scriptFailed = (
  reason: Reason,
  tx: string,
  cause: unknown,
): ScriptEvaluationError => {
  const failures = onlyRedeemer(tx).map((script) => ({ ...script, ...reason }));
  if (failures.length > 0) return scriptsFailed(failures, cause);
  return new ScriptEvaluationError(
    `A script failed, and the provider does not say which: ${withLogs(reason)}`,
    [],
    { cause },
  );
};

/**
 * The failure in an answer: `error` of Ogmios 6, `result.EvaluationFailure` of Ogmios 5, or
 * either of them as text in the `message` of another answer, which is what Yaci Store sends.
 */
const failureIn = (answer: any): Record<string, any> | undefined => {
  const { error, result, message } = answer ?? {};
  for (const failure of [error, result?.EvaluationFailure]) {
    if (typeof failure === "object" && failure) return failure;
  }
  if (typeof message !== "string") return undefined;
  try {
    return failureIn(JSON.parse(message));
  } catch {
    return undefined;
  }
};

const readFailure = (error: ProviderError, tx: string): Error => {
  const { status, body, cause } = error;
  // Only a 400, or a 200 (it has no status here), is about the transaction
  const found = (status ?? 400) === 400 ? failureIn(body) : undefined;
  if (!found) return error;

  const { ScriptFailures, code, message, data } = found;
  if (ScriptFailures || code === 3010) {
    const failures = ScriptFailures
      ? failuresOf5(ScriptFailures)
      : failuresOf6(data ?? []);
    // These are about the whole transaction: no script has run, whichever one Ogmios names
    const general = failures.find(({ message }) =>
      /^(Unknown transaction input|Uncomputable slot arithmetic)/.test(message),
    );
    if (general) {
      const text = shorten(general.message);
      const kind = "invalidRequest";
      return new ProviderError(text, { kind, status, body, cause });
    }
    if (failures.length > 0) return scriptsFailed(failures, error);
    const reason = { message: message ?? "no reason given", logs: [] };
    return scriptFailed(reason, tx, error);
  }
  // The evaluator inside Yaci Store: a text for the first script that failed
  const isStore = typeof (body as { message?: unknown }).message === "string";
  if (isStore && code === undefined && typeof message === "string") {
    const [, reason = message, logs] =
      /^(.*?)\nlogs: (.*)$/s.exec(message) ?? [];
    return scriptFailed(
      { message: reason, logs: logs ? logs.split("\n") : [] },
      tx,
      error,
    );
  }
  return new ProviderError(
    code === undefined && message === undefined
      ? JSON.stringify(found)
      : ogmiosErrorText(found),
    {
      kind: found.NotEnoughSynced ? "unavailable" : ogmiosErrorKind(code),
      status,
      body,
      cause,
    },
  );
};

/**
 * What to throw for a failed evaluation: a `ScriptEvaluationError` when scripts have failed, with
 * an entry for each of those that the provider names; for all else, such as a malformed
 * transaction, a `ProviderError`.
 * @param failure What the request was rejected with, or an answer without budgets
 * @param tx The transaction that was to be evaluated
 */
export const parseEvaluationError = (failure: unknown, tx: string): Error => {
  const error = parseHttpError(failure);
  if (!ProviderError.is(error)) return error;
  try {
    return readFailure(error, tx);
  } catch {
    // An answer in a form not known here: its text says what there is to say
    return error;
  }
};
