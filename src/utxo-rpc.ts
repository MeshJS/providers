import type * as spec from "@utxorpc/spec";
import { CardanoQueryClient, CardanoSubmitClient } from "@utxorpc/sdk";
import { submit } from "@utxorpc/spec";
import cbor from "cbor";

import {
  AccountInfo,
  Action,
  Asset,
  AssetMetadata,
  BlockInfo,
  bytesToHex,
  castProtocol,
  DEFAULT_FETCHER_OPTIONS,
  GovernanceProposalInfo,
  hexToBytes,
  IEvaluator,
  IFetcher,
  IFetcherOptions,
  IListener,
  ISubmitter,
  Protocol,
  RedeemerTagType,
  toBytes,
  TransactionInfo,
  UTxO,
} from "@meshsdk/common";
import {
  Address,
  CardanoSDKUtil,
  deserializePlutusScript,
} from "@meshsdk/core-cst";

import { utxosToAssets } from "./common/utxos-to-assets";
import { ProviderOptions } from "./types/provider-options";
import { scriptFailed, timeoutOf, unsupported, withTimeout } from "./utils";

/** The same client of the SDK, whose requests end with the signal: the SDK itself takes none */
const withSignal = <Client extends { inner: object }>(
  client: Client,
  signal: AbortSignal,
): Client =>
  Object.create(client, {
    inner: {
      value: Object.fromEntries(
        Object.entries(client.inner).map(([name, send]) => [
          name,
          (request: unknown) => send(request, { signal }),
        ]),
      ),
    },
  });

/**
 * A UTxO RPC Provider for [MeshJS](https://meshjs.dev/) Transaction Builder Library.
 *
 * Example usage of how to use the UTxO RPC provider with Mesh to build and submit a transaction.
 * ```
 * // Step #1
 * // Import Mesh SDK and UTxO RPC provider
 * import { Transaction, MeshWallet, U5CProvider } from "@meshsdk/core";
 *
 * async function main() {
 *   // Step #2
 *   // Create a new U5C provider
 *   const provider = new U5CProvider({
 *     url: "http://localhost:50051",
 *     headers: {
 *       "dmtr-api-key": "<api-key>",
 *     },
 *   });
 *
 *   // Step #3
 *   // Create a new wallet from a mnemonic
 *   const wallet = new MeshWallet({
 *     networkId: 0, // 0: testnet, 1: mainnet
 *     fetcher: provider,
 *     submitter: provider,
 *     key: {
 *       type: "mnemonic",
 *       words: [
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *         "solution",
 *       ],
 *     },
 *   });
 *
 *   // Optional: Print the wallet address
 *   console.log(wallet.getChangeAddress());
 *
 *   // Optional: Print the wallet utxos
 *   console.log(await provider.fetchAddressUTxOs(wallet.getChangeAddress()));
 *
 *   // Step #4
 *   // Create an example transaction that sends 5 ADA to an address
 *   const tx = new Transaction({
 *     initiator: wallet,
 *     verbose: false,
 *   }).sendLovelace(
 *     "addr_test1vpvx0sacufuypa2k4sngk7q40zc5c4npl337uusdh64kv0c7e4cxr",
 *     "5000000"
 *   );
 *   const unsignedTx = await tx.build();
 *
 *   // Step #5
 *   // Sign the transaction
 *   const signedTx = await wallet.signTx(unsignedTx);
 *
 *   // Step #6
 *   // Submit the transaction to the blockchain network
 *   const txId = await provider.submitTx(signedTx);
 *
 *   // Optional: Print the transaction ID
 *   console.log("Transaction ID", txId);
 * }
 *
 * main().catch(console.error);
 * ```
 */
