import http from "node:http";
import type { AddressInfo } from "node:net";

import { ProviderError } from "@meshsdk/common";
import {
  BlockfrostProvider,
  IagonInsightProvider,
  KoiosProvider,
  NexusProvider,
  YaciProvider,
} from "@meshsdk/provider";

interface Request {
  path: string;
  query: URLSearchParams;
  body: any;
}

/** A string is sent as it is, anything else as JSON */
type Answer = [status: number, body: unknown];

let server: http.Server;
let url: string;
let requests: Request[];
let answer: (request: Request) => Answer;

beforeAll(async () => {
  server = http.createServer((incoming, response) => {
    let text = "";
    incoming.on("data", (chunk) => (text += chunk));
    incoming.on("end", () => {
      const { pathname, searchParams } = new URL(incoming.url!, "http://x");
      const request = {
        path: pathname.slice(1),
        query: searchParams,
        body: text ? JSON.parse(text) : undefined,
      };
      requests.push(request);
      const [status, body] = answer(request);
      const raw = typeof body === "string";
      response.writeHead(status, {
        "Content-Type": raw ? "text/html" : "application/json",
      });
      response.end(raw ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  requests = [];
});

const ADDRESS = "addr_test1list";
const POLICY = "ab".repeat(28);
const ASSET = `${POLICY}cd`;

const PROVIDERS = {
  Blockfrost: () => new BlockfrostProvider(url),
  Nexus: () => new NexusProvider(url),
  Yaci: () => new YaciProvider(url),
  Iagon: () => new IagonInsightProvider("key", url),
};
type Name = keyof typeof PROVIDERS;
const NAMES = Object.keys(PROVIDERS) as Name[];

const PAGED = ["fetchAddressUTxOs", "fetchAssetAddresses"] as const;
const METHODS = [...PAGED, "fetchCollectionAssets"] as const;
type Method = (typeof METHODS)[number];

const read = (name: Name, method: Method) => {
  const provider = PROVIDERS[name]();
  if (method === "fetchAddressUTxOs")
    return provider.fetchAddressUTxOs(ADDRESS);
  if (method === "fetchAssetAddresses")
    return provider.fetchAssetAddresses(ASSET);
  return provider.fetchCollectionAssets(POLICY);
};

const PAGE_HTML = "<!DOCTYPE html><html><body>Not Found</body></html>";

const FAILURES: (readonly [string, number, unknown, string])[] = [
  ["429", 429, { message: "Slow down" }, "rateLimited"],
  ["500", 500, { message: "Broken" }, "unavailable"],
  ["403", 403, { message: "Bad key" }, "unauthorized"],
  ["404 with an HTML page", 404, PAGE_HTML, "invalidRequest"],
  ["404 with an empty body", 404, "", "notFound"],
];

const UNSEEN = { status_code: 404, message: "Not found" };

const rejection = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    (value) => {
      throw new Error(`resolved with ${JSON.stringify(value)}`);
    },
    (reason) => reason,
  );
  expect(ProviderError.is(error)).toBe(true);
  return error as ProviderError;
};

describe.each(NAMES)("%s lists", (name) => {
  describe.each(METHODS)("%s", (method) => {
    it.each(FAILURES)("rejects on a %s", async (_, status, body, kind) => {
      answer = () => [status, body];

      await expect(rejection(read(name, method))).resolves.toMatchObject({
        status,
        kind,
      });
    });

    it("is empty for what the chain has never seen", async () => {
      answer = () => [404, UNSEEN];

      await expect(read(name, method)).resolves.toEqual(
        method === "fetchCollectionAssets" ? { assets: [], next: null } : [],
      );
    });
  });

  it.each(PAGED)("%s does not give the first page alone", async (method) => {
    // A full page for every provider, so each of them asks for the next one
    const row = {
      tx_hash: "00".repeat(32),
      txHash: "00".repeat(32),
      output_index: 0,
      txIndex: 0,
      address: ADDRESS,
      amount: [{ unit: "lovelace", quantity: "1" }],
      value: "1",
      quantity: "1",
    };
    answer = () =>
      requests.length === 1
        ? [200, Array(100).fill(row)]
        : [500, { message: "Broken on the next page" }];

    await expect(rejection(read(name, method))).resolves.toMatchObject({
      status: 500,
      message: "Broken on the next page",
    });
    expect(requests).toHaveLength(2);
  });

  it("fetchCollectionAssets takes its cursor as text too", async () => {
    answer = () => [200, Array(100).fill({ asset: ASSET, quantity: "1" })];

    await expect(
      PROVIDERS[name]().fetchCollectionAssets(POLICY, "2" as never),
    ).resolves.toMatchObject({ next: 3 });
    expect(requests[0]!.query.get("page")).toBe("2");
  });

  it("fetchAddressTxs is empty for what the chain has never seen", async () => {
    answer = () => [404, UNSEEN];

    await expect(PROVIDERS[name]().fetchAddressTxs(ADDRESS)).resolves.toEqual(
      [],
    );
  });
});

const NOT_A_LIST = [
  ["an object", { message: "Try later" }],
  ["an HTML page", PAGE_HTML],
  ["an empty body", ""],
] as const;

describe.each(NAMES)("%s answers that are not a list", (name) => {
  describe.each(METHODS)("%s", (method) => {
    it.each(NOT_A_LIST)("rejects a 200 with %s", async (_, body) => {
      answer = () => [200, body];

      await rejection(read(name, method));
    });
  });
});

describe("Iagon pages", () => {
  const row = { address: ADDRESS, quantity: "1" };

  it("keeps the pages before one that is not there", async () => {
    answer = ({ query }) =>
      query.get("page") === "1" ? [200, Array(100).fill(row)] : [404, UNSEEN];

    await expect(read("Iagon", "fetchAssetAddresses")).resolves.toHaveLength(
      100,
    );
    expect(requests).toHaveLength(2);
  });
});

describe("Koios answers that are not a list", () => {
  it.each(NOT_A_LIST)("rejects a 200 with %s", async (_, body) => {
    answer = () => [200, body];
    const provider = new KoiosProvider(url);

    await rejection(provider.fetchAddressUTxOs(ADDRESS));
    await rejection(provider.fetchAddressTxs(ADDRESS));
  });
});

describe("Koios fetchAddressUTxOs", () => {
  it.each([...FAILURES, ["404 with JSON", 404, UNSEEN, "notFound"] as const])(
    "rejects on a %s",
    async (_, status, body, kind) => {
      answer = () => [status, body];

      const utxos = new KoiosProvider(url).fetchAddressUTxOs(ADDRESS);

      await expect(rejection(utxos)).resolves.toMatchObject({ status, kind });
    },
  );

  it("gives an empty list for an empty answer", async () => {
    answer = () => [200, []];

    await expect(
      new KoiosProvider(url).fetchAddressUTxOs(ADDRESS),
    ).resolves.toEqual([]);
  });
});

const hashOf = (n: number) => n.toString(16).padStart(64, "0");

const hashRows = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ tx_hash: hashOf(from + i) }));

