import http from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

import { ProviderError } from "@meshsdk/common";
import {
  BeginProvider,
  BlockfrostProvider,
  BlockstreamBitcoinProvider,
  BlockstreamEnterpriseBitcoinProvider,
  IagonInsightProvider,
  KoiosProvider,
  KupoProvider,
  MeshDevnetProvider,
  NexusProvider,
  OgmiosProvider,
  U5CProvider,
  YaciProvider,
} from "@meshsdk/provider";

/** A string is sent as it is, anything else as JSON */
type Answer = { status: number; body?: unknown };

let answer: (url: string) => Answer;
let sentHeaders: http.IncomingHttpHeaders;
let server: http.Server;
let url: string;
let deadUrl: string;

const start = async (target: http.Server) => {
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
};

const stop = async (target: http.Server) => {
  target.closeAllConnections();
  await new Promise((resolve) => target.close(resolve));
};

beforeAll(async () => {
  server = http.createServer((request, response) => {
    sentHeaders = request.headers;
    request.resume();
    request.on("end", () => {
      const { status, body = "" } = answer(request.url ?? "");
      const raw = typeof body === "string";
      response.writeHead(status, {
        "Content-Type": raw ? "text/plain" : "application/json",
      });
      response.end(raw ? body : JSON.stringify(body));
    });
  });
  url = await start(server);

  const gone = http.createServer();
  deadUrl = await start(gone);
  await stop(gone);
});

afterAll(() => stop(server));

const always = (status: number, body?: unknown) => {
  answer = () => ({ status, body });
};

