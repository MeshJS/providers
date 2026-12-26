import { AxiosInstance } from "axios";

import {
  AccountInfo,
  Action,
  Asset,
  AssetMetadata,
  BlockInfo,
  castProtocol,
  DEFAULT_FETCHER_OPTIONS,
  fromUTF8,
  GovernanceProposalInfo,
  IEvaluator,
  IFetcher,
  IFetcherOptions,
  IListener,
  ISubmitter,
  NativeScript,
  PlutusScript,
  Protocol,
  ProviderError,
  SUPPORTED_HANDLES,
  TransactionInfo,
  Unit,
  UTxO,
} from "@meshsdk/common";
import {
  normalizePlutusScript,
  resolveRewardAddress,
  toScriptRef,
} from "@meshsdk/core-cst";

import { utxosToAssets } from "./common/utxos-to-assets";
import { ProviderOptions, YaciStakeCertificate } from "./types";
import {
  createClient,
  emptyIfUnseen,
  fetchPage,
  fetchPart,
  notFound,
  parseEvaluationError,
  parseHttpError,
  SUBMIT_KINDS,
  toRedeemerTag,
  unsupported,
} from "./utils";
import { parseAssetUnit } from "./utils/parse-asset-unit";

/**
 * Whether an output is there: Yaci Store lists the outputs that a transaction with a failed
 * script did not make, and those spent long ago that it has pruned, without an amount.
 */
const isStored = ({ amount }: Pick<YaciUTxO, "amount">): boolean => !!amount;

/**
 * Whether the scripts of a transaction passed, undefined when the answer does not tell it. Yaci
 * Store has a field `invalid` and never sets it. When a script fails, the ledger makes none of
 * the outputs and takes the whole collateral for the fee; without collateral no script ran.
 */
const scriptsPassed = (
  transaction: YaciTransactionOutcome,
): boolean | undefined => {
  const { collateral_inputs: collateral, outputs } = transaction;
  if (typeof transaction.valid_contract === "boolean")
    return transaction.valid_contract;
  if (transaction.invalid) return false;
  if (!collateral || !outputs) return undefined;
  if (collateral.length === 0 || outputs.some(isStored)) return true;
  return transaction.fees === transaction.total_collateral ? false : undefined;
};

/**
 * Yaci DevKit is a development tool designed for rapid and efficient Cardano blockchain development. It allows developers to create and destroy custom Cardano devnets in seconds, providing fast feedback loops and simplifying the iteration process.
 *
 * Get started:
 * ```typescript
 * import { YaciProvider } from "@meshsdk/core";
 * const provider = new YaciProvider('<YACI_URL>', '<OPTIONAL_ADMIN_URL>');
 * ```
 */
