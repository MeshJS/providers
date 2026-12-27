import { readFileSync } from "node:fs";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { join } from "node:path";

import { ProviderError, ScriptEvaluationError } from "@meshsdk/common";
import {
  BlockfrostProvider,
  IagonInsightProvider,
  KoiosProvider,
  NexusProvider,
  OgmiosProvider,
  U5CProvider,
  YaciProvider,
} from "@meshsdk/provider";

const recorded = JSON.parse(
  readFileSync(join(__dirname, "fixtures/evaluations.json"), "utf8"),
);

const ONE_OF_TWO = "one of two spends fails";
const EVERY = "every purpose fails";
const BUDGET = "a script runs out of its budget";
const NO_INPUT = "an input does not exist";
const ONLY = "the only script fails";
const V1 = "a V1 script beside an inline datum";
const HORIZON = "the validity ends beyond the horizon";
const SUCCESS = "every purpose succeeds";

const txOf = (name: string): string => recorded.transactions[name];
const ownTxOf = (name: string): string =>
  recorded.transactions[`${name} (own evaluator)`] ?? txOf(name);

/** A transaction that has one redeemer, with the given tag number and index */
const txWithRedeemer = (tag: number, index: number) =>
  `84a3008001800200a1058184${`0${tag}0${index}`}d87980820101f5f6`;

type Answer = { status: number; body: unknown } | "hang up";
type Request = { url: string; type?: string; body: string };

let server: Server;
let url: string;
let requests: Request[];
let answer: (request: Request) => Answer;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const request = {
        url: req.url!,
        type: req.headers["content-type"],
        body,
      };
      requests.push(request);
      const reply = answer(request);
      if (reply === "hang up") return req.socket.destroy();
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

beforeEach(() => {
  requests = [];
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const reply = (status: number, body: unknown) => {
  answer = () => ({ status, body });
};

/** What Yaci Store serves, asked for by either of the providers that can */
const STORE_CLIENTS = [
  ["YaciProvider", () => new YaciProvider(url)],
  ["BlockfrostProvider", () => new BlockfrostProvider(url)],
] as const;

/** An answer of Yaci Store that carries the failure of its evaluator as text */
const storeFailure = (failure: unknown) => ({
  status_code: 400,
  error: "Bad Request",
  message: JSON.stringify({ result: { EvaluationFailure: failure } }),
});

const realWebSocket = globalThis.WebSocket;

const useOgmios = (message: unknown) => {
  globalThis.WebSocket = class {
    private listeners: Record<string, (event: unknown) => void> = {};
    constructor() {
      setImmediate(() => this.listeners.open?.({}));
    }
    addEventListener(event: string, listener: (event: unknown) => void) {
      this.listeners[event] = listener;
    }
    send() {
      setImmediate(() =>
        this.listeners.message?.({ data: JSON.stringify(message) }),
      );
    }
    close() {}
  } as unknown as typeof WebSocket;
  return new OgmiosProvider("ws://ogmios.invalid");
};

afterEach(() => {
  globalThis.WebSocket = realWebSocket;
});

const rejectionOf = (promise: Promise<unknown>): Promise<any> =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error) => error,
  );

const scriptError = async (
  promise: Promise<unknown>,
): Promise<ScriptEvaluationError> => {
  const error = await rejectionOf(promise);
  expect(ScriptEvaluationError.is(error)).toBe(true);
  return error;
};

const notAScriptError = async (
  promise: Promise<unknown>,
): Promise<ProviderError> => {
  const error = await rejectionOf(promise);
  expect(ScriptEvaluationError.is(error)).toBe(false);
  expect(ProviderError.is(error)).toBe(true);
  return error;
};

const SCRIPT_ERROR =
  "An error has occurred:\nThe machine terminated because of an error, " +
  "either from a built-in function or from an explicit use of 'error'.\n" +
  "Caused by: (error)";

const failed = (tag: string, index: number, ...logs: string[]) => ({
  tag,
  index,
  message: SCRIPT_ERROR,
  logs,
});

