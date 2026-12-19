import http from "node:http";
import { AddressInfo } from "node:net";

import {
  BlockfrostProvider,
  KoiosProvider,
  YaciProvider,
} from "@meshsdk/provider";

const address = "addr_test1fixture";
const asset = `${"ab".repeat(28)}cd`;
const txHash = "12".repeat(32);
const scriptHash = "34".repeat(28);
const amount = [{ unit: "lovelace", quantity: "1000000" }];
const utxo = { address, amount, output_index: 0, tx_hash: txHash };
const mappedUtxo = {
  input: { outputIndex: 0, txHash },
  output: { address, amount },
};
const holder = { address, quantity: "1" };
const errorBody = { message: "Fixture request failed" };
const blockfrostNotFound = {
  status_code: 404,
  error: "Not Found",
  message: "The requested component has not been found.",
};

type Fixture = {
  name: string;
  route: string;
  request: (baseUrl: string) => Promise<unknown>;
  response: unknown[];
  expected: unknown;
  nextPage?: string;
  blockfrost?: true;
};

const utxoRoute = `GET /addresses/${address}/utxos`;
const holderRoute = `GET /assets/${asset}/addresses`;

const fixtures: Fixture[] = [
  {
    name: "Blockfrost address UTxOs",
    route: `${utxoRoute}?page=1`,
    request: (url) => new BlockfrostProvider(url).fetchAddressUTxOs(address),
    response: [utxo],
    expected: mappedUtxo,
    nextPage: `${utxoRoute}?page=2`,
    blockfrost: true,
  },
  {
    name: "Koios address UTxOs",
    route: "POST /address_info",
    request: (url) => new KoiosProvider(url).fetchAddressUTxOs(address),
    response: [
      {
        utxo_set: [
          { tx_index: 0, tx_hash: txHash, value: "1000000", asset_list: [] },
        ],
      },
    ],
    expected: mappedUtxo,
  },
  {
    name: "Yaci address UTxOs",
    route: `${utxoRoute}?page=1`,
    request: (url) => new YaciProvider(url).fetchAddressUTxOs(address),
    response: [{ ...utxo, amount: [{ unit: "lovelace", quantity: 1000000 }] }],
    expected: mappedUtxo,
    nextPage: `${utxoRoute}?page=2`,
  },
  {
    name: "Blockfrost asset addresses",
    route: `${holderRoute}?page=1`,
    request: (url) => new BlockfrostProvider(url).fetchAssetAddresses(asset),
    response: [holder],
    expected: holder,
    nextPage: `${holderRoute}?page=2`,
    blockfrost: true,
  },
  {
    name: "Yaci asset addresses",
    route: `${holderRoute}?page=1`,
    request: (url) => new YaciProvider(url).fetchAssetAddresses(asset),
    response: [holder],
    expected: holder,
    nextPage: `${holderRoute}?page=2`,
  },
];

type Reply = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

const routes = new Map<string, Reply | null>();
let server: http.Server;
let baseUrl: string;

