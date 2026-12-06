import axios from "axios";

export const parseHttpError = (error: unknown): string => {
  if (axios.isAxiosError(error)) {
    if (error.response) {
      return JSON.stringify({
        data: error.response.data,
        headers: error.response.headers,
        status: error.response.status,
      });
    } else if (
      typeof XMLHttpRequest !== "undefined" &&
      error.request &&
      !(error.request instanceof XMLHttpRequest)
    ) {
      return JSON.stringify(error.request);
    } else {
      return JSON.stringify({ code: error.code, message: error.message });
    }
  } else {
    return JSON.stringify(error);
  }
};

/**
 * Re-throw a request that never received an HTTP response. Callers that map an
 * HTTP error to an empty result still use this, so a refused connection, DNS
 * failure, or timeout is not reported as "no data".
 */
export const throwIfNoHttpResponse = (error: unknown): void => {
  if (axios.isAxiosError(error) && error.response === undefined) {
    throw parseHttpError(error);
  }
};