/** The failed scripts in the recorded answers of Ogmios */
const NAMED: [string, object[]][] = [
  [ONE_OF_TWO, [failed("SPEND", 1, "not the owner")]],
  [
    EVERY,
    [
      failed("SPEND", 0, "not the owner"),
      failed("SPEND", 1, "deadline passed"),
      failed("MINT", 0, "not the owner"),
      failed("CERT", 0, "not the owner"),
      failed("REWARD", 0, "not the owner"),
    ],
  ],
  [
    BUDGET,
    [
      {
        tag: "SPEND",
        index: 0,
        message: expect.stringContaining("overspending the budget"),
        logs: [],
      },
    ],
  ],
  [
    NO_INPUT,
    [
      {
        tag: "SPEND",
        index: 0,
        message: expect.stringMatching(/^Extraneous .*extraneousRedeemers/s),
        logs: [],
      },
    ],
  ],
  [ONLY, [failed("SPEND", 0, "not the owner")]],
  [
    V1,
    [
      {
        tag: "MINT",
        index: 0,
        message:
          "Inline datums not supported in plutus:v1. Use plutus:v2 or higher.",
        logs: [],
      },
    ],
  ],
];

const expectEachNamed = (message: string, failures: any[]) => {
  for (const { tag, index } of failures) {
    expect(message).toContain(`${tag} ${index}: `);
  }
};

describe.each(STORE_CLIENTS)("%s with Yaci Store and Ogmios", (_, client) => {
  it.each(NAMED)("names the scripts when %s", async (name, failures) => {
    const { status, body } = recorded.yaciWithOgmios[name];
    reply(status, body);

    const error = await scriptError(client().evaluateTx(txOf(name)));

    expect(error.failures).toEqual(failures);
    expectEachNamed(error.message, error.failures);
    const cause = error.cause as ProviderError;
    expect(ProviderError.is(cause)).toBe(true);
    expect(cause.status).toBe(400);
    expect(cause.body).toEqual(body);
  });

  it("puts the traces of a script into the message", async () => {
    const { status, body } = recorded.yaciWithOgmios[ONE_OF_TWO];
    reply(status, body);

    const error = await scriptError(client().evaluateTx(txOf(ONE_OF_TWO)));

    expect(error.message).toBe(`SPEND 1: ${SCRIPT_ERROR}\nLogs: not the owner`);
  });

  it("blames no script for a validity beyond the horizon", async () => {
    const { status, body } = recorded.yaciWithOgmios[HORIZON];
    reply(status, body);

    const error = await notAScriptError(client().evaluateTx(txOf(HORIZON)));

    expect(error).toMatchObject({ kind: "invalidRequest", status: 400, body });
    expect(error.message).toMatch(/^Uncomputable slot arithmetic; /);
  });
});

const OWN_REASON = {
  message:
    "Error evaluated\nat :1:0 - 1:0\n" +
    "spent budget: { mem: 0.001132, cpu: 0.219598 }",
  logs: ["not the owner"],
};

describe.each(STORE_CLIENTS)(
  "%s with the evaluator of Yaci Store",
  (_, client) => {
    const evaluate = (name: string, tx = ownTxOf(name)) => {
      const { status, body } = recorded.yaciWithItsOwnEvaluator[name];
      reply(status, body);
      return client().evaluateTx(tx);
    };

    it("gives the failure to the only redeemer", async () => {
      const error = await scriptError(evaluate(ONLY));

      expect(error.failures).toEqual([
        { tag: "SPEND", index: 0, ...OWN_REASON },
      ]);
      expect(error.message).toContain("SPEND 0: Error evaluated");
      const cause = error.cause as ProviderError;
      expect(ProviderError.is(cause)).toBe(true);
      expect(cause.status).toBe(400);
      expect(cause.body).toEqual(recorded.yaciWithItsOwnEvaluator[ONLY].body);
    });

    it.each([ONE_OF_TWO, EVERY])(
      "says that the script is not known when %s",
      async (name) => {
        const error = await scriptError(evaluate(name));

        expect(error.failures).toEqual([]);
        expect(error.message).toContain("the provider does not say which");
        expect(error.message).toContain("Logs: not the owner");
        expect((error.cause as ProviderError).status).toBe(400);
      },
    );

    it.each([
      ["SPEND", 0],
      ["MINT", 1],
      ["CERT", 2],
      ["REWARD", 3],
      ["VOTE", 4],
      ["PROPOSE", 5],
    ])("reads a %s redeemer from the transaction", async (tag, number) => {
      const error = await scriptError(
        evaluate(ONLY, txWithRedeemer(number, 2)),
      );

      expect(error.failures).toEqual([{ tag, index: 2, ...OWN_REASON }]);
    });

    it("names no script for a transaction it cannot read", async () => {
      const error = await scriptError(evaluate(ONLY, "00"));

      expect(error.failures).toEqual([]);
      expect(error.message).toContain("does not say which");
    });

    it("rejects a missing input as a ProviderError", async () => {
      const error = await notAScriptError(evaluate(NO_INPUT));

      expect(error).toMatchObject({
        kind: "unavailable",
        status: 500,
        message: "Error evaluating transaction",
      });
    });
  },
);

