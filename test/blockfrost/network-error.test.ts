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
  it("rejects as unavailable when nothing accepts the connection", async () => {
    const tmp = net.createServer();
    const port = await listen(tmp);
    await close(tmp);

    const provider = new BlockfrostProvider(`http://127.0.0.1:${port}/api/v0`);

    const refused = {
      name: "ProviderError",
      kind: "unavailable",
      message: expect.stringMatching(/ECONNREFUSED/),
    };
    await expect(provider.fetchUTxOs("00".repeat(32), 0)).rejects.toMatchObject(
      refused,
    );
    await expect(provider.submitTx("84a400")).rejects.toMatchObject(refused);
    await expect(
      provider.fetchAddressUTxOs("addr_test1unused"),
    ).rejects.toMatchObject(refused);
  });

  it("keeps an HTTP error body and treats 404 address UTxOs as empty", async () => {
    const server = http.createServer((req, res) => {
      if (req.url?.includes("/addresses/")) {
        res.statusCode = 404;
        res.end('{"status_code":404,"error":"Not Found"}');
        return;
      }
      res.statusCode = 500;
      res.end('{"error":"boom"}');
    });
    const port = await listen(server);
    const provider = new BlockfrostProvider(`http://127.0.0.1:${port}/api/v0`);

    try {
      await expect(
        provider.fetchUTxOs("00".repeat(32), 0),
      ).rejects.toMatchObject({
        kind: "unavailable",
        status: 500,
        message: "boom",
        body: { error: "boom" },
      });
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
      ).rejects.toThrow(/ECONNREFUSED/);
      await expect(provider.fetchAssetAddresses(asset)).rejects.toThrow(
        /ECONNREFUSED/,
      );
      await expect(
        provider.fetchCollectionAssets("ab".repeat(28)),
      ).rejects.toThrow(/ECONNREFUSED/);
      await expect(
        provider.fetchAddressTxs("addr_test1unused"),
      ).rejects.toThrow(/ECONNREFUSED/);
    }
  });

  it("still treats an HTTP 404 address lookup as an empty UTxO set", async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end('{"error":"Not Found"}');
    });
    const port = await listen(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const providers = [new NexusProvider(baseUrl), new YaciProvider(baseUrl)];

    try {
      for (const provider of providers) {
        await expect(
          provider.fetchAddressUTxOs("addr_test1unused"),
        ).resolves.toEqual([]);
      }
      // Koios answers with an empty list for an address it has never seen
      await expect(
        new KoiosProvider(baseUrl).fetchAddressUTxOs("addr_test1unused"),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      await close(server);
    }
  });
});
