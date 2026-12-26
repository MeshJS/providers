/** What every provider can be told */
export type ProviderOptions = {
  /**
   * How long to wait for an answer, in milliseconds; 30 000 by default, 0 for as long as it
   * takes. After that the request rejects with a `ProviderError` of the kind `unavailable`.
   */
  timeoutMs?: number;
};