const MALFORMED = recorded.blockfrost.deserialisation_fault.v6;

describe.each(STORE_CLIENTS)("%s with a malformed transaction", (_, client) => {
  it("rejects with a ProviderError", async () => {
    reply(400, storeFailure(MALFORMED.error));

    const error = await notAScriptError(client().evaluateTx("00"));

    expect(error).toMatchObject({ kind: "invalidRequest", status: 400 });
    expect(error.message).toContain("Invalid transaction");
  });

  it("rejects a refusal in plain words as a ProviderError", async () => {
    const message = "Invalid hexadecimal digit: z";
    reply(400, { status_code: 400, error: "Bad Request", message });

    const error = await notAScriptError(client().evaluateTx("zz"));

    expect(error).toMatchObject({ status: 400, message });
  });
});

describe("OgmiosProvider", () => {
  const evaluate = (name: string) =>
    useOgmios(recorded.ogmios[name]).evaluateTx(txOf(name));

  it.each(NAMED)("names the scripts when %s", async (name, failures) => {
    const error = await scriptError(evaluate(name));

    expect(error.failures).toEqual(failures);
    expectEachNamed(error.message, error.failures);
    const cause = error.cause as ProviderError;
    expect(ProviderError.is(cause)).toBe(true);
    expect(cause.body).toEqual(recorded.ogmios[name]);
  });

  it("blames no script for a validity beyond the horizon", async () => {
    const answer = structuredClone(recorded.ogmios[HORIZON]);
    // Ogmios ends the reason with thousands of characters about its own code
    for (const { error } of answer.error.data) {
      error.data.reason = error.data.reason.padEnd(7_459, "x");
    }

    const error = await notAScriptError(
      useOgmios(answer).evaluateTx(txOf(HORIZON)),
    );

    expect(error.kind).toBe("invalidRequest");
    expect(error.message).toMatch(/^Uncomputable slot arithmetic; .*…$/);
    expect(error.message.length).toBeLessThan(2_100);
  });

  it("rejects a malformed transaction as a ProviderError", async () => {
    const error = await notAScriptError(useOgmios(MALFORMED).evaluateTx("00"));

    expect(error.kind).toBe("invalidRequest");
    expect(error.message).toContain("Invalid transaction");
  });
});

const budget = { mem: 1232, steps: 235598 };
const BUDGETS = ["SPEND", "MINT", "CERT", "REWARD"].map((tag) => ({
  tag,
  index: 0,
  budget,
}));

describe("budgets of a successful evaluation", () => {
  it.each(STORE_CLIENTS)("are given by %s", async (_, client) => {
    for (const [evaluator, tx] of [
      ["yaciWithOgmios", txOf(SUCCESS)],
      ["yaciWithItsOwnEvaluator", ownTxOf(SUCCESS)],
    ] as const) {
      const { status, body } = recorded[evaluator][SUCCESS];
      reply(status, body);

      await expect(client().evaluateTx(tx)).resolves.toEqual(BUDGETS);
    }
  });

  it("are given by OgmiosProvider", async () => {
    const provider = useOgmios(recorded.ogmios[SUCCESS]);

    await expect(provider.evaluateTx(txOf(SUCCESS))).resolves.toEqual(BUDGETS);
  });

  it.each(STORE_CLIENTS)(
    "are refused by %s for an unknown purpose",
    async (_, client) => {
      reply(200, {
        result: {
          EvaluationResult: { "guard:0": { memory: 1, steps: 2 } },
        },
      });

      await expect(client().evaluateTx("00")).rejects.toThrow(
        "Unknown redeemer tag: guard",
      );
    },
  );

  it("are refused by OgmiosProvider for an unknown purpose", async () => {
    const provider = useOgmios({
      result: [
        {
          validator: { index: 0, purpose: "guard" },
          budget: { memory: 1, cpu: 2 },
        },
      ],
    });

    await expect(provider.evaluateTx("00")).rejects.toThrow(
      "Unknown redeemer tag: guard",
    );
  });
});

