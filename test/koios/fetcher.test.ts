import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";

import { KoiosProvider } from "@meshsdk/provider";

const policyId = "ab".repeat(28);
const otherPolicyId = "cd".repeat(28);
// "Token" in hex
const assetName = "546f6b656e";
const unit = `${policyId}${assetName}`;
const txHash = "12".repeat(32);

let server: Server;
let provider: KoiosProvider;
let rows: unknown[];
let requests: string[];

beforeAll(async () => {
  server = createServer((request, response) => {
    requests.push(request.url!);
    const { searchParams } = new URL(request.url!, "http://127.0.0.1");
    const from = Number(searchParams.get("offset") ?? 0);
    // Like Koios: no more than 1000 rows in one answer
    const limit = Number(searchParams.get("limit") ?? 1000);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(rows.slice(from, from + limit)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  provider = new KoiosProvider(`http://127.0.0.1:${port}/api/v1/`);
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

describe("KoiosProvider.fetchCollectionAssets", () => {
  it("builds units from the asked policy and the asset names", async () => {
    rows = [
      { asset_name: assetName, total_supply: "5", fingerprint: "asset1a" },
      { asset_name: "", total_supply: "1", fingerprint: "asset1b" },
    ];

    await expect(provider.fetchCollectionAssets(policyId)).resolves.toEqual({
      assets: [
        { unit, quantity: "5" },
        { unit: policyId, quantity: "1" },
      ],
      next: null,
    });
  });

  it("gives a large collection page by page", async () => {
    const names = Array.from({ length: 2001 }, (_, i) =>
      i.toString(16).padStart(4, "0"),
    );
    rows = names.map((asset_name) => ({ asset_name, total_supply: "1" }));

    const units: string[] = [];
    let cursor: number | null | undefined;
    do {
      const page = await provider.fetchCollectionAssets(policyId, cursor);
      units.push(...page.assets.map((asset) => asset.unit));
      cursor = page.next;
    } while (cursor);

    expect(units).toEqual(names.map((name) => `${policyId}${name}`));
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request).toContain("order=asset_name");
    }
  });
});

describe("KoiosProvider.fetchGovernanceProposal", () => {
  const row = {
    proposal_tx_hash: txHash,
    proposal_index: 1,
    proposal_type: "InfoAction",
    deposit: "100000000000",
    return_address: "stake_test1return",
    proposal_description: "A description",
    ratified_epoch: 11,
    enacted_epoch: 12,
    dropped_epoch: 13,
    expired_epoch: 14,
    expiration: 15,
    meta_json: { body: { title: "A title" } },
  };
  const first = { ...row, proposal_index: 0, proposal_type: "NoConfidence" };

  it("maps the row that has the asked index", async () => {
    rows = [first, row];

    await expect(provider.fetchGovernanceProposal(txHash, 1)).resolves.toEqual({
      txHash,
      certIndex: 1,
      governanceType: "InfoAction",
      deposit: "100000000000",
      returnAddress: "stake_test1return",
      governanceDescription: "A description",
      ratifiedEpoch: 11,
      enactedEpoch: 12,
      droppedEpoch: 13,
      expiredEpoch: 14,
      expiration: 15,
      metadata: { body: { title: "A title" } },
    });
    expect(requests).toEqual([
      `/api/v1/proposal_list?proposal_tx_hash=eq.${txHash}`,
    ]);
  });

  it("gives empty values for the fields that are null", async () => {
    rows = [
      {
        ...row,
        proposal_description: null,
        ratified_epoch: null,
        enacted_epoch: null,
        dropped_epoch: null,
        expired_epoch: null,
        expiration: null,
        meta_json: null,
      },
    ];

    const info = await provider.fetchGovernanceProposal(txHash, 1);

    expect(info).toEqual({
      txHash,
      certIndex: 1,
      governanceType: "InfoAction",
      deposit: "100000000000",
      returnAddress: "stake_test1return",
      governanceDescription: "",
      ratifiedEpoch: 0,
      enactedEpoch: 0,
      droppedEpoch: 0,
      expiredEpoch: 0,
      expiration: 0,
      metadata: {},
    });
  });

  it.each([
    ["the transaction has no proposals", []],
    ["no row has the asked index", [first, row]],
  ])("rejects as not found when %s", async (_description, answer) => {
    rows = answer;

    await expect(
      provider.fetchGovernanceProposal(txHash, 2),
    ).rejects.toMatchObject({ name: "ProviderError", kind: "notFound" });
  });
});

describe("KoiosProvider.fetchAssetMetadata", () => {
  const assetRow = (minting_tx_metadata: unknown) => ({
    fingerprint: "asset1fingerprint",
    total_supply: "1",
    minting_tx_hash: txHash,
    mint_cnt: 2,
    minting_tx_metadata,
  });
  const supply = {
    fingerprint: "asset1fingerprint",
    totalSupply: "1",
    mintingTxHash: txHash,
    mintCount: 2,
  };
  const token = { name: "Token", image: "ipfs://image" };

  it.each([
    ["no metadata", null],
    ["only other labels", { "777": { "": {} } }],
    [
      "721 metadata of another policy",
      { "721": { [otherPolicyId]: { Token: token } } },
    ],
    [
      "721 metadata of another name",
      { "721": { [policyId]: { Other: token } } },
    ],
  ])(
    "leaves the metadata out when the mint had %s",
    async (_description, metadata) => {
      rows = [assetRow(metadata)];

      await expect(provider.fetchAssetMetadata(unit)).resolves.toStrictEqual(
        supply,
      );
    },
  );

  it("adds the 721 metadata of the asset", async () => {
    rows = [assetRow({ "721": { [policyId]: { Token: token } } })];

    await expect(provider.fetchAssetMetadata(unit)).resolves.toStrictEqual({
      ...token,
      ...supply,
    });
  });
});
