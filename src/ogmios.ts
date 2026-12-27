import {
  Action,
  IEvaluator,
  isNetwork,
  ISubmitter,
  Network,
  SUPPORTED_OGMIOS_LINKS,
  UTxO,
} from "@meshsdk/common";

import {
  getAdditionalUtxos,
  parseEvaluationError,
  parseHttpError,
  parseOgmiosError,
  toRedeemerTag,
} from "./utils";

export class OgmiosProvider implements IEvaluator, ISubmitter {
  private readonly _baseUrl: string;

  constructor(baseUrl: string);
  constructor(network: Network);

  constructor(...args: unknown[]) {
    this._baseUrl = isNetwork(args[0])
      ? SUPPORTED_OGMIOS_LINKS[args[0]]
      : (args[0] as string);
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
    const client = await this.open();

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
    const client = await this.open();
    try {
      const text = await new Promise<string>((resolve) => {
        client.addEventListener(
          "message",
          ({ data }: MessageEvent<string>) => resolve(data),
          { once: true },
        );
        this.send(client, method, params);
      });
      const answer = JSON.parse(text);
      if (answer.error) {
        throw parseOgmiosError(answer, method === "submitTransaction");
      }
      if (!answer.result) throw parseHttpError(answer);
      return answer.result;
    } finally {
      client.close();
    }
  }

  private async open(): Promise<WebSocket> {
    const client = new WebSocket(this._baseUrl);

    await new Promise((resolve) => {
      client.addEventListener("open", () => resolve(true), { once: true });
    });

    return client;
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
