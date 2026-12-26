import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";

import { YaciProvider } from "@meshsdk/provider";

const policyId = "ab".repeat(28);
const unit = `${policyId}546f6b656e`;

describe("YaciProvider asset holders", () => {
  let server: Server;
  let provider: YaciProvider;
  let holders: { address: string; quantity: string }[];
  let requests: string[];

  beforeAll(async () => {
    // Like Yaci Store: the pages of this list are counted from 0
    server = createServer((request, response) => {
      requests.push(request.url!);
      const url = new URL(request.url!, "http://127.0.0.1");
      const page = Number(url.searchParams.get("page") ?? 0);
      const count = Number(url.searchParams.get("count") ?? 10);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify(holders.slice(page * count, (page + 1) * count)),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    provider = new YaciProvider(`http://127.0.0.1:${port}/api/v1/`);
  });

  beforeEach(() => {
    requests = [];
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it.each([
    [0, 1],
    [1, 1],
    [99, 1],
    [100, 2],
    [250, 3],
  ])("gives all %i holders in %i request(s)", async (total, pages) => {
    holders = Array.from({ length: total }, (_, i) => ({
      address: `addr_test1holder${i}`,
      quantity: String(i + 1),
    }));

    await expect(provider.fetchAssetAddresses(unit)).resolves.toEqual(holders);
    expect(requests).toEqual(
      Array.from(
        { length: pages },
        (_, page) => `/api/v1/assets/${unit}/addresses?page=${page}&count=100`,
      ),
    );
  });
});
