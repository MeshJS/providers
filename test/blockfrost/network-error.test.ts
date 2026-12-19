import http from "node:http";
import net from "node:net";

import {
  BlockfrostProvider,
  KoiosProvider,
  NexusProvider,
  YaciProvider,
} from "@meshsdk/provider";

const listen = (server: net.Server | http.Server) =>
  new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("expected a TCP port"));
        return;
      }
      resolve(address.port);
    });
  });

const close = (server: net.Server | http.Server) =>
  new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });

describe("BlockfrostProvider network failures", () => {
  it("rejects with the axios error when nothing accepts the connection", async () => {
    const tmp = net.createServer();
    const port = await listen(tmp);
    await close(tmp);

    const provider = new BlockfrostProvider(`http://127.0.0.1:${port}/api/v0`);

    await expect(provider.fetchUTxOs("00".repeat(32), 0)).rejects.toMatch(
      /ECONNREFUSED/,
    );
    await expect(provider.submitTx("84a400")).rejects.toMatch(/ECONNREFUSED/);
    await expect(
      provider.fetchAddressUTxOs("addr_test1unused"),
    ).rejects.toMatch(/ECONNREFUSED/);
  });

  it("keeps an HTTP error body and treats 404 address UTxOs as empty", async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.includes("/addresses/")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status_code: 404,
            error: "Not Found",
            message: "The requested component has not been found.",
          }),
        );
        return;
      }
      res.statusCode = 500;
      res.end('{"error":"boom"}');
    });
    const port = await listen(server);
    const provider = new BlockfrostProvider(`http://127.0.0.1:${port}/api/v0`);

    try {
      await expect(provider.fetchUTxOs("00".repeat(32), 0)).rejects.toMatch(
        /"status":500/,
      );
      await expect(
        provider.fetchAddressUTxOs("addr_test1unused"),
      ).resolves.toEqual([]);
    } finally {
      await close(server);
    }
  });
});

describe("Koios, Nexus, and Yaci network failures", () => {
  const asset = `${"ab".repeat(28)}cd`;

  it("rejects address lookups when nothing accepts the connection", async () => {
    const tmp = net.createServer();
    const port = await listen(tmp);
    await close(tmp);
    const baseUrl = `http://127.0.0.1:${port}`;

    const providers = [
      new KoiosProvider(baseUrl),
      new NexusProvider(baseUrl),
      new YaciProvider(baseUrl),
    ];

    for (const provider of providers) {
      await expect(
        provider.fetchAddressUTxOs("addr_test1unused"),
      ).rejects.toMatch(/ECONNREFUSED/);
      await expect(provider.fetchAssetAddresses(asset)).rejects.toMatch(
        /ECONNREFUSED/,
      );
      await expect(
        provider.fetchCollectionAssets("ab".repeat(28)),
      ).rejects.toMatch(/ECONNREFUSED/);
      await expect(
        provider.fetchAddressTxs("addr_test1unused"),
      ).rejects.toMatch(/ECONNREFUSED/);
    }
  });

  it("preserves Nexus's empty result for an HTTP 404 address lookup", async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end('{"error":"Not Found"}');
    });
    const port = await listen(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const provider = new NexusProvider(baseUrl);

    try {
      await expect(
        provider.fetchAddressUTxOs("addr_test1unused"),
      ).resolves.toEqual([]);
    } finally {
      await close(server);
    }
  });
});