const failure = async (request: Promise<unknown>): Promise<ProviderError> => {
  const error = await request.then(
    () => {
      throw new Error("the request did not fail");
    },
    (reason) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  expect(ProviderError.is(error)).toBe(true);
  return error;
};

const stake =
  "stake_test1uq2vzue8et4y34c8nwzr72s83m9d93wut5y8l6ndm0h5nsqwa6ycr";
const hash = "ab".repeat(32);
const scriptHash = "cd".repeat(28);

const overHttp = {
  Blockfrost: (base: string) => new BlockfrostProvider(base),
  Koios: (base: string) => new KoiosProvider(base),
  Yaci: (base: string) => new YaciProvider(base),
  Nexus: (base: string) => new NexusProvider(base),
  Iagon: (base: string) => new IagonInsightProvider("key", base),
};

type Name = keyof typeof overHttp;
const names = Object.keys(overHttp) as Name[];

const reads = {
  fetchTxInfo: (name: Name) => overHttp[name](url).fetchTxInfo(hash),
  fetchBlockInfo: (name: Name) => overHttp[name](url).fetchBlockInfo(hash),
  fetchAccountInfo: (name: Name) => overHttp[name](url).fetchAccountInfo(stake),
  fetchProtocolParameters: (name: Name) =>
    overHttp[name](url).fetchProtocolParameters(9999),
  get: (name: Name) => overHttp[name](url).get("something"),
};

const methods = Object.keys(reads) as (keyof typeof reads)[];

describe("a failed request over HTTP", () => {
  const words = "The backend fell over";

  it.each(
    names.flatMap((name) => methods.map((method) => [name, method] as const)),
  )("%s %s rejects with a ProviderError", async (name, method) => {
    const body = { status_code: 500, message: words };
    always(500, body);

    const error = await failure(reads[method](name));

    expect(error).toMatchObject({
      kind: "unavailable",
      retryable: true,
      status: 500,
      body,
    });
    expect(error.message).toContain(words);
  });

  it.each(
    names.flatMap((name) =>
      (
        [
          [400, "invalidRequest", false],
          [401, "unauthorized", false],
          [403, "unauthorized", false],
          [429, "rateLimited", true],
        ] as const
      ).map((row) => [name, ...row] as const),
    ),
  )("%s reads HTTP %i as %s", async (name, status, kind, retryable) => {
    always(status, { message: words });

    const error = await failure(overHttp[name](url).fetchTxInfo(hash));

    expect(error).toMatchObject({ kind, retryable, status, message: words });
  });

  const others = {
    "Kupo get": () => new KupoProvider(url).get("*"),
    "Kupo fetchUTxOs": () => new KupoProvider(url).fetchUTxOs(hash),
    "Kupo fetchAddressUTxOs": () =>
      new KupoProvider(url).fetchAddressUTxOs("addr_test1unused"),
    "MeshDevnet get": () => new MeshDevnetProvider(url).get("something"),
    "MeshDevnet fetchTxInfo": () =>
      new MeshDevnetProvider(url).fetchTxInfo(hash),
    "MeshDevnet fetchBlockInfo": () =>
      new MeshDevnetProvider(url).fetchBlockInfo(hash),
    "MeshDevnet fetchProtocolParameters": () =>
      new MeshDevnetProvider(url).fetchProtocolParameters(),
  };

  it.each(Object.keys(others) as (keyof typeof others)[])(
    "%s rejects with a ProviderError",
    async (call) => {
      // Kupo explains itself in `hint`, the devnet in `error`
      const body = call.startsWith("Kupo") ? { hint: words } : { error: words };
      always(503, body);

      const error = await failure(others[call]());

      expect(error).toMatchObject({ kind: "unavailable", status: 503, body });
      expect(error.message).toContain(words);
    },
  );

  it.each([
    ...names.map((name) => [name, overHttp[name]] as const),
    ["Kupo", (base: string) => new KupoProvider(base)] as const,
  ])("%s says why it got no answer", async (_name, create) => {
    const error = await failure(create(deadUrl).get("something"));

    expect(error).toMatchObject({ kind: "unavailable", retryable: true });
    expect(error.status).toBeUndefined();
    expect(error.message).toContain("ECONNREFUSED");
  });

  it.each(names)(
    "%s does not call a wrong URL a service that is down",
    async (name) => {
      // The scheme is missing
      const provider = overHttp[name](url) as any;
      provider._axiosInstance.defaults.baseURL = "localhost:8080";

      const error = await failure(provider.get("something"));

      expect(error).toMatchObject({ kind: "invalidRequest", retryable: false });
      expect(error.message).toContain("Unsupported protocol");
    },
  );
});

describe("a thing the provider does not have", () => {
  const lookups = methods.filter((method) => method !== "get");

  it.each(
    names
      .filter((name) => name !== "Koios")
      .flatMap((name) => lookups.map((method) => [name, method] as const)),
  )("%s %s reads a 404 as notFound", async (name, method) => {
    const body = { status_code: 404, message: "Nothing of that name" };
    always(404, body);

    const error = await failure(reads[method](name));

    expect(error).toMatchObject({
      kind: "notFound",
      retryable: false,
      status: 404,
      message: "Nothing of that name",
      body,
    });
  });

  const koios = () => new KoiosProvider(url);

  it.each([
    ["fetchTxInfo", () => koios().fetchTxInfo(hash)],
    ["fetchUTxOs", () => koios().fetchUTxOs(hash)],
    ["fetchBlockInfo", () => koios().fetchBlockInfo(hash)],
    ["fetchAccountInfo", () => koios().fetchAccountInfo(stake)],
    [
      "fetchAssetMetadata",
      () => koios().fetchAssetMetadata(`${scriptHash}4d657368`),
    ],
    ["fetchProtocolParameters", () => koios().fetchProtocolParameters(9999)],
  ])("Koios %s reads an empty list as notFound", async (_method, call) => {
    always(200, []);

    const error = await failure(call());

    expect(error).toMatchObject({ kind: "notFound", retryable: false });
  });
});

describe("a method that the provider does not support", () => {
  it.each<[string, () => Promise<unknown>]>([
    [
      "BlockfrostProvider on a testnet",
      () => new BlockfrostProvider("preprodKey").fetchHandle("$mesh"),
    ],
    [
      "KoiosProvider on a testnet",
      () => new KoiosProvider("preprod", "key").fetchHandleAddress("$mesh"),
    ],
    [
      "NexusProvider on a testnet",
      () => new NexusProvider("key", "preprod").fetchHandle("$mesh"),
    ],
    ["YaciProvider", () => new YaciProvider(url).fetchHandle("$mesh")],
    ["MeshDevnetProvider", () => new MeshDevnetProvider().fetchHandle("$mesh")],
    ["KupoProvider", () => new KupoProvider(url).fetchTxInfo(hash)],
    ["U5CProvider", () => new U5CProvider({ url }).fetchTxInfo(hash)],
  ])("%s says so", async (_, call) => {
    const error = await failure((async () => call())());

    expect(error).toMatchObject({ kind: "unsupported", retryable: false });
  });
});

describe("U5CProvider.onTxConfirmed", () => {
  it("does not end the process when the node is not there", async () => {
    const logged = new Promise<string>((resolve) => {
      jest.spyOn(console, "log").mockImplementation(resolve);
    });
    const confirmed = jest.fn();

    new U5CProvider({ url: deadUrl }).onTxConfirmed(hash, confirmed);

    await expect(logged).resolves.toMatch(/^Transaction confirmation failed: /);
    expect(confirmed).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});

describe("a part of something that is there", () => {
  const output = {
    tx_hash: hash,
    output_index: 0,
    address: "addr_test1unused",
    amount: [{ unit: "lovelace", quantity: "1000000" }],
    reference_script_hash: scriptHash,
  };
  const missing = { status_code: 404, message: "Not Found" };

  const serve = (found: Record<string, unknown>) => {
    answer = (path) => {
      const key = Object.keys(found).find((end) =>
        path.split("?")[0]!.endsWith(end),
      );
      return key
        ? { status: 200, body: found[key] }
        : { status: 404, body: missing };
    };
  };

  const withScripts = ["Blockfrost", "Yaci", "Iagon"] as const;

  it.each(
    withScripts.flatMap((name) =>
      (
        [
          ["script", {}],
          ["Plutus code", { [scriptHash]: { type: "plutusV3" } }],
          ["native script", { [scriptHash]: { type: "timelock" } }],
        ] as const
      ).map(([part, found]) => [name, part, found] as const),
    ),
  )(
    "%s: a missing %s of an output is unavailable",
    async (name, _part, found) => {
      serve({ "/utxos": { outputs: [output] }, ...found });

      const error = await failure(overHttp[name](url).fetchUTxOs(hash));

      expect(error).toMatchObject({ kind: "unavailable", status: 404 });
    },
  );

  it.each(withScripts)(
    "%s does not give an empty address for a missing script",
    async (name) => {
      serve({ "/utxos": [output] });

      const error = await failure(
        overHttp[name](url).fetchAddressUTxOs("addr_test1unused"),
      );

      expect(error).toMatchObject({ kind: "unavailable", status: 404 });
    },
  );

  it.each(["Blockfrost", "Iagon"] as const)(
    "%s: missing UTxOs of a found transaction are unavailable",
    async (name) => {
      serve({ [`/txs/${hash}`]: { hash, slot: 1 } });

      const error = await failure(overHttp[name](url).fetchTxInfo(hash));

      expect(error).toMatchObject({ kind: "unavailable", status: 404 });
    },
  );
});

describe("submitTx", () => {
  const submitters = {
    ...overHttp,
    MeshDevnet: (base: string) => new MeshDevnetProvider(base),
  };
  const all = Object.keys(submitters) as (keyof typeof submitters)[];
  const ledger = "BadInputsUTxO: the input is already spent";

  it.each(all)("%s reads HTTP 400 as a refusal", async (name) => {
    const body = { error: ledger };
    always(400, body);

    const error = await failure(submitters[name](url).submitTx("84a400"));

    expect(error).toMatchObject({
      kind: "rejected",
      retryable: false,
      status: 400,
      body,
    });
    expect(error.message).toContain(ledger);
  });

  it.each(
    all.flatMap((name) =>
      (
        [
          [429, "rateLimited"],
          [425, "unavailable"],
          [500, "unavailable"],
        ] as const
      ).map(([status, kind]) => [name, status, kind] as const),
    ),
  )("%s reads HTTP %i as %s, worth another try", async (name, status, kind) => {
    always(status, { error: "Not now" });

    const error = await failure(submitters[name](url).submitTx("84a400"));

    expect(error).toMatchObject({ kind, status, retryable: true });
  });

  it("MeshDevnet is unavailable when the connection is refused", async () => {
    const error = await failure(
      new MeshDevnetProvider(deadUrl).submitTx("84a400"),
    );

    expect(error).toMatchObject({ kind: "unavailable", retryable: true });
    expect(error.status).toBeUndefined();
    expect(error.message).toContain("ECONNREFUSED");
  });
});

describe("MeshDevnetProvider with another server at its URL", () => {
  const page = "<!DOCTYPE html><html><body>Hello</body></html>";
  const devnet = () => new MeshDevnetProvider(url);

  it.each([200, 404])("does not read a page with HTTP %i", async (status) => {
    always(status, page);

    for (const call of [
      devnet().fetchTxInfo(hash),
      devnet().fetchAddressUTxOs("addr_test1unused"),
    ]) {
      expect(await failure(call)).toMatchObject({ kind: "invalidRequest" });
    }
  });
});

describe("Bitcoin providers", () => {
  const realFetch = globalThis.fetch;
  let base: string;

  beforeEach(() => {
    base = url;
    globalThis.fetch = (input, init) =>
      realFetch(`${base}${new URL(String(input)).pathname}`, init);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const bitcoin = () => new BlockstreamBitcoinProvider("testnet");
  const read = () => bitcoin().fetchTxInfo(hash);

  it.each([
    [400, "Invalid hash", "invalidRequest"],
    [404, "Transaction not found", "notFound"],
    [429, "Too many requests", "rateLimited"],
    [503, "Overloaded", "unavailable"],
  ])(
    "read HTTP %i with the words of the server",
    async (status, body, kind) => {
      always(status, body);

      const error = await failure(read());

      expect(error).toMatchObject({ kind, status, body });
      expect(error.message).toBe(
        `[BlockstreamBitcoinProvider] GET /tx/${hash}/status failed: ${body}`,
      );
    },
  );

  it("read a refused submission", async () => {
    always(400, "sendrawtransaction RPC error: bad-txns-inputs-missingorspent");

    const error = await failure(bitcoin().submitTx("00"));

    expect(error).toMatchObject({ kind: "rejected", status: 400 });
    expect(error.message).toContain("bad-txns-inputs-missingorspent");
  });

  it("say why they got no answer", async () => {
    base = deadUrl;

    const error = await failure(read());

    expect(error).toMatchObject({ kind: "unavailable", retryable: true });
    expect(error.message).toContain("ECONNREFUSED");
  });

  it("do not read an answer that is not JSON", async () => {
    always(200, "Hello");

    expect(await failure(read())).toMatchObject({ kind: "invalidRequest" });
  });

  it.each([
    [400, "unauthorized"],
    [401, "unauthorized"],
    [503, "unavailable"],
  ])("read HTTP %i for a token as %s", async (status, kind) => {
    const words = '{"error":"invalid_client"}';
    always(status, words);
    const provider = new BlockstreamEnterpriseBitcoinProvider({
      clientId: "id",
      clientSecret: "secret",
      network: "testnet",
    });

    const error = await failure(provider.fetchTxInfo(hash));

    expect(error).toMatchObject({ kind, status });
    expect(error.message).toContain("token request failed");
    expect(error.message).toContain(words);
  });
});

describe("API keys", () => {
  const secret = "preprodTOPSECRETKEY0123456789";

  // A project id fixes the URL to the hosted service
  const blockfrost = (base: string) => {
    const provider = new BlockfrostProvider(secret);
    (provider as any)._axiosInstance.defaults.baseURL = base;
    return provider;
  };

  const keyed = [
    ["Blockfrost", "project_id", blockfrost],
    [
      "Koios",
      "authorization",
      (base: string) => new KoiosProvider(base, secret),
    ],
    ["Nexus", "x-api-key", (base: string) => new NexusProvider(base, secret)],
    [
      "Iagon",
      "authorization",
      (base: string) => new IagonInsightProvider(secret, base),
    ],
  ] as const;

  const hidden = (error: ProviderError) => {
    const all = [
      inspect(error, { depth: null, showHidden: true }),
      JSON.stringify(error),
    ].join("\n");
    expect(all).not.toContain(secret);
  };

  it.each(keyed)(
    "%s keeps the key out of its errors",
    async (_name, header, create) => {
      always(403, { message: "Invalid token" });
      const provider = create(url);

      for (const call of [
        () => provider.fetchTxInfo(hash),
        () => provider.submitTx("84a400"),
        () => provider.evaluateTx("84a400"),
        () => provider.fetchAddressUTxOs("addr_test1unused"),
      ]) {
        sentHeaders = {};
        const error = await failure(call());
        expect(sentHeaders[header]).toContain(secret);
        hidden(error);
      }

      hidden(await failure(create(deadUrl).fetchTxInfo(hash)));
    },
  );
});

describe("OgmiosProvider", () => {
  const RealWebSocket = globalThis.WebSocket;
  let reply: object;
  let sockets: FakeSocket[];

  class FakeSocket {
    closed = false;
    private listeners: Record<string, ((event: any) => void)[]> = {};

    constructor() {
      sockets.push(this);
      setImmediate(() => this.emit("open", {}));
    }

    addEventListener(type: string, listener: (event: any) => void) {
      (this.listeners[type] ??= []).push(listener);
    }

    send() {
      setImmediate(() => this.emit("message", { data: JSON.stringify(reply) }));
    }

    close() {
      this.closed = true;
    }

    private emit(type: string, event: unknown) {
      this.listeners[type]?.splice(0).forEach((listener) => listener(event));
    }
  }

  beforeAll(() => {
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  });

  afterAll(() => {
    globalThis.WebSocket = RealWebSocket;
  });

  beforeEach(() => {
    sockets = [];
  });

  const ogmios = () => new OgmiosProvider("ws://127.0.0.1:1");
  const submit = () => ogmios().submitTx("84a400");
  const evaluate = () => ogmios().evaluateTx("84a400");
  const parameters = () => ogmios().fetchProtocolParameters();

  const expectClosed = () => {
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closed).toBe(true);
  };

  it.each([3100, 3117, 3999])(
    "reads code %i for a submission as a refusal",
    async (code) => {
      reply = { error: { code, message: "Refused by the ledger" } };

      const error = await failure(submit());

      expect(error).toMatchObject({
        kind: "rejected",
        retryable: false,
        message: "Refused by the ledger",
        body: reply,
      });
      expectClosed();
    },
  );

  it("does not read a code past the ledger's range as a refusal", async () => {
    reply = { error: { code: 4000, message: "Something else" } };

    expect((await failure(submit())).kind).toBe("invalidRequest");
  });

  it("puts the data of an error into the message", async () => {
    reply = {
      error: { code: 3117, message: "Unknown inputs", data: { index: 7 } },
    };

    expect((await failure(submit())).message).toBe(
      'Unknown inputs {"index":7}',
    );
  });

  it.each([
    ["submitTx", submit],
    ["evaluateTx", evaluate],
    ["fetchProtocolParameters", parameters],
  ])("%s reads an unknown method as unsupported", async (_name, call) => {
    reply = { error: { code: -32601, message: "Unknown method" } };

    const error = await failure(call());

    expect(error).toMatchObject({ kind: "unsupported", body: reply });
    expect(error.message).toContain("Unknown method");
    expectClosed();
  });

  it.each([
    ["submitTx", submit, { transaction: { id: hash } }],
    ["evaluateTx", evaluate, []],
    ["fetchProtocolParameters", parameters, { minFeeCoefficient: 44 }],
  ])("%s closes its socket after an answer", async (_name, call, result) => {
    reply = { result };

    await call();

    expectClosed();
  });
});

describe("malformed 200 payloads and security hardening", () => {
  it("OgmiosProvider rejects an invalid WebSocket URL with a ProviderError", async () => {
    const invalid = new OgmiosProvider("not-a-ws-url");
    const error = await failure(invalid.submitTx("00"));
    expect(error).toMatchObject({ kind: "invalidRequest", retryable: false });
  });
  it.each(["Blockfrost", "Yaci", "Iagon"] as const)(
    "%s fetchUTxOs rejects a 200 payload missing outputs with a ProviderError",
    async (name) => {
      always(200, { unexpected: true });

      const error = await failure(overHttp[name](url).fetchUTxOs(hash));

      expect(error).toMatchObject({ kind: "invalidRequest", retryable: false });
    },
  );

  it("encodes path segments to prevent path traversal", async () => {
    let requestedPath = "";
    answer = (reqUrl) => {
      requestedPath = reqUrl;
      return { status: 404, body: { status_code: 404, message: "Not Found" } };
    };

    await failure(overHttp.Blockfrost(url).fetchBlockInfo("../../admin"));
    expect(requestedPath).toBe("/blocks/..%2F..%2Fadmin");
  });

  it("BeginProvider does not leak its default fallback API key to custom URLs", async () => {
    always(200, {
      result: {
        name: "mesh",
        image: "ipfs://img",
        addresses: { 1815: "addr1test" },
      },
    });

    await new BeginProvider().resolveAddress("mesh", url);
    expect(sentHeaders.authorization).toBeUndefined();

    await new BeginProvider("custom-key").resolveAddress("mesh", url);
    expect(sentHeaders.authorization).toBe("custom-key");

    await expect(
      new BeginProvider("custom-key").resolveAddress(
        "mesh",
        "http://insecure.example.com",
      ),
    ).rejects.toThrow(/only over https/);
  });
});
