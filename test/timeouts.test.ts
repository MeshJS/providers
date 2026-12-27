import { once } from "node:events";
import http from "node:http";
import http2 from "node:http2";
import net, { AddressInfo } from "node:net";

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
  ProviderOptions,
  U5CProvider,
  YaciProvider,
} from "@meshsdk/provider";

const LIMIT = 150;
const HASH = "a".repeat(64);

const realFetch = globalThis.fetch;
const realWebSocket = globalThis.WebSocket;
const servers: http.Server[] = [];

afterEach(async () => {
  jest.useRealTimers();
  globalThis.fetch = realFetch;
  globalThis.WebSocket = realWebSocket;
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

const serve = async (handler: http.RequestListener = () => {}) => {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
};

/** Sends what goes to any host through `fetch` to the local server instead */
const redirectFetch = (url: string) => {
  globalThis.fetch = (input, init) =>
    realFetch(`${url}${new URL(String(input)).pathname}`, init);
};

const failureOf = (work: Promise<unknown>): Promise<any> =>
  work.then(
    () => {
      throw new Error("the request did not fail");
    },
    (error) => error,
  );

const expectUnavailableAfterTimeout = async (work: () => Promise<unknown>) => {
  const started = Date.now();
  const error = await failureOf(work());
  const took = Date.now() - started;

  expect(ProviderError.is(error)).toBe(true);
  expect(error).toMatchObject({ kind: "unavailable", retryable: true });
  expect(error.status).toBeUndefined();
  expect(took).toBeGreaterThanOrEqual(LIMIT - 10);
  expect(took).toBeLessThan(LIMIT + 800);
  return error;
};

const expectTimeout = async (work: () => Promise<unknown>) => {
  const error = await expectUnavailableAfterTimeout(work);
  expect(error.message).toContain(`${LIMIT}ms`);
};

const options = { timeoutMs: LIMIT };

type Call = (url: string) => Promise<unknown>;

const axiosCalls: [string, Call][] = [
  [
    "BlockfrostProvider",
    (url) => new BlockfrostProvider(url, options).fetchProtocolParameters(),
  ],
  [
    "KoiosProvider",
    (url) =>
      new KoiosProvider(url, undefined, options).fetchProtocolParameters(),
  ],
  [
    "YaciProvider",
    (url) =>
      new YaciProvider(url, undefined, options).fetchProtocolParameters(),
  ],
  [
    "the admin API of YaciProvider",
    (url) => new YaciProvider(url, url, options).getDevnetInfo(),
  ],
  [
    "NexusProvider",
    (url) =>
      new NexusProvider(
        url,
        "key",
        "preprod",
        options,
      ).fetchProtocolParameters(),
  ],
  [
    "IagonInsightProvider",
    (url) =>
      new IagonInsightProvider("key", url, options).fetchProtocolParameters(),
  ],
  ["KupoProvider", (url) => new KupoProvider(url, options).fetchUTxOs(HASH)],
  [
    "BeginProvider resolving a name",
    (url) => new BeginProvider("key", options).resolveAddress("name", url),
  ],
  [
    "BeginProvider resolving an address",
    (url) =>
      new BeginProvider("key", options).resolveAdressReverse("addr", url),
  ],
];

const devnet = (url: string) =>
  new MeshDevnetProvider({ baseUrl: url, timeoutMs: LIMIT });

const enterprise = (timeoutMs?: number) =>
  new BlockstreamEnterpriseBitcoinProvider({
    clientId: "id",
    clientSecret: "secret",
    network: "testnet",
    timeoutMs,
  });

const fetchCalls: [string, Call][] = [
  ["MeshDevnetProvider reading", (url) => devnet(url).getTip()],
  ["MeshDevnetProvider submitting", (url) => devnet(url).submitTx("00")],
  [
    "BlockstreamBitcoinProvider reading",
    (url) => {
      redirectFetch(url);
      return new BlockstreamBitcoinProvider(
        "testnet",
        options,
      ).fetchAddressInfo("addr");
    },
  ],
  [
    "BlockstreamBitcoinProvider submitting",
    (url) => {
      redirectFetch(url);
      return new BlockstreamBitcoinProvider("testnet", options).submitTx("00");
    },
  ],
  [
    "BlockstreamEnterpriseBitcoinProvider",
    (url) => {
      redirectFetch(url);
      return enterprise(LIMIT).fetchAddressInfo("addr");
    },
  ],
];

describe("a server that never answers", () => {
  it.each([...axiosCalls, ...fetchCalls])(
    "%s rejects as unavailable after the timeout",
    async (_, call) => {
      const { url } = await serve();

      await expectTimeout(() => call(url));
    },
  );

  it.each(fetchCalls)("%s drops the connection", async (_, call) => {
    let dropped!: Promise<unknown>;
    const { url } = await serve((_request, response) => {
      dropped = once(response, "close");
    });

    await failureOf(call(url));

    await dropped;
  });

  it("MeshDevnetProvider reports itself as not healthy", async () => {
    let dropped!: Promise<unknown>;
    const { url } = await serve((_request, response) => {
      dropped = once(response, "close");
    });

    await expect(devnet(url).isHealthy()).resolves.toBe(false);

    await dropped;
  });
});

describe("a server that stops in the middle of the answer", () => {
  const stall: http.RequestListener = (_request, response) => {
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": "100",
    });
    response.write('{"epoch":');
  };

  it.each<[string, Call]>([
    axiosCalls[0]!,
    fetchCalls[0]!,
    fetchCalls[1]!,
    fetchCalls[2]!,
  ])("%s rejects after the timeout", async (_, call) => {
    const { url } = await serve(stall);

    await expectUnavailableAfterTimeout(() => call(url));
  });
});