const txInfo = (hash: string, slot = parseInt(hash, 16), index = 0) => ({
  tx_hash: hash,
  block_hash: "block",
  block_height: 7,
  tx_block_index: index,
  absolute_slot: slot,
  fee: "170000",
  deposit: "0",
  tx_size: 300,
  invalid_before: null,
  invalid_after: null,
});

/** Serves these pages of hashes, and `tx_info` in an order of its own */
const koiosChain =
  (pages: { tx_hash: string }[][], info = (hash: string) => txInfo(hash)) =>
  ({ path, query, body }: Request): Answer => {
    if (path === "address_txs") {
      return [200, pages[Number(query.get("offset")) / 1000] ?? []];
    }
    return [200, [...body._tx_hashes].reverse().map(info)];
  };

const sent = (path: string) => requests.filter((r) => r.path === path);

const addressTxs = (option?: { maxPage?: number; order?: "asc" | "desc" }) =>
  new KoiosProvider(url).fetchAddressTxs(ADDRESS, option);

describe("Koios fetchAddressTxs", () => {
  it("reads pages of 1000 up to a short one, each transaction once", async () => {
    // The second page repeats a row, as after a new block
    answer = koiosChain([
      hashRows(0, 1000),
      [...hashRows(999, 1), ...hashRows(1000, 2)],
      hashRows(5000, 1),
    ]);

    const txs = await addressTxs({ order: "asc" });

    expect(sent("address_txs").map((r) => r.query.toString())).toEqual([
      expect.stringContaining("offset=0&limit=1000"),
      expect.stringContaining("offset=1000&limit=1000"),
    ]);
    expect(sent("address_txs")[0]!.body).toEqual({ _addresses: [ADDRESS] });
    expect(txs.map((tx) => tx.hash)).toEqual(
      hashRows(0, 1002).map((row) => row.tx_hash),
    );
    const batches = sent("tx_info").map((r) => r.body._tx_hashes as string[]);
    expect(Math.max(...batches.map((batch) => batch.length))).toBe(70);
    expect(batches.flat()).toHaveLength(1002);
  });

  it("stops after maxPage pages", async () => {
    answer = koiosChain([
      hashRows(0, 1000),
      hashRows(1000, 1000),
      hashRows(2000, 1000),
    ]);

    await expect(addressTxs({ maxPage: 2 })).resolves.toHaveLength(2000);
    expect(sent("address_txs")).toHaveLength(2);
  });

  it.each([
    ["desc by default", { maxPage: 1 }, "desc", [4, 3, 2, 1]],
    ["desc", { order: "desc" as const }, "desc", [4, 3, 2, 1]],
    ["asc", { order: "asc" as const }, "asc", [1, 2, 3, 4]],
  ])(
    "orders by slot and place in the block, %s",
    async (_, option, asked, expected) => {
      const places: Record<string, [number, number]> = {
        [hashOf(1)]: [99, 5],
        [hashOf(2)]: [100, 0],
        [hashOf(3)]: [100, 2],
        [hashOf(4)]: [1000, 0],
      };
      answer = koiosChain([[3, 1, 4, 2].map((n) => hashRows(n, 1)[0]!)], (h) =>
        txInfo(h, ...places[h]!),
      );

      const txs = await addressTxs(option);

      expect(txs.map((tx) => tx.hash)).toEqual(expected.map(hashOf));
      expect(sent("address_txs")[0]!.query.get("order")).toMatch(
        new RegExp(`^block_height\\.${asked}\\b`),
      );
    },
  );

  it("takes the validity interval from the answer", async () => {
    answer = koiosChain([hashRows(1, 2)], (hash) => ({
      ...txInfo(hash),
      ...(hash === hashOf(1) && { invalid_before: 10, invalid_after: "20" }),
    }));

    await expect(addressTxs({ order: "asc" })).resolves.toMatchObject([
      { invalidBefore: "10", invalidAfter: "20" },
      { invalidBefore: "", invalidAfter: "" },
    ]);
  });

  it("does not ask tx_info when there are no transactions", async () => {
    answer = koiosChain([]);

    await expect(addressTxs()).resolves.toEqual([]);
    expect(requests.map((r) => r.path)).toEqual(["address_txs"]);
  });

  it.each([
    ["the first page of hashes", "address_txs", 1, 500],
    ["a later page of hashes", "address_txs", 2, 429],
    ["the first batch of tx_info", "tx_info", 1, 404],
    ["a later batch of tx_info", "tx_info", 2, 500],
  ])("rejects when %s fails", async (_, path, nth, status) => {
    const chain = koiosChain([hashRows(0, 1000), hashRows(1000, 1)]);
    answer = (request) =>
      request.path === path && sent(path).length === nth
        ? [status, { message: "Broken" }]
        : chain(request);

    await expect(rejection(addressTxs())).resolves.toMatchObject({ status });
  });
});