describe("BlockfrostProvider with answers of version 5", () => {
  const hosted = recorded.blockfrost;
  const provider = () => new BlockfrostProvider(url);
  const VERSION_6 = "/utils/txs/evaluate?version=6";

  const inTurn = (first: unknown, second: Answer) => {
    answer = ({ url }) =>
      url === VERSION_6 ? second : { status: 200, body: first };
  };

  it.each([
    ["spend_success", [["SPEND", 1765011, 384793937]]],
    ["mint_success", [["MINT", 585506, 147083646]]],
    [
      "multi_purpose_success",
      [
        ["SPEND", 8994, 3193105],
        ["MINT", 713992, 180490034],
      ],
    ],
    ["hello_success", [["SPEND", 15694, 3776164]]],
    ["no_script", []],
  ] as [string, [string, number, number][]][])(
    "gives the budgets of %s",
    async (name, budgets) => {
      reply(200, hosted[name].v5);

      await expect(provider().evaluateTx("00")).resolves.toEqual(
        budgets.map(([tag, mem, steps]) => ({
          tag,
          index: 0,
          budget: { mem, steps },
        })),
      );
    },
  );

  const extra = (purpose: string) => `{"extraRedeemers":["${purpose}:0"]}`;
  const missing = (purpose: string) =>
    `{"missingRequiredScripts":{"missing":["${purpose}:0"]}}`;

  it.each([
    ["spend_unknown_input_extraneous", "SPEND", extra("spend")],
    ["withdraw_key_extraneous", "REWARD", extra("withdraw")],
    ["withdraw_script_missing", "REWARD", missing("withdrawal")],
    ["publish_key_extraneous", "CERT", extra("publish")],
    ["publish_script_missing", "CERT", missing("certificate")],
  ])("names the script of %s", async (name, tag, message) => {
    reply(200, hosted[name].v5);

    const error = await scriptError(provider().evaluateTx(txOf(ONLY)));

    expect(error.failures).toEqual([{ tag, index: 0, message, logs: [] }]);
    expect(error.message).toBe(`${tag} 0: ${message}`);
    expect((error.cause as ProviderError).body).toEqual(hosted[name].v5);
    expect(requests).toHaveLength(1);
  });

  it.each(["v5", "v6"])(
    "blames no script for an input that is not there (%s)",
    async (version) => {
      reply(200, hosted.spend_missing_input_context[version]);

      const error = await notAScriptError(provider().evaluateTx(txOf(ONLY)));

      expect(error.kind).toBe("invalidRequest");
      expect(error.message).toBe(
        "Unknown transaction input (missing from UTxO set): " +
          "ec6eb047f74e5412c116a819cdd43f1c" +
          "27a29f2871241453019637b850461b43#0",
      );
      expect(requests).toHaveLength(1);
    },
  );

  it("joins the reasons and traces of a script with several", async () => {
    reply(200, {
      result: {
        EvaluationFailure: {
          ScriptFailures: {
            "mint:1": [
              { validatorFailed: { error: "boom", traces: ["a", "b"] } },
              { extraRedeemers: ["mint:1"] },
            ],
          },
        },
      },
    });

    const error = await scriptError(provider().evaluateTx("00"));

    expect(error.failures).toEqual([
      {
        tag: "MINT",
        index: 1,
        message: 'boom; {"extraRedeemers":["mint:1"]}',
        logs: ["a", "b"],
      },
    ]);
  });

  it("asks version 6 for the scripts that version 5 leaves out", async () => {
    const tx = txOf(EVERY);
    inTurn(hosted.hello_validation_failure.v5, {
      status: 200,
      body: recorded.ogmios[EVERY],
    });

    const error = await scriptError(provider().evaluateTx(tx));

    expect(error.failures).toEqual(NAMED.find(([n]) => n === EVERY)![1]);
    expect(requests.map(({ url }) => url)).toEqual([
      "/utils/txs/evaluate/utxos",
      VERSION_6,
    ]);
    expect(requests[1]).toMatchObject({ type: "application/cbor", body: tx });
  });

  it("reads a version 6 answer that comes with status 400", async () => {
    inTurn(hosted.hello_validation_failure.v5, {
      status: 400,
      body: hosted.hello_validation_failure.v6,
    });

    const error = await scriptError(provider().evaluateTx(txOf(ONLY)));

    expect(error.failures).toEqual([failed("SPEND", 0)]);
  });

  const SECOND: [string, Answer][] = [
    ["fails with status 500", { status: 500, body: { message: "down" } }],
    ["gets no answer", "hang up"],
    ["succeeds", { status: 200, body: hosted.hello_success.v6 }],
    ["cannot evaluate", { status: 200, body: hosted.incompatible_era.v6 }],
  ];

  it.each(SECOND)(
    "goes by the first answer when the second request %s",
    async (_, second) => {
      inTurn(hosted.hello_validation_failure.v5, second);

      const error = await scriptError(provider().evaluateTx(txOf(ONLY)));

      expect(error.failures).toEqual([
        { tag: "SPEND", index: 0, message: "no reason given", logs: [] },
      ]);
      expect((error.cause as ProviderError).body).toEqual(
        hosted.hello_validation_failure.v5,
      );
      expect(requests).toHaveLength(2);
    },
  );

  it.each([
    [
      "UTxOs",
      [
        {
          input: { txHash: "ab".repeat(32), outputIndex: 0 },
          output: {
            address: "addr_test1unused",
            amount: [{ unit: "lovelace", quantity: "5000000" }],
          },
        },
      ],
      undefined,
    ],
    ["transactions", undefined, [txOf(SUCCESS)]],
  ])("asks only once with additional %s", async (_, utxos, txs) => {
    reply(200, hosted.hello_validation_failure.v5);

    const error = await scriptError(
      provider().evaluateTx(txOf(EVERY), utxos, txs),
    );

    expect(error.failures).toEqual([]);
    expect(error.message).toContain("does not say which");
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["incompatible_era", '{"IncompatibleEra":"Mary"}'],
    ["deserialisation_fault", "Deserialisation failure"],
    ["odd_length_hex_fault", "failed to decode payload"],
  ])("rejects %s as a ProviderError", async (name, text) => {
    reply(200, hosted[name].v5);

    const error = await notAScriptError(provider().evaluateTx("00"));

    expect(error.kind).toBe("invalidRequest");
    expect(error.message).toContain(text);
    expect(requests).toHaveLength(1);
  });
});