describe("an answer that comes in time", () => {
  const late: http.RequestListener = (_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"slot":7}');
    }, 30);
  };

  it.each<[string, ProviderOptions]>([
    ["a longer timeout", { timeoutMs: 1_000 }],
    ["no timeout", { timeoutMs: 0 }],
  ])("is returned with %s", async (_, given) => {
    const { url } = await serve(late);

    await expect(
      new BlockfrostProvider(url, given).get("blocks/latest"),
    ).resolves.toEqual({ slot: 7 });
    await expect(
      new MeshDevnetProvider({ baseUrl: url, ...given }).getTip(),
    ).resolves.toEqual({ slot: 7 });
    redirectFetch(url);
    await expect(
      new BlockstreamBitcoinProvider("testnet", given).fetchAddressInfo("a"),
    ).resolves.toEqual({ slot: 7 });
  });

  it.each<[string, () => Promise<unknown>]>([
    ["MeshDevnetProvider", () => new MeshDevnetProvider().getTip()],
    [
      "BlockstreamBitcoinProvider",
      () => new BlockstreamBitcoinProvider("testnet").fetchAddressInfo("a"),
    ],
  ])("leaves no timer in %s", async (_, call) => {
    jest.useFakeTimers();
    globalThis.fetch = async () => new Response("{}");

    await call();

    expect(jest.getTimerCount()).toBe(0);
  });
});

/** The HTTP clients inside a provider, to see what they are set up with */
const clientsOf = (provider: object): any[] => {
  const { _axiosInstance, _adminAxiosInstance } = provider as any;
  return [_axiosInstance, _adminAxiosInstance].filter(Boolean);
};

const setupOf = (provider: object) =>
  clientsOf(provider).map(({ defaults }) => ({
    baseURL: defaults.baseURL,
    headers: JSON.parse(JSON.stringify(defaults.headers)),
    params: defaults.params,
  }));

const timeoutsOf = (provider: object) =>
  clientsOf(provider).map(({ defaults }) => defaults.timeout);

type Make = (given?: ProviderOptions) => object;

const URL_ = "http://127.0.0.1:1";

