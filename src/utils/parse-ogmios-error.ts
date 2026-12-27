import { ProviderError } from "@meshsdk/common";

import { shorten } from "./parse-http-error";

/** The `error` of a JSON-RPC answer of Ogmios */
export type OgmiosError = { code?: number; message?: string; data?: unknown };

/** The message of an Ogmios error with the `data` that it refers the reader to */
export const ogmiosErrorText = ({ message, data }: OgmiosError): string =>
  [message, data === undefined ? undefined : shorten(JSON.stringify(data))]
    .filter(Boolean)
    .join(" ") || "Ogmios gave an error without a message";

export const ogmiosErrorKind = (
  code = 0,
  submission = false,
): ProviderError["kind"] => {
  // The node lags behind, the era has just changed, or Ogmios failed: it may pass by itself
  if (code === 3003 || code === 3005 || code === -32603) return "unavailable";
  if (code === -32601) return "unsupported";
  // The ledger rules, a script context that cannot be built, bytes that do not decode
  const refused = (code >= 3100 && code < 4000) || code === 3004;
  if (submission && (refused || code === -32602)) return "rejected";
  return "invalidRequest";
};

/** What to throw for an answer of Ogmios with an error */
export const parseOgmiosError = (
  answer: { error: OgmiosError },
  submission?: boolean,
): ProviderError =>
  new ProviderError(ogmiosErrorText(answer.error), {
    kind: ogmiosErrorKind(answer.error.code, submission),
    body: answer,
  });