export class YaciProvider
  implements IFetcher, IListener, ISubmitter, IEvaluator
{
  private readonly _axiosInstance: AxiosInstance;
  private readonly _adminAxiosInstance: AxiosInstance | undefined;

  /**
   * Set the URL of the instance.
   * @param baseUrl The base URL of the instance.
   * @param adminUrl Optional base URL of the admin API of a devnet
   * @param options Optional timeout, for both APIs
   */
  constructor(
    baseUrl = "https://yaci-node.meshjs.dev/api/v1/",
    adminUrl?: string,
    options?: ProviderOptions,
  ) {
    this._axiosInstance = createClient({ baseURL: baseUrl }, options);
    if (adminUrl) {
      this._adminAxiosInstance = createClient({ baseURL: adminUrl }, options);
    }
  }

  /**
   * Obtain information about a specific stake account.
   *
   * Yaci Store does not tell whether an account is registered. `active` is true for an account
   * with a pool or with rewards, else it is what the newest certificate of the account says. That
   * is looked for among the last 1000 registrations and the last 1000 deregistrations: on a long
   * chain, `active` can be false for an account that was registered before them.
   * @param address - Wallet address to fetch account information
   */
  async fetchAccountInfo(address: string): Promise<AccountInfo> {
    const rewardAddress = address.startsWith("addr")
      ? resolveRewardAddress(address)
      : address;

    try {
      const { data, status } = await this._axiosInstance.get(
        `accounts/${rewardAddress}`,
      );

      if (status === 200)
        return <AccountInfo>{
          poolId: data.pool_id,
          active:
            data.pool_id != null ||
            data.withdrawable_amount > 0 ||
            (await this.hasRegistration(rewardAddress)),
          balance: data.controlled_amount?.toString(),
          rewards: data.withdrawable_amount?.toString(),
          withdrawals: data.withdrawals_sum,
        };

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  private resolveScriptRef = async (
    scriptHash: string,
  ): Promise<string | undefined> => {
    if (scriptHash) {
      const { type } = await fetchPart(
        this._axiosInstance,
        `scripts/${scriptHash}`,
      );
      let script;
      if (type.startsWith("plutus")) {
        const plutusScript = await this.fetchPlutusScriptCBOR(scriptHash);
        const normalized = normalizePlutusScript(plutusScript, "DoubleCBOR");
        script = <PlutusScript>{
          version: type.replace("plutus", ""),
          code: normalized,
        };
      } else {
        script = await this.fetchNativeScriptJSON(scriptHash);
      }

      return toScriptRef(script).toCbor();
    }

    return undefined;
  };

  private toUTxO = async (
    bfUTxO: YaciUTxO,
    tx_hash: string,
  ): Promise<UTxO> => ({
    input: {
      outputIndex: bfUTxO.output_index,
      txHash: tx_hash,
    },
    output: {
      address: bfUTxO.address,
      amount: bfUTxO.amount.map((utxo) => {
        // diff bf
        return { ...utxo, quantity: utxo.quantity.toString() };
      }),
      dataHash: bfUTxO.data_hash ?? undefined,
      plutusData: bfUTxO.inline_datum ?? undefined,
      scriptRef: bfUTxO.script_ref
        ? bfUTxO.script_ref
        : bfUTxO.reference_script_hash
          ? await this.resolveScriptRef(bfUTxO.reference_script_hash)
          : undefined,
      scriptHash: bfUTxO.reference_script_hash,
    },
  });

  /**
   * The hash of a transaction's block, of which Yaci Store tells the height only. Undefined when
   * the store does not give the block, or has another one at this height after a fork.
   */
  private async fetchBlockHash(
    height: number | undefined,
    slot: number,
  ): Promise<string | undefined> {
    if (height === undefined) return undefined;
    try {
      const { data } = await this._axiosInstance.get(`blocks/${height}`);
      return data.slot === slot ? data.hash : undefined;
    } catch {
      // The transaction itself was found
      return undefined;
    }
  }

  /** Whether the newest certificate of a stake address is a registration */
  private async hasRegistration(rewardAddress: string): Promise<boolean> {
    try {
      const [registrations, deregistrations] = await Promise.all([
        this.fetchCertificates("registrations", rewardAddress),
        this.fetchCertificates("deregistrations", rewardAddress),
      ]);
      const [newest] = [...registrations.found, ...deregistrations.found].sort(
        (a, b) =>
          b.slot - a.slot ||
          b.tx_index - a.tx_index ||
          b.cert_index - a.cert_index,
      );
      return (
        newest?.type === "STAKE_REGISTRATION" &&
        // Else a newer deregistration may be among those that were not read
        newest.slot > deregistrations.readTo
      );
    } catch (error) {
      // A store without these endpoints: nothing says that the account is registered
      if (ProviderError.is(error) && error.status === 404) return false;
      throw error;
    }
  }

  /**
   * Certificates of a stake address, the newest one among them, and the slot down to which the
   * list was read, 0 for all of it. Yaci Store lists the certificates of all addresses together,
   * the newest slot first and in no order inside a slot.
   */
  private async fetchCertificates(
    kind: "registrations" | "deregistrations",
    rewardAddress: string,
  ): Promise<{ found: YaciStakeCertificate[]; readTo: number }> {
    const found: YaciStakeCertificate[] = [];
    let readTo = 0;
    for (let page = 1; page <= 10; page++) {
      const rows: YaciStakeCertificate[] = await fetchPage(
        this._axiosInstance,
        `stake/${kind}?page=${page}&count=100`,
      );
      found.push(...rows.filter(({ address }) => address === rewardAddress));
      // A page that is not full is the last one
      readTo = rows[99]?.slot ?? 0;
      // All that is left is older than what is found, or there is nothing left
      if (!readTo || (found[0] && readTo < found[0].slot)) break;
    }
    return { found, readTo };
  }

  /**
   * Fetches the assets for a given address.
   * @param address - The address to fetch assets for
   * @returns A map of asset unit to quantity
   */
  async fetchAddressAssets(
    address: string,
  ): Promise<{ [key: string]: string }> {
    const utxos = await this.fetchAddressUTxOs(address);
    return utxosToAssets(utxos);
  }

  /**
   * UTXOs of the address. A failed request rejects.
   * @param address - The address to fetch UTXO
   * @param asset - UTXOs of a given asset​
   * @returns - Array of UTxOs
   */
  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const filter = asset !== undefined ? `/${asset}` : "";
    const url = `addresses/${address}/utxos` + filter;

    const paginateUTxOs = async (
      page = 1,
      utxos: UTxO[] = [],
    ): Promise<UTxO[]> => {
      const rows = await fetchPage(this._axiosInstance, `${url}?page=${page}`);

      return rows.length > 0
        ? paginateUTxOs(page + 1, [
            ...utxos,
            ...(await Promise.all(
              rows.map((utxo) => this.toUTxO(utxo, utxo.tx_hash)),
            )),
          ])
        : utxos;
    };

    return paginateUTxOs();
  }

  /**
   * Fetches transactions for a given address using the Blockfrost-compatible
   * `/addresses/{address}/transactions` endpoint, then resolves full
   * `TransactionInfo` via `/txs/{hash}` for each transaction. A failed request
   * rejects; transactions that the store has pruned are left out.
   * @param address - The Cardano address to query
   * @param option - Pagination options (maxPage, order)
   */
  async fetchAddressTxs(
    address: string,
    option: IFetcherOptions = DEFAULT_FETCHER_OPTIONS,
  ): Promise<TransactionInfo[]> {
    const pageSize = 100;
    const results: TransactionInfo[] = [];

    for (let page = 1; page <= (option.maxPage ?? 100); page++) {
      const rows = await fetchPage(
        this._axiosInstance,
        `addresses/${address}/transactions?page=${page}&count=${pageSize}&order=${option.order ?? "desc"}`,
      );
      // The store goes on listing the transactions that it has pruned
      const found = await Promise.all(
        rows.map(({ tx_hash: hash }) =>
          this.fetchTxInfo(hash).then((info) => [info], emptyIfUnseen),
        ),
      );
      results.push(...found.flat());

      if (rows.length < pageSize) break;
    }

    return results;
  }

  /**
   * Fetches the asset addresses for a given asset. A failed request rejects.
   * @param asset - The asset to fetch addresses for
   */
  async fetchAssetAddresses(
    asset: string,
  ): Promise<{ address: string; quantity: string }[]> {
    const { policyId, assetName } = parseAssetUnit(asset);
    const holders: { address: string; quantity: string }[] = [];
    // The pages of this list are counted from 0, unlike those of the others
    for (let page = 0; ; page++) {
      const rows = await fetchPage(
        this._axiosInstance,
        `assets/${policyId}${assetName}/addresses?page=${page}&count=100`,
      );
      holders.push(...rows);
      if (rows.length < 100) return holders;
    }
  }

  /**
   * Fetches the metadata for a given asset.
   * @param asset - The asset to fetch metadata for
   * @returns The metadata for the asset
   */
  async fetchAssetMetadata(asset: string): Promise<AssetMetadata> {
    try {
      const { policyId, assetName } = parseAssetUnit(asset);
      const { data, status } = await this._axiosInstance.get(
        `assets/${policyId}${assetName}`,
      );

      if (status === 200)
        return <AssetMetadata>{
          ...data.onchain_metadata,
        };

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Fetches the block information for a given block hash.
   * @param hash The block hash to fetch from
   * @returns The block information
   */
  async fetchLatestBlock(): Promise<BlockInfo> {
    return this.fetchBlockInfo("latest");
  }

  async fetchBlockInfo(hash: string): Promise<BlockInfo> {
    try {
      const { data, status } = await this._axiosInstance.get(`blocks/${hash}`);

      if (status === 200)
        return <BlockInfo>{
          confirmations: data.confirmations,
          epoch: data.epoch,
          epochSlot: data.epoch_slot?.toString() ?? "",
          fees: data.fees,
          hash: data.hash,
          height: data.height ?? undefined,
          nextBlock: data.next_block ?? "",
          operationalCertificate: data.op_cert,
          output: data.output ?? "0",
          previousBlock: data.previous_block,
          size: data.size,
          slot: data.slot?.toString() ?? "",
          slotLeader: data.slot_leader ?? "",
          time: data.time,
          txCount: data.tx_count,
          VRFKey: data.block_vrf,
        };

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Fetches the list of assets for a given policy ID. A failed request rejects.
   * @param policyId The policy ID to fetch assets for
   * @param cursor The cursor for pagination
   * @returns The list of assets and the next cursor
   */
  async fetchCollectionAssets(
    policyId: string,
    cursor = 1,
  ): Promise<{ assets: Asset[]; next: string | number | null }> {
    const rows = await fetchPage(
      this._axiosInstance,
      `assets/policy/${policyId}?page=${cursor}`,
    );

    return {
      assets: rows.map((asset) => ({
        unit: asset.asset,
        quantity: asset.quantity,
      })),
      next: rows.length === 100 ? Number(cursor) + 1 : null,
    };
  }

  async fetchHandle(handle: string): Promise<object> {
    // ADA Handles are mainnet-only NFTs. Yaci DevKit is a local devnet tool
    // and has no handle registry — this method cannot be implemented here.
    throw unsupported(
      "fetchHandle is not supported by YaciProvider (Yaci DevKit is a local devnet with no ADA Handle registry).",
    );
  }

  async fetchHandleAddress(handle: string): Promise<string> {
    try {
      const assetName = fromUTF8(handle.replace("$", ""));
      const { data, status } = await this._axiosInstance.get(
        `assets/${SUPPORTED_HANDLES[1]}${assetName}/addresses`,
      );

      if (status === 200) {
        if (data.length === 0) throw notFound(`Handle ${handle}`);
        return data[0].address;
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Fetch the latest protocol parameters.
   * @param epoch Optional - The epoch to fetch protocol parameters for
   * @returns - Protocol parameters
   */
  async fetchProtocolParameters(epoch = Number.NaN): Promise<Protocol> {
    try {
      const { data, status } = await this._axiosInstance.get(
        `epochs/${isNaN(epoch) ? "latest" : epoch}/parameters`,
      );

      if (status === 200)
        return castProtocol({
          coinsPerUtxoSize: data.coins_per_utxo_size,
          collateralPercent: data.collateral_percent,
          decentralisation: data.decentralisation_param,
          epoch: data.epoch,
          keyDeposit: data.key_deposit,
          maxBlockExMem: data.max_block_ex_mem,
          maxBlockExSteps: data.max_block_ex_steps,
          maxBlockHeaderSize: data.max_block_header_size,
          maxBlockSize: data.max_block_size,
          maxCollateralInputs: data.max_collateral_inputs,
          maxTxExMem: data.max_tx_ex_mem,
          maxTxExSteps: data.max_tx_ex_steps,
          maxTxSize: data.max_tx_size,
          maxValSize: data.max_val_size,
          minFeeA: data.min_fee_a,
          minFeeB: data.min_fee_b,
          minPoolCost: data.min_pool_cost,
          poolDeposit: data.pool_deposit,
          priceMem: data.price_mem,
          priceStep: data.price_step,
        });

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Fetch the raw Plutus cost models for an epoch.
   * @param epoch Optional - The epoch to fetch cost models for; defaults to latest
   * @returns Ordered parameter arrays for Plutus V1, V2, and V3
   * @throws If any model is missing, empty, or contains values other than safe integers
   */
  async fetchCostModels(epoch?: number): Promise<number[][]> {
    const parameters = await this.get(`epochs/${epoch ?? "latest"}/parameters`);

    return ["PlutusV1", "PlutusV2", "PlutusV3"].map((language) => {
      const model = parameters?.cost_models_raw?.[language];
      if (
        !Array.isArray(model) ||
        model.length === 0 ||
        !model.every((value: unknown) => Number.isSafeInteger(value))
      ) {
        throw new Error(`Yaci returned no valid cost model for ${language}`);
      }
      return model;
    });
  }

  /**
   * Fetches the transaction information for a given transaction hash. Yaci Store does not tell
   * its `index`, `size` and `deposit`.
   * @param hash The transaction hash to fetch
   * @returns The transaction information
   */
  async fetchTxInfo(hash: string): Promise<TransactionInfo> {
    try {
      const { data, status } = await this._axiosInstance.get(`txs/${hash}`);

      if (status === 200) {
        const blockHeight = data.block_height ?? undefined;
        const transaction = <TransactionInfo>{
          block:
            data.block ?? (await this.fetchBlockHash(blockHeight, data.slot)),
          blockHeight,
          deposit: data.deposit,
          fees: data.fees?.toString(),
          hash: data.hash,
          index: data.index,
          // A bound that the transaction does not have is 0
          invalidAfter: `${data.invalid_hereafter ?? (data.ttl || "")}`,
          invalidBefore: `${data.invalid_before ?? (data.validity_interval_start || "")}`,
          slot: data.slot.toString(),
          size: data.size,
        };
        const validContract = scriptsPassed(data);
        return {
          ...transaction,
          ...(typeof validContract === "boolean" && { validContract }),
        };
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Get UTxOs for a given hash.
   * @param hash The transaction hash
   * @param index Optional - The output index for filtering post fetching
   * @returns - Array of UTxOs
   */
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    try {
      const { data, status } = await this._axiosInstance.get(
        `txs/${hash}/utxos`,
      );
      if (status === 200) {
        const listed = data.outputs as YaciUTxO[];
        const bfOutputs = listed.filter(isStored);
        if (listed.length > 0 && bfOutputs.length === 0) {
          throw new ProviderError(
            `Yaci Store does not have the outputs of transaction ${hash}: its script failed, or they were spent and pruned`,
            { kind: "notFound" },
          );
        }
        const outputsPromises: Promise<UTxO>[] = [];
        bfOutputs.forEach((output) => {
          outputsPromises.push(this.toUTxO(output, hash));
        });
        const outputs = await Promise.all(outputsPromises);

        if (index !== undefined) {
          return outputs.filter((utxo) => utxo.input.outputIndex === index);
        }

        return outputs;
      }
      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Fetches the governance proposal information using the Blockfrost-compatible
   * `/governance/proposals/{txHash}/{certIndex}` endpoint.
   * @param txHash - The transaction hash of the proposal
   * @param certIndex - The certificate index of the proposal
   */
  async fetchGovernanceProposal(
    txHash: string,
    certIndex: number,
  ): Promise<GovernanceProposalInfo> {
    try {
      const { data, status } = await this._axiosInstance.get(
        `governance/proposals/${txHash}/${certIndex}`,
      );

      if (status === 200) {
        return <GovernanceProposalInfo>{
          txHash: data.tx_hash,
          certIndex: data.cert_index,
          governanceType: data.governance_type,
          deposit: data.deposit,
          returnAddress: data.return_address,
          governanceDescription: JSON.stringify(
            data.governance_description ?? "",
          ),
          ratifiedEpoch: data.ratified_epoch ?? 0,
          enactedEpoch: data.enacted_epoch ?? 0,
          droppedEpoch: data.dropped_epoch ?? 0,
          expiredEpoch: data.expired_epoch ?? 0,
          expiration: data.expiration ?? 0,
          metadata: data.metadata ?? {},
        };
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  async get(url: string): Promise<any> {
    try {
      const { data, status } = await this._axiosInstance.get(url);
      if (status === 200) {
        return data;
      }
      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Allow you to listen to a transaction confirmation. Upon confirmation, the callback will be called.
   * @param txHash - The transaction hash to listen for confirmation
   * @param callback - The callback function to call when the transaction is confirmed
   * @param limit - The number of blocks to wait for confirmation
   */
  onTxConfirmed(txHash: string, callback: () => void, limit = 100): void {
    let attempts = 0;

    const checkTx = setInterval(() => {
      if (attempts >= limit) clearInterval(checkTx);

      this.fetchTxInfo(txHash)
        .then((txInfo) => {
          this.fetchBlockInfo(txInfo.block)
            .then((blockInfo) => {
              if (blockInfo?.confirmations > 0) {
                clearInterval(checkTx);
                callback();
              }
            })
            .catch(() => {
              attempts += 1;
            });
        })
        .catch(() => {
          attempts += 1;
        });
    }, 5_000);
  }

  /**
   * Submit a serialized transaction to the network.
   * @param tx - The serialized transaction in hex to submit
   * @returns The transaction hash of the submitted transaction
   */
  async submitTx(txHex: string): Promise<string> {
    try {
      const headers = { "Content-Type": "text/plain" };
      const { status, data } = await this._axiosInstance.post(
        "/tx/submit",
        txHex,
        {
          headers,
        },
      );

      if (
        (status === 200 || status === 202) &&
        typeof data === "string" &&
        /^[0-9a-f]{64}$/i.test(data)
      ) {
        return data;
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error, SUBMIT_KINDS);
    }
  }

  /**
   * Evaluates the resources required to execute the transaction
   * @param tx - The transaction to evaluate
   */
  async evaluateTx(
    txHex: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    // TODO: additionalUtxos/additionalTxs dep on utxoprc implementation

    try {
      const headers = { "Content-Type": "application/cbor" };
      const { status, data } = await this._axiosInstance.post(
        "utils/txs/evaluate",
        txHex,
        {
          headers,
        },
      );

      const evaluation = data?.result?.EvaluationResult;
      if (
        (status === 200 || status === 202) &&
        evaluation &&
        typeof evaluation === "object" &&
        !Array.isArray(evaluation)
      ) {
        const result: Omit<Action, "data">[] = [];

        Object.keys(evaluation).forEach((key) => {
          const [tagKey, index] = key.split(":");
          const { memory, steps } = evaluation[key] ?? {};
          if (
            !/^[a-z]+:\d+$/.test(key) ||
            !Number.isSafeInteger(Number(index)) ||
            !Number.isSafeInteger(memory) ||
            memory < 0 ||
            !Number.isSafeInteger(steps) ||
            steps < 0
          ) {
            throw parseHttpError(data);
          }

          result.push({
            tag: toRedeemerTag(tagKey!),
            index: Number(index),
            budget: { mem: memory, steps },
          });
        });

        return result;
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseEvaluationError(error, txHex);
    }
  }

  async getDevnetInfo(): Promise<void> {
    try {
      if (this._adminAxiosInstance === undefined)
        throw new Error("Admin URL not provided");
      const { status, data } = await this._adminAxiosInstance.get(
        `local-cluster/api/admin/devnet`,
      );

      if (status === 200) {
        return data;
      }
      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  async getGenesisByEra(era: string): Promise<void> {
    try {
      if (this._adminAxiosInstance === undefined)
        throw new Error("Admin URL not provided");
      const { status, data } = await this._adminAxiosInstance.get(
        `local-cluster/api/admin/devnet/genesis/${era}`,
      );

      if (status === 200) {
        return data;
      }
      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Topup address with ADA
   * @param address - Address to topup
   * @param amount - Amount to topup
   */
  async addressTopup(address: string, amount: string): Promise<void> {
    try {
      if (this._adminAxiosInstance === undefined)
        throw new Error("Admin URL not provided");
      const headers = { "Content-Type": "application/json", accept: "*/*" };
      const { status, data } = await this._adminAxiosInstance.post(
        "local-cluster/api/addresses/topup",
        JSON.stringify({ address: address, adaAmount: parseInt(amount) }),
        {
          headers,
        },
      );

      if (status === 200) {
        return data;
      }
      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  private async fetchPlutusScriptCBOR(scriptHash: string): Promise<string> {
    const url = `scripts/${scriptHash}/cbor`;
    return (await fetchPart(this._axiosInstance, url)).cbor;
  }

  private async fetchNativeScriptJSON(
    scriptHash: string,
  ): Promise<NativeScript> {
    const url = `scripts/${scriptHash}/json`;
    return (await fetchPart(this._axiosInstance, url)).json;
  }
}

type YaciUTxO = {
  output_index: number;
  amount: Array<{
    unit: Unit;
    quantity: number;
  }>;
  address: string;
  data_hash?: string;
  inline_datum?: string;
  collateral?: boolean;
  reference_script_hash?: string;
  script_ref?: string;
};

/** The part of the answer of `txs/{hash}` that tells whether the scripts passed */
type YaciTransactionOutcome = {
  valid_contract?: boolean;
  invalid?: boolean;
  collateral_inputs?: unknown[];
  outputs?: Pick<YaciUTxO, "amount">[];
  fees?: number;
  total_collateral?: number | null;
};