const forms: [string, Make][] = [
  ["Blockfrost (url)", (o) => new BlockfrostProvider(URL_, o)],
  ["Blockfrost (path)", (o) => new BlockfrostProvider("/api", o)],
  [
    "Blockfrost (projectId, version)",
    (o) => new BlockfrostProvider("preprodKey", 1, o),
  ],
  ["Blockfrost (projectId)", (o) => new BlockfrostProvider("preprodKey", o)],
  ["Koios (url, token)", (o) => new KoiosProvider(URL_, "token", o)],
  [
    "Koios (network, token, version)",
    (o) => new KoiosProvider("preprod", "token", 0, o),
  ],
  ["Koios (network, token)", (o) => new KoiosProvider("preprod", "token", o)],
  ["Nexus (key, network)", (o) => new NexusProvider("key", "preprod", o)],
  [
    "Nexus (url, key, network)",
    (o) => new NexusProvider(URL_, "key", "preprod", o),
  ],
  ["Yaci (url, adminUrl)", (o) => new YaciProvider(URL_, `${URL_}/admin`, o)],
  ["Iagon (key, url)", (o) => new IagonInsightProvider("key", URL_, o)],
  ["Kupo (url)", (o) => new KupoProvider(URL_, o)],
];

describe("the timeout of each form of a constructor", () => {
  it.each(forms)("%s is 30 seconds by default", (_, make) => {
    for (const timeout of timeoutsOf(make())) expect(timeout).toBe(30_000);
    for (const timeout of timeoutsOf(make({}))) expect(timeout).toBe(30_000);
  });

  it.each(forms)("%s is the one given, and nothing else changes", (_, make) => {
    for (const timeoutMs of [0, 1234, 2 ** 31 - 1]) {
      const provider = make({ timeoutMs });

      expect(timeoutsOf(provider).length).toBeGreaterThan(0);
      for (const timeout of timeoutsOf(provider)) {
        expect(timeout).toBe(timeoutMs);
      }
      expect(setupOf(provider)).toEqual(setupOf(make()));
    }
  });

  it("is taken together with the caching options of Blockfrost", async () => {
    const cached = [{ input: { txHash: HASH, outputIndex: 0 } }];
    const offlineFetcher = {
      fetchAddressUTxOs: async () => cached,
    } as any;
    const given = { timeoutMs: 1234, enableCaching: true, offlineFetcher };

    for (const provider of [
      new BlockfrostProvider(URL_, given),
      new BlockfrostProvider("preprodKey", 0, given),
      new BlockfrostProvider("preprodKey", given),
    ]) {
      expect(timeoutsOf(provider)).toEqual([1234]);
      await expect(provider.fetchAddressUTxOs("addr")).resolves.toBe(cached);
    }
  });
});

const invalid = [-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31];

describe("a timeout that a timer cannot hold", () => {
  const constructors: [string, Make][] = [
    ...forms,
    [
      "MeshDevnetProvider",
      (o) => new MeshDevnetProvider({ baseUrl: URL_, ...o }),
    ],
    ["BeginProvider", (o) => new BeginProvider("key", o)],
    ["Ogmios (url)", (o) => new OgmiosProvider(URL_, o)],
    ["Ogmios (network)", (o) => new OgmiosProvider("preprod", o)],
    [
      "BlockstreamBitcoinProvider",
      (o) => new BlockstreamBitcoinProvider("testnet", o),
    ],
    ["BlockstreamEnterpriseBitcoinProvider", (o) => enterprise(o?.timeoutMs)],
    ["U5CProvider", (o) => new U5CProvider({ url: URL_, ...o })],
  ];

  it.each(constructors)("is refused by %s", (_, make) => {
    for (const timeoutMs of invalid) {
      expect(() => make({ timeoutMs })).toThrow("timeoutMs");
    }
  });
});

type Script = {
  opens?: boolean;
  closes?: { code: number; reason: string };
  answer?: unknown;
};