describe("Yaci fetchAddressTxs", () => {
  const yaciChain = ({ path, query }: Request): Answer => {
    if (path.startsWith("txs/")) {
      return [200, { hash: path.slice(4), slot: 1 }];
    }
    return [200, hashRows(0, query.get("page") === "1" ? 100 : 1)];
  };
  const unknown = { status: 404, detail: "No endpoint GET /nothing." };

  it.each([
    ...FAILURES,
    ["404 for an unknown endpoint", 404, unknown, "unsupported"] as const,
  ])("rejects when the list answers %s", async (_, status, body, kind) => {
    answer = () => [status, body];

    const txs = new YaciProvider(url).fetchAddressTxs(ADDRESS);

    await expect(rejection(txs)).resolves.toMatchObject({ status, kind });
  });

  it.each([
    ["the second page", (r: Request) => r.query.get("page") === "2"],
    ["one transaction", (r: Request) => r.path === `txs/${hashOf(3)}`],
  ])("rejects when %s cannot be read", async (_, broken) => {
    answer = (request) =>
      broken(request) ? [500, { message: "Broken" }] : yaciChain(request);

    const txs = new YaciProvider(url).fetchAddressTxs(ADDRESS);

    await expect(rejection(txs)).resolves.toMatchObject({ status: 500 });
  });

  it("leaves out a transaction that the store lists and has pruned", async () => {
    const pruned = { status: 404, detail: "Transaction not found" };
    answer = (request) =>
      request.path === `txs/${hashOf(3)}` ? [404, pruned] : yaciChain(request);

    const txs = await new YaciProvider(url).fetchAddressTxs(ADDRESS);

    expect(txs).toHaveLength(100);
    expect(txs.map(({ hash }) => hash)).not.toContain(hashOf(3));
  });
});
