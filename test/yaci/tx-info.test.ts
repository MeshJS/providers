import { YaciProvider } from "@meshsdk/provider";

const hash = "a8604acbff521bdba86994a4047ac978e28cadd9ea80f6ce363ed928a6912a64";
const blockHash =
  "01bb2b6ebca7a40779185264019c419dcb4cf7ce0456ac85880046cfeb11a6cc";

const block = { hash: blockHash, number: 5213, slot: 7004 };
const address =
  "addr_test1qq7ddgxxfa8mj0r0g6y4huw65p48wmjs6pcd6wrs5ayr7m5l8njwktp4y4ual4z69d07dwvpnmggvup7lpgx57tycm7qympf79";

/** An output as Yaci Store lists it, and one that it does not have */
const output = (output_index: number, quantity: number | null) => ({
  tx_hash: hash,
  output_index,
  address: quantity === null ? null : address,
  amount: quantity === null ? null : [{ unit: "lovelace", quantity }],
});

/** What Yaci Store 2.0.7 says of a transaction, without its inputs */
const transaction = {
  hash,
  block_height: 5213,
  slot: 7004,
  outputs: [output(0, 49926678640)],
  utxo_count: 1,
  total_output: 49926678640,
  fees: 175181,
  ttl: 0,
  validity_interval_start: 0,
  collateral_inputs: [] as unknown[],
  total_collateral: null as number | null,
  invalid: false,
};

/** The same of one that ran a script */
const withScript = {
  ...transaction,
  outputs: [output(0, 49923958377)],
  total_output: 49923958377,
  fees: 183322,
  collateral_inputs: [output(0, 49924141699)],
  total_collateral: 274983,
};

/** The same of one whose script failed: `invalid` is false here too */
const withFailedScript = {
  ...withScript,
  outputs: [output(0, null), output(1, null)],
  total_output: 0,
  fees: 302178,
  total_collateral: 302178,
};

const providerWith = (answers: Record<string, unknown>) => {
  const provider = new YaciProvider("http://yaci.invalid");
  const get = jest.fn(async (path: string) => {
    if (path in answers) return { status: 200, data: answers[path] };
    throw Object.assign(new Error("Request failed with status code 404"), {
      isAxiosError: true,
      response: { status: 404, data: "" },
    });
  });
  return Object.assign(provider, { _axiosInstance: { get } });
};

describe("YaciProvider.fetchTxInfo", () => {
  it("reads the fields of Yaci Store", async () => {
    const provider = providerWith({
      [`txs/${hash}`]: transaction,
      "blocks/5213": block,
    });

    await expect(provider.fetchTxInfo(hash)).resolves.toEqual({
      hash,
      block: blockHash,
      blockHeight: 5213,
      slot: "7004",
      fees: "175181",
      invalidBefore: "",
      invalidAfter: "",
      validContract: true,
    });
  });

  it("reads the validity interval", async () => {
    const provider = providerWith({
      [`txs/${hash}`]: {
        ...transaction,
        validity_interval_start: 6900,
        ttl: 7200,
      },
      "blocks/5213": block,
    });

    await expect(provider.fetchTxInfo(hash)).resolves.toMatchObject({
      invalidBefore: "6900",
      invalidAfter: "7200",
    });
  });

  it.each([
    ["ran no script", transaction, true],
    ["ran a script that passed", withScript, true],
    ["ran a script that failed", withFailedScript, false],
    [
      "ran a script that failed, once Yaci Store says so",
      { ...withScript, invalid: true },
      false,
    ],
    [
      "has outputs that were pruned",
      { ...withScript, outputs: [output(0, null)], total_output: 0 },
      undefined,
    ],
    [
      "has no outputs and no total collateral",
      { ...withFailedScript, total_collateral: null },
      undefined,
    ],
    [
      "comes without collateral inputs from another server",
      { ...transaction, collateral_inputs: undefined },
      undefined,
    ],
    [
      "failed on a server with the field of Blockfrost",
      { ...withScript, valid_contract: false },
      false,
    ],
  ])(
    "gives validContract of a transaction that %s",
    async (_, answer, validContract) => {
      const provider = providerWith({
        [`txs/${hash}`]: answer,
        "blocks/5213": block,
      });

      const info = await provider.fetchTxInfo(hash);

      expect(info.validContract).toBe(validContract);
      expect("validContract" in info).toBe(validContract !== undefined);
    },
  );

  it.each([
    ["does not give the block", {}],
    [
      "has another block at this height",
      { "blocks/5213": { ...block, hash: "ff".repeat(32), slot: 7011 } },
    ],
  ])("leaves out the block when the store %s", async (_, blocks) => {
    const provider = providerWith({ [`txs/${hash}`]: transaction, ...blocks });

    const info = await provider.fetchTxInfo(hash);

    expect(info).toMatchObject({ hash, blockHeight: 5213, slot: "7004" });
    expect(info.block).toBeUndefined();
  });

  it("rejects when the transaction is not there", async () => {
    await expect(providerWith({}).fetchTxInfo(hash)).rejects.toMatchObject({
      kind: "notFound",
      status: 404,
    });
  });
});

describe("YaciProvider.fetchUTxOs", () => {
  it("says that a failed transaction did not make its outputs", async () => {
    const provider = providerWith({
      [`txs/${hash}/utxos`]: { hash, outputs: withFailedScript.outputs },
    });
    const failure = {
      kind: "notFound",
      message: expect.stringContaining("its script failed"),
    };

    await expect(provider.fetchUTxOs(hash)).rejects.toMatchObject(failure);
    await expect(provider.fetchUTxOs(hash, 0)).rejects.toMatchObject(failure);
  });

  it("leaves out the outputs that were pruned", async () => {
    const provider = providerWith({
      [`txs/${hash}/utxos`]: {
        hash,
        outputs: [output(0, null), output(1, 5_000_000)],
      },
    });

    await expect(provider.fetchUTxOs(hash)).resolves.toMatchObject([
      {
        input: { txHash: hash, outputIndex: 1 },
        output: {
          address,
          amount: [{ unit: "lovelace", quantity: "5000000" }],
        },
      },
    ]);
    await expect(provider.fetchUTxOs(hash, 0)).resolves.toEqual([]);
  });
});

describe("YaciProvider.onTxConfirmed", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("calls back when the transaction is in a block", async () => {
    jest.useFakeTimers();
    const provider = providerWith({
      [`txs/${hash}`]: transaction,
      "blocks/5213": block,
      [`blocks/${blockHash}`]: { hash: blockHash, confirmations: 3 },
    });
    const confirmed = jest.fn();

    provider.onTxConfirmed(hash, confirmed);
    await jest.advanceTimersByTimeAsync(5_000);

    expect(confirmed).toHaveBeenCalledTimes(1);
  });
});
