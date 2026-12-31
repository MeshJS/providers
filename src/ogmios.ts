import {
  Action,
  IEvaluator,
  isNetwork,
  ISubmitter,
  Network,
  ProviderError,
  SUPPORTED_OGMIOS_LINKS,
  UTxO,
} from "@meshsdk/common";

import { ProviderOptions } from "./types";
import {
  getAdditionalUtxos,
  optionsIn,
  parseEvaluationError,
  parseHttpError,
  parseOgmiosError,
  timeoutOf,
  toRedeemerTag,
  withTimeout,
} from "./utils";

/** Opens a WebSocket, or throws a ProviderError when the URL itself is rejected */
const openSocket = (url: string): WebSocket => {
  try {
    return new WebSocket(url);
  } catch (error) {
    throw new ProviderError(
      error instanceof Error ? error.message : "Invalid Ogmios WebSocket URL",
      { kind: "invalidRequest", cause: error },
    );
  }
};

/** Waits for a socket to open or to get a message. Rejects when it closes before that. */
const next = (client: WebSocket, event: "open" | "message"): Promise<any> =>
  new Promise((resolve, reject) => {
    const onClose = ({ code, reason }: CloseEvent) => {
      client.removeEventListener?.(event, onEvent);
      const what =
        event === "open"
          ? "No connection to Ogmios"
          : "Ogmios closed the connection without an answer";
      reject(
        new ProviderError(`${what} (${reason || code})`, {
          kind: "unavailable",
        }),
      );
    };
    const onEvent = (value: any) => {
      client.removeEventListener?.("close", onClose);
      resolve(value);
    };
    client.addEventListener(event, onEvent, { once: true });
    client.addEventListener("close", onClose, { once: true });
  });

export class OgmiosProvider implements IEvaluator, ISubmitter {
  private readonly _baseUrl: string;
  private readonly _timeoutMs: number;

  constructor(baseUrl: string, options?: ProviderOptions);
  constructor(network: Network, options?: ProviderOptions);

  constructor(...args: unknown[]) {
    this._baseUrl = isNetwork(args[0])
      ? SUPPORTED_OGMIOS_LINKS[args[0]]
      : (args[0] as string);
    this._timeoutMs = timeoutOf(optionsIn(args));
  }

  /**
   * Evaluates the resources required to execute the transaction
   * @param cbor - The transaction CBOR hex string to evaluate
   * @param additionalUtxos - Optional array of additional UTxOs to include in the evaluation context for resolving transaction inputs
   * @param additionalTxs - Optional array of transaction CBOR hex strings to provide additional UTxOs from their outputs
   */
  async evaluateTx(
    cbor: string,
    additionalUtxos?: UTxO[],
    additionalTxs?: string[],
  ): Promise<Omit<Action, "data">[]> {
    const additionalUtxo = getAdditionalUtxos(
      "ogmios",
      additionalUtxos,
      additionalTxs,
    );

    const result = await this.request("evaluateTransaction", {
      transaction: {
        cbor,
      },
      additionalUtxo,
    }).catch((error) => {
      throw parseEvaluationError(error, cbor);
    });

    return Object.values(result).map((val: any) => {
      return <Omit<Action, "data">>{
        index: val.validator.index,
        tag: toRedeemerTag(val.validator.purpose),
        budget: {
          mem: val.budget.memory,
          steps: val.budget.cpu,
        },
      };
    });
  }

  async onNextTx(callback: (tx: unknown) => void): Promise<() => void> {
    const client = openSocket(this._baseUrl);
    try {
      await withTimeout("Ogmios", this._timeoutMs, () => next(client, "open"));
    } catch (error) {
      client.close();
      throw error;
    }

    this.send(client, "acquireMempool", {});

    client.addEventListener("message", (response: MessageEvent<string>) => {
      const { result } = JSON.parse(response.data);
      if (result === null) {
        return this.send(client, "acquireMempool", {});
      }

      if (result.transaction === null || result.transaction === undefined) {
        this.send(client, "acquireMempool", {});
      } else {
        callback(result);
      }

      this.send(client, "nextTransaction", {
        fields: "all",
      });
    });

    return () => client.close();
  }

  /**
   * Submit a serialized transaction to the network.
   * @param tx - The serialized transaction in hex to submit
   * @returns The transaction hash of the submitted transaction
   */
  async submitTx(tx: string): Promise<string> {
    const result = await this.request("submitTransaction", {
      transaction: {
        cbor: tx,
      },
    });
    if (!result.transaction) throw parseHttpError(result);
    return result.transaction.id;
  }

  async fetchProtocolParameters(): Promise<any> {
    return this.request("queryLedgerState/protocolParameters", {});
  }

  /** Sends a request on a connection of its own, and gives the `result` of its answer */
  private async request(method: string, params: unknown): Promise<any> {
    const client = openSocket(this._baseUrl);
    try {
      const { data } = await withTimeout(
        `Ogmios ${method}`,
        this._timeoutMs,
        async () => {
          await next(client, "open");
          this.send(client, method, params);
          return next(client, "message");
        },
      );
      const answer = JSON.parse(data);
      if (answer.error) {
        throw parseOgmiosError(answer, method === "submitTransaction");
      }
      if (!answer.result) throw parseHttpError(answer);
      return answer.result;
    } finally {
      client.close();
    }
  }

  private send(client: WebSocket, method: string, params: unknown) {
    client.send(
      JSON.stringify({
        jsonrpc: "2.0",
        type: "jsonwsp/request",
        servicename: "ogmios",
        method,
        params,
      }),
    );
  }
}