beforeEach(async () => {
  routes.clear();
  server = http.createServer((request, response) => {
    const route = `${request.method} ${request.url}`;
    const reply = routes.get(route);

    if (reply === null) {
      request.socket.destroy();
      return;
    }

    request.resume();
    const { status, body, headers } = reply ?? {
      status: 500,
      body: { message: `Unexpected route ${route}` },
    };
    response.writeHead(status, {
      "Content-Type": "application/json",
      ...headers,
    });
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe.each(fixtures)(
  "$name",
  ({ route, request, response, expected, nextPage }) => {
    it.each([401, 403, 429, 500, 502, 503])(
      "rejects HTTP %i with bounded status metadata",
      async (status) => {
        routes.set(route, {
          status,
          body: errorBody,
          headers: { "X-Fixture-Region": "west" },
        });
        await expect(request(baseUrl)).rejects.toBe(JSON.stringify({ status }));
      },
    );

    it.each<[string, string | undefined]>([
      ["60", "60"],
      ["Fri, 31 Dec 1999 23:59:59 GMT", "Fri, 31 Dec 1999 23:59:59 GMT"],
      ["soon", undefined],
    ])("handles Retry-After %s", async (value, expectedRetryAfter) => {
      routes.set(route, {
        status: 429,
        body: errorBody,
        headers: { "Retry-After": value },
      });
      await expect(request(baseUrl)).rejects.toBe(
        JSON.stringify({ status: 429, retryAfter: expectedRetryAfter }),
      );
    });

    it("rejects an HTML 404 from the request route", async () => {
      routes.set(route, {
        status: 404,
        body: "<html><body>Unknown API route</body></html>",
        headers: { "Content-Type": "text/html" },
      });
      await expect(request(baseUrl)).rejects.toBe('{"status":404}');
    });

    it("rejects an unrelated JSON 404 from the request route", async () => {
      routes.set(route, { status: 404, body: errorBody });
      await expect(request(baseUrl)).rejects.toBe('{"status":404}');
    });

    it("returns an empty successful list", async () => {
      routes.set(route, { status: 200, body: [] });
      await expect(request(baseUrl)).resolves.toEqual([]);
    });

    it("returns a nonempty successful list", async () => {
      routes.set(route, { status: 200, body: response });
      if (nextPage) routes.set(nextPage, { status: 200, body: [] });

      await expect(request(baseUrl)).resolves.toMatchObject([expected]);
    });

    it("preserves a transport rejection", async () => {
      routes.set(route, null);
      await expect(request(baseUrl)).rejects.toContain('"code":"ECONNRESET"');
    });
  },
);

describe.each(fixtures.filter(({ blockfrost }) => blockfrost))(
  "$name component not found",
  ({ route, request }) => {
    it("preserves the official first-page absence response", async () => {
      routes.set(route, {
        status: 404,
        body: blockfrostNotFound,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
      await expect(request(baseUrl)).resolves.toEqual([]);
    });

    it("rejects a JSON 404 indicating a missing route", async () => {
      routes.set(route, {
        status: 404,
        body: { ...blockfrostNotFound, message: "Requested route not found" },
      });
      await expect(request(baseUrl)).rejects.toBe('{"status":404}');
    });

    it("preserves a successful HTTP 202 list", async () => {
      routes.set(route, { status: 202, body: [] });
      await expect(request(baseUrl)).resolves.toEqual([]);
    });
  },
);

it("rejects a Koios missing-RPC response", async () => {
  routes.set("POST /address_info", {
    status: 404,
    body: {
      code: "PGRST202",
      message: "Could not find the function in the schema cache",
    },
  });
  await expect(
    new KoiosProvider(baseUrl).fetchAddressUTxOs(address),
  ).rejects.toBe('{"status":404}');
});

describe.each(fixtures.filter(({ nextPage }) => nextPage))(
  "$name pagination",
  ({ route, request, response, nextPage }) => {
    it.each([404, 503])("rejects HTTP %i on a later page", async (status) => {
      routes.set(route, { status: 200, body: response });
      routes.set(nextPage!, {
        status,
        body: status === 404 ? blockfrostNotFound : errorBody,
      });

      await expect(request(baseUrl)).rejects.toBe(JSON.stringify({ status }));
    });
  },
);

it.each([BlockfrostProvider, YaciProvider])(
  "%p rejects when a UTxO's referenced script returns 404",
  async (Provider) => {
    routes.set(`${utxoRoute}?page=1`, {
      status: 200,
      body: [{ ...utxo, reference_script_hash: scriptHash }],
    });
    routes.set(`GET /scripts/${scriptHash}`, {
      status: 404,
      body: blockfrostNotFound,
    });

    await expect(
      new Provider(baseUrl).fetchAddressUTxOs(address),
    ).rejects.toBe('{"status":404}');
  },
);