describe.each([
  ["NexusProvider", () => new NexusProvider(url)],
  ["KoiosProvider", () => new KoiosProvider(url)],
])("%s with a JSON-RPC error", (_, client) => {
  it.each([400, 200])(
    "names the scripts of an answer with status %i",
    async (status) => {
      reply(status, recorded.ogmios[EVERY]);

      const error = await scriptError(client().evaluateTx(txOf(EVERY)));

      expect(error.failures).toEqual(NAMED.find(([n]) => n === EVERY)![1]);
      expectEachNamed(error.message, error.failures);
      expect((error.cause as ProviderError).body).toEqual(
        recorded.ogmios[EVERY],
      );
    },
  );

  it("names no script for an answer with status 503", async () => {
    reply(503, { error: { message: "The evaluator is starting" } });

    const error = await notAScriptError(client().evaluateTx(txOf(ONLY)));

    expect(error).toMatchObject({ kind: "unavailable", status: 503 });
  });

  it("rejects another code as a ProviderError", async () => {
    reply(400, MALFORMED);

    const error = await notAScriptError(client().evaluateTx("00"));

    expect(error).toMatchObject({ kind: "invalidRequest", status: 400 });
  });

  it("names no script for an error without a code", async () => {
    const message = "The service does not take this transaction";
    reply(400, { error: { message } });

    const error = await notAScriptError(client().evaluateTx(txOf(ONLY)));

    expect(error).toMatchObject({ kind: "invalidRequest", message });
  });
});