const fakeWebSocket = (script: Script) => {
  const sockets: FakeSocket[] = [];

  class FakeSocket extends EventTarget {
    closed = false;
    sent: any[] = [];

    constructor(readonly url: string) {
      super();
      sockets.push(this);
      void Promise.resolve().then(() => {
        if (script.opens) this.dispatchEvent(new Event("open"));
        else this.drop();
      });
    }

    send(text: string) {
      this.sent.push(JSON.parse(text));
      void Promise.resolve().then(() => {
        if (script.answer) this.receive(script.answer);
        else this.drop();
      });
    }

    receive(answer: unknown) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(answer) }),
      );
    }

    close() {
      this.closed = true;
    }

    private drop() {
      if (!script.closes) return;
      this.dispatchEvent(Object.assign(new Event("close"), script.closes));
    }
  }

  globalThis.WebSocket = FakeSocket as any;
  return sockets;
};

type OgmiosCall = (provider: OgmiosProvider) => Promise<unknown>;

const submit: [string, OgmiosCall] = ["submitTx", (p) => p.submitTx("00")];
const evaluate: [string, OgmiosCall] = [
  "evaluateTx",
  (p) => p.evaluateTx("00"),
];
const listen: [string, OgmiosCall] = ["onNextTx", (p) => p.onNextTx(() => {})];

