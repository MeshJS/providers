import { ProviderError } from "@meshsdk/common";

import {
  BitcoinAddressInfo,
  BitcoinScriptInfo,
  BitcoinTxInfo,
  BitcoinTxStatus,
  BitcoinUTxO,
} from "./types/bitcoin";
import { ProviderOptions } from "./types/provider-options";
import {
  parseFetchError,
  statusKind,
  SUBMIT_KINDS,
  textOf,
  timeoutOf,
  withTimeout,
} from "./utils";

export type BlockstreamNetwork = "mainnet" | "testnet";

type EsploraHeaders = Record<string, string>;

type EsploraClientOptions = ProviderOptions & {
  name: string;
  baseUrl: string;
  getHeaders?: () => Promise<EsploraHeaders>;
  onUnauthorized?: () => void;
};

/**
 * Shared Esplora HTTP client. Not part of the public package surface.
 * Public providers implement `IBitcoinProvider`; this base only supplies the HTTP methods.
 */
export class EsploraBitcoinClient {
  private readonly name: string;
  private readonly baseUrl: string;
  private readonly getHeaders: () => Promise<EsploraHeaders>;
  private readonly onUnauthorized?: () => void;
  protected readonly timeoutMs: number;

  constructor({
    name,
    baseUrl,
    getHeaders,
    onUnauthorized,
    ...options
  }: EsploraClientOptions) {
    this.name = name;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.getHeaders = getHeaders ?? (async () => ({}));
    this.onUnauthorized = onUnauthorized;
    this.timeoutMs = timeoutOf(options);
  }

  private async request(
    path: string,
    init?: RequestInit,
    allowRetry = true,
  ): Promise<Response> {
    const headers = {
      ...(await this.getHeaders()),
      ...Object.fromEntries(new Headers(init?.headers).entries()),
    };
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    if (res.status === 401 && allowRetry && this.onUnauthorized) {
      this.onUnauthorized();
      return this.request(path, init, false);
    }
    return res;
  }

  /** Sends a request and reads its answer, as `read` does when it is a success */
  private async send<T>(
    what: string,
    path: string,
    read: (res: Response) => Promise<T>,
    init?: RequestInit,
    kinds?: Parameters<typeof statusKind>[2],
  ): Promise<T> {
    const failed = `[${this.name}] ${what} failed`;
    return withTimeout(failed, this.timeoutMs, async (signal) => {
      let res: Response;
      try {
        res = await this.request(path, { ...init, signal });
        if (res.ok) return await read(res);
      } catch (error) {
        // The request for a token has failed
        if (ProviderError.is(error)) throw error;
        throw parseFetchError(failed, error);
      }

      const { status, statusText } = res;
      const body = await res.text().catch(() => undefined);
      throw new ProviderError(
        `${failed}: ${textOf(body) ?? `${status} ${statusText}`}`,
        // Esplora explains itself in plain text
        { kind: statusKind(status, undefined, kinds), status, body },
      );
    });
  }

  protected async get<T>(path: string): Promise<T> {
    return this.send(`GET ${path}`, path, (res) => res.json());
  }

  async fetchAddressInfo(address: string): Promise<BitcoinAddressInfo> {
    return this.get(`/address/${encodeURIComponent(address)}`);
  }

  async fetchAddressUTxOs(address: string): Promise<BitcoinUTxO[]> {
    return this.get(`/address/${encodeURIComponent(address)}/utxo`);
  }

  async fetchUTxO(txid: string, vout?: number): Promise<BitcoinUTxO[]> {
    const encodedTxid = encodeURIComponent(txid);
    const [tx, outspends] = await Promise.all([
      this.get<BitcoinTxInfo>(`/tx/${encodedTxid}`),
      this.get<{ spent: boolean }[]>(`/tx/${encodedTxid}/outspends`),
    ]);
    return tx.vout
      .map((out, index) => ({
        index,
        out,
        spent: outspends[index]?.spent ?? false,
      }))
      .filter(
        ({ index, spent }) => !spent && (vout === undefined || index === vout),
      )
      .map(({ index, out }) => ({
        txid,
        vout: index,
        value: out.value,
        status: tx.status,
      }));
  }

  async fetchAddressTxs(
    address: string,
    lastSeenTxid?: string,
  ): Promise<BitcoinTxInfo[]> {
    const suffix = lastSeenTxid
      ? `/txs/chain/${encodeURIComponent(lastSeenTxid)}`
      : "/txs";
    return this.get(`/address/${encodeURIComponent(address)}${suffix}`);
  }

  async fetchTxInfo(txid: string): Promise<BitcoinTxStatus> {
    return this.get(`/tx/${encodeURIComponent(txid)}/status`);
  }

  async fetchFeeEstimates(blocks: number): Promise<number> {
    const estimates = await this.get<Record<string, number>>("/fee-estimates");
    const rate = estimates[String(blocks)];
    if (rate === undefined) {
      const available = Object.keys(estimates)
        .map(Number)
        .sort((a, b) => a - b);
      const closest =
        available.find((t) => t >= blocks) ?? available[available.length - 1];
      return closest !== undefined ? (estimates[String(closest)] ?? 2) : 2;
    }
    return rate;
  }

  async fetchScriptInfo(hash: string): Promise<BitcoinScriptInfo> {
    return this.get(`/scripthash/${encodeURIComponent(hash)}`);
  }

  async fetchScriptUTxOs(hash: string): Promise<BitcoinUTxO[]> {
    return this.get(`/scripthash/${encodeURIComponent(hash)}/utxo`);
  }

  async fetchScriptTxs(
    hash: string,
    lastSeenTxid?: string,
  ): Promise<BitcoinTxInfo[]> {
    const suffix = lastSeenTxid
      ? `/txs/chain/${encodeURIComponent(lastSeenTxid)}`
      : "/txs";
    return this.get(`/scripthash/${encodeURIComponent(hash)}${suffix}`);
  }

  async submitTx(txHex: string): Promise<string> {
    return this.send(
      "submitTx",
      "/tx",
      (res) => res.text(),
      {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: txHex,
      },
      SUBMIT_KINDS,
    );
  }
}