export class U5CProvider
  implements IFetcher, ISubmitter, IEvaluator, IListener
{
  // Clients for querying and submitting transactions on the Cardano blockchain.
  private queryClient: CardanoQueryClient;
  private submitClient: CardanoSubmitClient;
  private readonly timeoutMs: number;

  /**
   * Constructor initializes the query and submit clients with provided URL and optional headers.
   * @param url - The base URL for interacting with Cardano nodes.
   * @param headers - Optional HTTP headers for API requests.
   * @param timeoutMs - Optional timeout of a request.
   */
  constructor({
    url,
    headers,
    timeoutMs,
  }: {
    url: string;
    headers?: Record<string, string>;
  } & ProviderOptions) {
    this.timeoutMs = timeoutOf({ timeoutMs });

    this.queryClient = new CardanoQueryClient({
      uri: url,
      headers,
    });

    this.submitClient = new CardanoSubmitClient({
      uri: url,
      headers,
    });
  }

  /**
   * Allow you to listen to a transaction confirmation. Upon confirmation, the callback will be called.
   * @param txHash - The transaction hash to listen for confirmation
   * @param callback - The callback function to call when the transaction is confirmed
   * @param limit - The number of blocks to wait for confirmation
   */
  onTxConfirmed(txHash: string, callback: () => void, limit = 100): void {
    const onConfirmed = async () => {
      const updates = this.submitClient.waitForTx(hexToBytes(txHash));

      for await (const stage of updates) {
        console.log(JSON.stringify(updates));
        if (stage === submit.Stage.CONFIRMED) {
          callback();
          return; // Exit once confirmed
        }
      }
    };

    const timeoutId = setTimeout(() => {
      // Handle timeout if necessary (e.g., log or notify)
      console.log("Transaction confirmation timed out.");
    }, limit * 5000);

    // Start listening for confirmations and clear timeout on completion.
    onConfirmed()
      // Nobody else could catch this error, and it would end the process
      .catch((error) =>
        console.log(`Transaction confirmation failed: ${error}`),
      )
      .finally(() => clearTimeout(timeoutId));
  }

  /**
   * Evaluates the resources required to execute the transaction
   * @param tx - The transaction to evaluate
   */
  async evaluateTx(
    tx: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    // TODO: additionalUtxos/additionalTxs dep on utxoprc implementation

    const report = await this.call("evalTx", this.submitClient, (client) =>
      client.evalTx(hexToBytes(tx)),
    );
    const evaluation = report.report[0]!.chain.value!;
    const { errors, traces, redeemers: evalResult } = evaluation;
    if (errors.length > 0) {
      const message = errors.map(({ msg }) => msg).join("; ");
      const logs = traces.map(({ msg }) => msg);
      throw scriptFailed({ message, logs }, tx, evaluation);
    }

    const tagMap: { [key: number]: RedeemerTagType } = {
      // 0: "UNSPECIFIED",   // REDEEMER_PURPOSE_UNSPECIFIED
      1: "SPEND", // REDEEMER_PURPOSE_SPEND
      2: "MINT", // REDEEMER_PURPOSE_MINT
      3: "CERT", // REDEEMER_PURPOSE_CERT
      4: "REWARD", // REDEEMER_PURPOSE_REWARD
      5: "VOTE", // REDEEMER_PURPOSE_VOTE
      6: "PROPOSE", // REDEEMER_PURPOSE_PROPOSE
    };

    const result: Omit<Action, "data">[] = [];

    evalResult.map((action: spec.cardano.Redeemer) => {
      result.push({
        tag: tagMap[action.purpose!]!,
        index: action.index,
        budget: {
          mem: Number(action.exUnits!.memory),
          steps: Number(action.exUnits!.steps),
        },
      });
    });

    return result;
  }

  /**
   * Submit a serialized transaction to the network.
   * @param tx - The serialized transaction in hex to submit
   * @returns The transaction hash of the submitted transaction
   */
  async submitTx(tx: string): Promise<string> {
    const cbor = toBytes(tx);
    const hash = await this.call("submitTx", this.submitClient, (client) =>
      client.submitTx(cbor),
    );
    return bytesToHex(new Uint8Array(hash).buffer as ArrayBuffer);
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * The protocol only supports UTxO queries and transaction submission.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch account info.
   */
  fetchAccountInfo(_address: string): Promise<AccountInfo> {
    throw unsupported(
      "fetchAccountInfo is not supported by U5CProvider: the utxo-rpc gRPC protocol does not expose stake account data. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  async fetchAddressAssets(
    address: string,
  ): Promise<{ [key: string]: string }> {
    const utxos = await this.fetchAddressUTxOs(address);
    return utxosToAssets(utxos);
  }

  /**
   * Fetches the UTxOs for a given address.
   * @param address - The address to fetch UTxOs for
   * @param asset - The asset to filter UTxOs by (optional)
   * @returns UTxOs for the given address
   */
  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const addressBytes = hexToBytes(Address.fromBech32(address).toBytes());

    const utxoSearchResult = await this.call(
      "searchUtxos",
      this.queryClient,
      (client) => client.searchUtxosByAddress(new Uint8Array(addressBytes)),
    );

    return utxoSearchResult
      .map((item) => {
        const utxo = this._rpcUtxoToMeshUtxo(item.txoRef, item.parsedValued!);

        if (asset) {
          // Check if the output amount contains the specified asset
          if (
            utxo.output.amount.some((amountItem) => amountItem.unit === asset)
          ) {
            return utxo; // Return the utxo if asset matches
          }
          // If the asset does not match, return undefined
          return undefined;
        }

        // If no asset is specified, return the utxo directly
        return utxo;
      })
      .filter((utxo) => utxo !== undefined); // Filter out undefined results
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * The protocol only exposes UTxO state — there is no transaction-history API.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch address transactions.
   */
  async fetchAddressTxs(
    _address: string,
    _option: IFetcherOptions = DEFAULT_FETCHER_OPTIONS,
  ): Promise<TransactionInfo[]> {
    throw unsupported(
      "fetchAddressTxs is not supported by U5CProvider: the utxo-rpc gRPC protocol has no transaction-history endpoint. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * There is no asset-holder query in the protocol — only UTxO lookups by address/tx-ref.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to resolve asset holders.
   */
  fetchAssetAddresses(
    _asset: string,
  ): Promise<{ address: string; quantity: string }[]> {
    throw unsupported(
      "fetchAssetAddresses is not supported by U5CProvider: the utxo-rpc gRPC protocol has no asset-to-holder query. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * Asset metadata (CIP-25 / CIP-68) is off-chain data not exposed by the protocol.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch asset metadata.
   */
  fetchAssetMetadata(_asset: string): Promise<AssetMetadata> {
    throw unsupported(
      "fetchAssetMetadata is not supported by U5CProvider: the utxo-rpc gRPC protocol does not expose asset metadata. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * Block metadata (slot, epoch, VRF, etc.) is not part of the utxo-rpc spec.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch block information.
   */
  fetchBlockInfo(_hash: string): Promise<BlockInfo> {
    throw unsupported(
      "fetchBlockInfo is not supported by U5CProvider: the utxo-rpc gRPC protocol does not expose block metadata. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * There is no policy-scoped asset enumeration in the protocol.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to enumerate collection assets.
   */
  fetchCollectionAssets(
    _policyId: string,
    _cursor?: number | string,
  ): Promise<{ assets: Asset[]; next?: string | number | null }> {
    throw unsupported(
      "fetchCollectionAssets is not supported by U5CProvider: the utxo-rpc gRPC protocol has no policy-scoped asset query. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * ADA Handle resolution requires querying the on-chain handle policy — there is no
   * dedicated API for this in utxo-rpc. Use a companion HTTP provider.
   */
  fetchHandle(_handle: string): Promise<object> {
    throw unsupported(
      "fetchHandle is not supported by U5CProvider: the utxo-rpc gRPC protocol has no ADA Handle registry endpoint. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * ADA Handle resolution requires querying the on-chain handle policy — there is no
   * dedicated API for this in utxo-rpc. Use a companion HTTP provider.
   */
  fetchHandleAddress(_handle: string): Promise<string> {
    throw unsupported(
      "fetchHandleAddress is not supported by U5CProvider: the utxo-rpc gRPC protocol has no ADA Handle registry endpoint. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Unimplemented - open for contribution
   *
   * Fetches protocol parameters
   */
  async fetchProtocolParameters(epoch = Number.NaN): Promise<Protocol> {
    const rpcPParams = await this.call(
      "readParams",
      this.queryClient,
      (client) => client.readParams(),
    );
    if (rpcPParams === undefined || rpcPParams === null) {
      throw new Error(`Error fetching protocol parameters`);
    }
    return this._rpcPParamsToProtocol(rpcPParams);
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * The `readParams()` response (`PParams`) covers fee coefficients and slot limits
   * but does NOT include Plutus execution unit cost models.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch cost models.
   */
  async fetchCostModels(_epoch?: number): Promise<number[][]> {
    throw unsupported(
      "fetchCostModels is not supported by U5CProvider: the utxo-rpc PParams response does not include Plutus cost models. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * The protocol supports reading UTxOs by output reference but does not expose
   * transaction-level metadata (fees, validity range, block, etc.).
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch transaction info.
   */
  fetchTxInfo(_hash: string): Promise<TransactionInfo> {
    throw unsupported(
      "fetchTxInfo is not supported by U5CProvider: the utxo-rpc gRPC protocol has no transaction-info endpoint. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not complete - open for contribution
   *
   * Fetches output UTxOs of a given transaction hash.
   * @param hash - The transaction hash
   */
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    const txHashBytes = new Uint8Array(
      hexToBytes(hash),
    ) as Uint8Array<ArrayBuffer>;

    // Fetch specific UTxO if index is given
    if (index !== undefined) {
      const [utxo] = await this.call("readUtxos", this.queryClient, (client) =>
        client.readUtxosByOutputRef([
          { txHash: txHashBytes, outputIndex: index },
        ]),
      );
      return utxo
        ? [this._rpcUtxoToMeshUtxo(utxo.txoRef, utxo.parsedValued!)]
        : [];
    }

    // Otherwise, fetch all UTxOs in batches
    const batchSize = 100;
    let outputIndex = 0;
    const allUtxos: UTxO[] = [];

    while (true) {
      const batch = Array.from({ length: batchSize }, (_, i) => ({
        txHash: txHashBytes,
        outputIndex: outputIndex + i,
      }));

      const utxos = await this.call("readUtxos", this.queryClient, (client) =>
        client.readUtxosByOutputRef(batch),
      );
      const meshUtxos = utxos.map((u) =>
        this._rpcUtxoToMeshUtxo(u.txoRef, u.parsedValued!),
      );
      allUtxos.push(...meshUtxos);

      if (utxos.length < batchSize) break;
      outputIndex += batchSize;
    }

    return allUtxos;
  }

  /**
   * Not available via the utxo-rpc gRPC protocol.
   * Governance proposal data is not part of the utxo-rpc spec.
   * Use a companion HTTP provider (Koios, Blockfrost, etc.) to fetch governance proposals.
   */
  async fetchGovernanceProposal(
    _txHash: string,
    _certIndex: number,
  ): Promise<GovernanceProposalInfo> {
    throw unsupported(
      "fetchGovernanceProposal is not supported by U5CProvider: the utxo-rpc gRPC protocol has no governance proposal endpoint. Use a companion HTTP provider such as Koios or Blockfrost.",
    );
  }

  /**
   * Not available for U5CProvider.
   * This provider uses gRPC — there is no generic HTTP pass-through endpoint.
   */
  get(_url: string): Promise<any> {
    throw unsupported(
      "get() is not supported by U5CProvider: this provider communicates over gRPC, not HTTP.",
    );
  }

  /**
   * Waits for transaction confirmation within a given timeout.
   * @param txId - The transaction hash.
   * @param timeout - Optional timeout in milliseconds.
   * @returns True if the transaction is confirmed within the timeout, otherwise false.
   */
  awaitTransactionConfirmation(
    txId: string,
    timeout?: number,
  ): Promise<boolean> {
    const onConfirmed = (async () => {
      const updates = this.submitClient.waitForTx(hexToBytes(txId));

      for await (const stage of updates) {
        if (stage == submit.Stage.CONFIRMED) {
          return true;
        }
      }

      return false;
    })();

    const onTimeout: Promise<boolean> = new Promise((resolve) =>
      setTimeout(() => resolve(false), timeout),
    );

    return Promise.race([onConfirmed, onTimeout]);
  }

  /** Sends a request with a client of the SDK, and ends it after the timeout */
  private call<T, Client extends { inner: object }>(
    method: string,
    client: Client,
    request: (client: Client) => Promise<T>,
  ): Promise<T> {
    return withTimeout(`U5CProvider ${method}`, this.timeoutMs, (signal) =>
      request(withSignal(client, signal)),
    );
  }

  /**
   * Helper function to convert an RPC UTxO object to a Mesh UTxO object.
   * @param rpcTxoRef - The transaction output reference from RPC.
   * @param rpcTxOutput - The transaction output details from RPC.
   * @returns A formatted UTxO object.
   */
  private _rpcUtxoToMeshUtxo(
    rpcTxoRef: spec.query.TxoRef,
    rpcTxOutput: spec.cardano.TxOutput,
  ): UTxO {
    const amount: Asset[] = [
      {
        unit: "lovelace",
        quantity: rpcTxOutput.coin.toString(),
      },
    ];
    rpcTxOutput.assets.forEach((ma) => {
      ma.assets.forEach((asset) => {
        amount.push({
          unit:
            Buffer.from(ma.policyId).toString("hex") +
            Buffer.from(asset.name).toString("hex"),
          quantity: asset.outputCoin.toString(),
        });
      });
    });

    let dataHash: string | undefined = undefined;
    let plutusData: string | undefined = undefined;

    if (rpcTxOutput.datum !== undefined) {
      if (
        rpcTxOutput.datum?.originalCbor &&
        rpcTxOutput.datum.originalCbor.length > 0
      ) {
        dataHash = Buffer.from(rpcTxOutput.datum.hash).toString("hex");
        plutusData = Buffer.from(rpcTxOutput.datum.originalCbor).toString(
          "hex",
        );
      } else if (rpcTxOutput.datum?.hash && rpcTxOutput.datum.hash.length > 0) {
        dataHash = Buffer.from(rpcTxOutput.datum.hash).toString("hex");
      }
    }

    let scriptRef: string | undefined = undefined;
    let scriptHash: string | undefined = undefined;

    if (rpcTxOutput.script !== undefined) {
      if (
        rpcTxOutput.script.script.case !== "native" &&
        rpcTxOutput.script.script.value
      ) {
        scriptRef = bytesToHex(
          rpcTxOutput.script.script.value.buffer as ArrayBuffer,
        );
        scriptRef = cbor.encode(Buffer.from(scriptRef, "hex")).toString("hex");
        let V: "V1" | "V2" | "V3";
        if (rpcTxOutput.script.script.case === "plutusV1") {
          V = "V1";
        } else if (rpcTxOutput.script.script.case === "plutusV2") {
          V = "V2";
        } else {
          V = "V3";
        }
        scriptHash = deserializePlutusScript(scriptRef!, V).hash();
      }
    }

    return {
      input: {
        outputIndex: rpcTxoRef.index,
        txHash: Buffer.from(rpcTxoRef.hash).toString("hex"),
      },
      output: {
        address: Address.fromBytes(
          CardanoSDKUtil.HexBlob.fromBytes(rpcTxOutput.address),
        ).toBech32(),
        amount: amount,
        dataHash: dataHash,
        plutusData: plutusData,
        scriptRef: scriptRef,
        scriptHash: scriptHash,
      },
    };
  }

  /**
   * Converts RPC protocol parameters to a Mesh Protocol object.
   * @param rpcPParams - The protocol parameters from the RPC.
   * @returns A Protocol object.
   */
  private _rpcPParamsToProtocol(rpcPParams: spec.cardano.PParams): Protocol {
    return castProtocol({
      coinsPerUtxoSize: Number(rpcPParams.coinsPerUtxoByte),
      collateralPercent: Number(rpcPParams.collateralPercentage),
      decentralisation: 0, // Deprecated in Babbage era.
      keyDeposit: Number(rpcPParams.stakeKeyDeposit),
      maxBlockExMem: Number(rpcPParams.maxExecutionUnitsPerBlock?.memory),
      maxBlockExSteps: Number(rpcPParams.maxExecutionUnitsPerBlock?.steps),
      maxBlockHeaderSize: Number(rpcPParams.maxBlockHeaderSize),
      maxBlockSize: Number(rpcPParams.maxBlockBodySize),
      maxCollateralInputs: Number(rpcPParams.maxCollateralInputs),
      maxTxExMem: Number(rpcPParams.maxExecutionUnitsPerTransaction?.memory),
      maxTxExSteps: Number(rpcPParams.maxExecutionUnitsPerTransaction?.steps),
      maxTxSize: Number(rpcPParams.maxTxSize),
      maxValSize: Number(rpcPParams.maxValueSize),
      minFeeA: Number(rpcPParams.minFeeCoefficient),
      minFeeB: Number(rpcPParams.minFeeConstant),
      minPoolCost: Number(rpcPParams.minPoolCost),
      poolDeposit: Number(rpcPParams.poolDeposit),
      priceMem: Number(rpcPParams.prices?.memory),
      priceStep: Number(rpcPParams.prices?.steps),
    });
  }
}