describe("OgmiosProvider", () => {
  const provider = (timeoutMs = LIMIT) =>
    new OgmiosProvider(URL_, { timeoutMs });

  it.each([submit, evaluate, listen])(
    "%s gives up on a connection that does not open",
    async (_, call) => {
      const sockets = fakeWebSocket({});

      await expectTimeout(() => call(provider()));

      expect(sockets.map((socket) => socket.closed)).toEqual([true]);
    },
  );

  it.each([submit, evaluate])(
    "%s gives up on a request that gets no answer",
    async (_, call) => {
      const sockets = fakeWebSocket({ opens: true });

      await expectTimeout(() => call(provider()));

      expect(sockets[0]!.sent).toHaveLength(1);
      expect(sockets[0]!.closed).toBe(true);
    },
  );

  const closings = [
    { code: 1011, reason: "node is down", told: "node is down" },
    { code: 1006, reason: "", told: "1006" },
  ];
  const stages = [
    {
      stage: "before it opens",
      opens: false,
      calls: [submit, evaluate, listen],
    },
    { stage: "before the answer", opens: true, calls: [submit, evaluate] },
  ];
  const closed = stages.flatMap(({ stage, opens, calls }) =>
    calls.flatMap(([name, call]) =>
      closings.map(
        ({ told, ...closes }) =>
          [name, stage, told, call, { opens, closes }] as const,
      ),
    ),
  );

  it.each(closed)(
    "%s rejects when the connection closes %s (%s)",
    async (_, _stage, told, call, script) => {
      const sockets = fakeWebSocket(script);

      // No timeout: only the close event can end the wait
      const error = await failureOf(call(provider(0)));

      expect(ProviderError.is(error)).toBe(true);
      expect(error).toMatchObject({ kind: "unavailable", retryable: true });
      expect(error.message).toContain(told);
      expect(sockets[0]!.closed).toBe(true);
    },
  );

  it("returns an answer that comes in time and leaves no timer", async () => {
    jest.useFakeTimers();
    const sockets = fakeWebSocket({
      opens: true,
      answer: { result: { transaction: { id: HASH } } },
    });

    await expect(provider().submitTx("00")).resolves.toBe(HASH);

    expect(sockets[0]!.closed).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("stays connected for onNextTx once the connection is open", async () => {
    jest.useFakeTimers();
    const sockets = fakeWebSocket({ opens: true });

    const stop = await provider().onNextTx(() => {});
    await jest.advanceTimersByTimeAsync(10 * LIMIT);

    expect(jest.getTimerCount()).toBe(0);
    expect(sockets[0]!.closed).toBe(false);
    stop();
    expect(sockets[0]!.closed).toBe(true);
  });
});

describe("U5CProvider", () => {
  const address =
    "addr_test1vpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0c7e4cxr";
  let server: net.Server;
  let sockets: net.Socket[];

  beforeEach(async () => {
    sockets = [];
    // Takes a connection and never says a word
    server = net.createServer((socket) => sockets.push(socket));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  it.each<[string, (provider: U5CProvider) => Promise<unknown>]>([
    ["evaluateTx", (p) => p.evaluateTx("00")],
    ["submitTx", (p) => p.submitTx("00")],
    ["fetchAddressUTxOs", (p) => p.fetchAddressUTxOs(address)],
    ["fetchProtocolParameters", (p) => p.fetchProtocolParameters()],
    ["fetchUTxOs", (p) => p.fetchUTxOs(HASH)],
    ["fetchUTxOs of one output", (p) => p.fetchUTxOs(HASH, 0)],
  ])("%s rejects as unavailable after the timeout", async (_, call) => {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;

    await expectTimeout(() => call(new U5CProvider({ url, ...options })));

    expect(sockets).toHaveLength(1);
  });

  it("ends the request itself, so that nothing keeps the process", async () => {
    const sessions: http2.ServerHttp2Session[] = [];
    const node = http2.createServer();
    node.on("session", (session) => sessions.push(session));
    node.listen(0, "127.0.0.1");
    await once(node, "listening");
    const { port } = node.address() as AddressInfo;
    const provider = new U5CProvider({
      url: `http://127.0.0.1:${port}`,
      ...options,
    });

    const failure = failureOf(provider.fetchProtocolParameters());
    const [stream] = await once(node, "stream");
    const ended = new Promise((resolve) => stream.on("close", resolve));
    stream.on("error", () => {});
    await failure;
    await ended;

    for (const session of sessions) session.destroy();
    await new Promise((resolve) => node.close(resolve));
  });
});

/** Providers that do not use axios, against something that never answers */
const silent: [string, Call][] = [
  [
    "MeshDevnetProvider",
    (timeout) => new MeshDevnetProvider(JSON.parse(timeout)).getTip(),
  ],
  [
    "BlockstreamBitcoinProvider",
    (timeout) =>
      new BlockstreamBitcoinProvider(
        "testnet",
        JSON.parse(timeout),
      ).fetchAddressInfo("a"),
  ],
  [
    "OgmiosProvider",
    (timeout) => new OgmiosProvider(URL_, JSON.parse(timeout)).submitTx("00"),
  ],
  [
    "U5CProvider",
    (timeout) => {
      const provider = new U5CProvider({ url: URL_, ...JSON.parse(timeout) });
      const submitClient = {
        inner: {},
        submitTx: () => new Promise(() => {}),
      };
      return Object.assign(provider, { submitClient }).submitTx("00");
    },
  ],
];

describe("the timeout of providers without axios", () => {
  const start = (call: Call, given: ProviderOptions) => {
    jest.useFakeTimers();
    globalThis.fetch = () => new Promise<Response>(() => {});
    fakeWebSocket({});
    const state: { error?: unknown } = {};
    call(JSON.stringify(given)).catch((error) => (state.error = error));
    return state;
  };

  it.each(silent)("%s waits 30 seconds by default", async (_, call) => {
    const state = start(call, {});

    await jest.advanceTimersByTimeAsync(29_999);
    expect(state.error).toBeUndefined();

    await jest.advanceTimersByTimeAsync(1);
    expect(state.error).toMatchObject({ kind: "unavailable" });
  });

  it.each(silent)("%s waits without limit with 0", async (_, call) => {
    const state = start(call, { timeoutMs: 0 });

    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(state.error).toBeUndefined();
  });
});

describe("the access token of BlockstreamEnterpriseBitcoinProvider", () => {
  const serveTokens = async () => {
    let asked = 0;
    const { url } = await serve((request, response) => {
      const forToken = request.url!.endsWith("/token");
      // The first request for a token is left without an answer
      if (forToken && ++asked === 1) return;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        forToken ? '{"access_token":"t","expires_in":300}' : '{"funded":1}',
      );
    });
    redirectFetch(url);
    return () => asked;
  };

  it("is asked for again by a later call when it got no answer", async () => {
    const asked = await serveTokens();
    const provider = enterprise(LIMIT);

    const error = await failureOf(provider.fetchAddressInfo("a"));

    expect(error.message).toContain(
      `token request failed: timeout of ${LIMIT}`,
    );
    await expect(provider.fetchAddressInfo("a")).resolves.toEqual({
      funded: 1,
    });
    expect(asked()).toBe(2);
  });
});