describe("KoiosProvider with an answer of status 200", () => {
  it.each([
    ["nothing but the envelope", { jsonrpc: "2.0", id: null }],
    ["a null result", { jsonrpc: "2.0", result: null }],
    ["a result that is no list", { jsonrpc: "2.0", result: {} }],
    ["a text", "OK"],
  ])("rejects %s", async (_, body) => {
    reply(200, body);

    const provider = new KoiosProvider(url);

    await notAScriptError(provider.evaluateTx("00"));
  });
});

describe("IagonInsightProvider", () => {
  const provider = () => new IagonInsightProvider("key", url);

  it.each([
    ["an HTML page", "<html></html>"],
    ["an empty object", {}],
    ["null", null],
  ])("does not read %s as budgets", async (_, page) => {
    reply(200, page);

    const error = await notAScriptError(provider().evaluateTx(txOf(ONLY)));

    expect(error.kind).toBe("invalidRequest");
  });

  const words = "Script execution failed: the validator returned false";
  const body = { success: false, error: words };

  it("rejects a 422 with the words of the provider", async () => {
    reply(422, body);

    const error = await scriptError(provider().evaluateTx(txOf(ONLY)));

    expect(error.failures).toEqual([
      { tag: "SPEND", index: 0, message: words, logs: [] },
    ]);
    expect(error.message).toBe(`SPEND 0: ${words}`);
    expect(error.cause).toMatchObject({
      name: "ProviderError",
      status: 422,
      body,
    });
  });

  it("names no script when there are several redeemers", async () => {
    reply(422, body);

    const error = await scriptError(provider().evaluateTx(txOf(EVERY)));

    expect(error.failures).toEqual([]);
    expect(error.message).toContain(words);
  });

  it.each([400, 401, 500, 503])(
    "rejects a %i as a ProviderError",
    async (status) => {
      reply(status, body);

      const error = await notAScriptError(provider().evaluateTx(txOf(ONLY)));

      expect(error).toMatchObject({ status, message: words });
    },
  );
});

describe("U5CProvider", () => {
  const providerWith = (evaluation: object) => {
    const provider = new U5CProvider({ url: "http://127.0.0.1:1" });
    Object.assign(provider, {
      submitClient: {
        inner: {},
        evalTx: async () => ({
          report: [{ chain: { case: "cardano", value: evaluation } }],
        }),
      },
    });
    return provider;
  };

  const evaluation = {
    errors: [{ msg: "first error" }, { msg: "second error" }],
    traces: [{ msg: "not the owner" }, { msg: "deadline passed" }],
    redeemers: [],
  };
  const reason = {
    message: "first error; second error",
    logs: ["not the owner", "deadline passed"],
  };

  it("rejects a report with errors, with the traces as logs", async () => {
    const error = await scriptError(
      providerWith(evaluation).evaluateTx(txOf(ONLY)),
    );

    expect(error.failures).toEqual([{ tag: "SPEND", index: 0, ...reason }]);
    expect(error.message).toBe(
      `SPEND 0: ${reason.message}\nLogs: not the owner\ndeadline passed`,
    );
    expect(error.cause).toBe(evaluation);
  });

  it("names no script when there are several redeemers", async () => {
    const error = await scriptError(
      providerWith(evaluation).evaluateTx(txOf(EVERY)),
    );

    expect(error.failures).toEqual([]);
    expect(error.message).toContain(reason.message);
    expect(error.message).toContain("deadline passed");
  });

  it("gives the budgets of a report without errors", async () => {
    const provider = providerWith({
      errors: [],
      traces: [{ msg: "a trace" }],
      redeemers: [{ purpose: 2, index: 1, exUnits: { memory: 3n, steps: 4n } }],
    });

    await expect(provider.evaluateTx("00")).resolves.toEqual([
      { tag: "MINT", index: 1, budget: { mem: 3, steps: 4 } },
    ]);
  });
});
