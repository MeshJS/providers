import axios from "axios";

import { ProviderOptions } from "./types";
import { parseHttpError, timeoutOf } from "./utils";

const DEFAULT_BEGIN_API_KEY = "31cab9edcc1c530e29924a56167d4ed17d50b7fds";
const DEFAULT_RESOLVE_URL = "https://resolveidaddress-ylo5dtxzdq-uc.a.run.app";
const DEFAULT_REVERSE_URL =
  "https://resolveIdReserveAddress-ylo5dtxzdq-uc.a.run.app";

const shouldSendApiKey = (
  targetUrl: string,
  defaultUrl: string,
  hasCustomKey: boolean,
): boolean => {
  if (targetUrl === defaultUrl) return true;
  if (!hasCustomKey) return false;
  const parsed = new URL(targetUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new Error("BeginProvider sends the API key only over https");
  }
  return true;
};

/**
 * The BeginProvider class provides methods to query Begin ID.
 *
 * To use this provider, simply create a new instance of the BeginProvider class and call the desired method.
 *
 * ```typescript
 * import { BeginProvider } from "@meshsdk/core";
 *
 * const beginProvider = new BeginProvider();
 * ```
 */
export class BeginProvider {
  private readonly apikey: string;
  private readonly hasCustomKey: boolean;
  private readonly chainNumber = 1815;
  private readonly domainUrl = ".bgin.id";
  private readonly timeoutMs: number;

  /**
   * Creates a new instance of the BeginProvider.
   * @param apikey The API key for querying Begin ID.
   * @param options Optional timeout
   */
  constructor(apikey?: string, options?: ProviderOptions) {
    this.hasCustomKey = Boolean(apikey);
    this.apikey = apikey || DEFAULT_BEGIN_API_KEY;
    this.timeoutMs = timeoutOf(options);
  }

  /**
   * Given a Begin ID, resolves the address and other information.
   * @param name name of Begin ID, e.g. `mesh`
   * @param url optional URL to override the default: https://resolveidaddress-ylo5dtxzdq-uc.a.run.app
   * @returns
   * - name: string
   * - domain: string
   * - image: string
   * - address: string
   */
  async resolveAddress(
    name: string,
    url?: string,
  ): Promise<{
    name: string;
    domain: string;
    image: string;
    address: string;
  }> {
    try {
      const baseURL = url ?? DEFAULT_RESOLVE_URL;
      const sendAuth = shouldSendApiKey(
        baseURL,
        DEFAULT_RESOLVE_URL,
        this.hasCustomKey,
      );
      const axiosInstance = axios.create({
        baseURL,
        headers: {
          "Content-Type": "application/json",
          ...(sendAuth && { Authorization: this.apikey }),
        },
        timeout: this.timeoutMs,
      });

      const { data, status } = await axiosInstance.post(``, {
        name: name
          .replace("@", "")
          .replace(/(\.bgin\.id|\.beginid\.io|\.bgn\.is)$/, ""),
        chain: this.chainNumber,
      });

      if (status === 200 && data?.result) {
        const result = data.result;
        return {
          name: result.name,
          domain: `${"".concat(result.name, this.domainUrl)}`,
          image: result.image,
          address: result.addresses[this.chainNumber],
        };
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }

  /**
   * Given an address, resolves the Begin ID and other information.
   * @param address address to resolve
   * @param url optional URL to override the default: https://resolveIdReserveAddress-ylo5dtxzdq-uc.a.run.app
   * @returns
   * - name: string
   * - domain: string
   * - image: string
   * - address: string
   */
  async resolveAdressReverse(
    address: string,
    url?: string,
  ): Promise<{
    name: string;
    domain: string;
    image: string;
    address: string;
  }> {
    try {
      const baseURL = url ?? DEFAULT_REVERSE_URL;
      const sendAuth = shouldSendApiKey(
        baseURL,
        DEFAULT_REVERSE_URL,
        this.hasCustomKey,
      );
      const axiosInstance = axios.create({
        baseURL,
        headers: {
          "Content-Type": "application/json",
          ...(sendAuth && { Authorization: this.apikey }),
        },
        timeout: this.timeoutMs,
      });

      const { data, status } = await axiosInstance.post(``, {
        address: address,
        chain: this.chainNumber,
      });

      if (status === 200 && data?.result) {
        const result = data.result;
        return {
          name: result.name,
          domain: `${"".concat(result.name, this.domainUrl)}`,
          image: result.image,
          address: result.addresses[this.chainNumber],
        };
      }

      throw parseHttpError(data);
    } catch (error) {
      throw parseHttpError(error);
    }
  }
}
