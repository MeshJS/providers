import axios, { AxiosError, AxiosInstance } from "axios";

import { ProviderError } from "@meshsdk/common";

type Kind = ProviderError["kind"];

/** What a status means for one request, where that differs from its usual meaning */
type StatusKinds = Readonly<Record<number, Kind>>;

/** For a submission: a node that refuses a transaction answers 400 */
export const SUBMIT_KINDS: StatusKinds = { 400: "rejected" };

/**
 * The kind of a 404. Yaci Store and Koios say so when they have no such endpoint, and anything
 * but JSON is the page of a proxy or of another server: neither is about the thing asked for.
 */
const notFoundKind = (body: unknown): Kind => {
  if (typeof body === "string" && body) return "invalidRequest";
  const { code, detail } = (body || {}) as { code?: unknown; detail?: unknown };
  return /^PGRST/.test(`${code}`) ||
    /^No (endpoint|static resource) /.test(`${detail}`)
    ? "unsupported"
    : "notFound";
};

/** What went wrong, by the status and the body of an answer */
export const statusKind = (
  status: number,
  body?: unknown,
  kinds: StatusKinds = {},
): Kind => {
  const kind = kinds[status];
  if (kind) return kind;
  if (status === 404) return notFoundKind(body);
  if (status === 401 || status === 403) return "unauthorized";
  // 402: the quota is used up, 418: banned for not stopping at 429
  if (status === 402 || status === 418 || status === 429) return "rateLimited";
  // 425: the mempool is full
  if (status === 408 || status === 425 || status >= 500) return "unavailable";
  return "invalidRequest";
};

/** More of an answer than this does not go into a message; `body` holds all of it */
const MAX_TEXT = 2000;

export const shorten = (text: string): string =>
  text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;

/** The provider's own words: the field it explains itself in, else the answer as it is */
export const textOf = (body: unknown): string | undefined => {
  let text = body;
  if (typeof body === "object" && body !== null) {
    const { message, error, detail, hint, fault } = body as Record<string, any>;
    const words = [
      message,
      error?.message,
      error,
      detail,
      hint,
      fault?.string,
    ].find((field) => typeof field === "string" && field);
    if (words) return words;
    text = Object.keys(body).length > 0 ? JSON.stringify(body) : undefined;
  }
  // An HTML page explains nothing
  if (typeof text !== "string" || !text || /^\s*</.test(text)) return undefined;
  return shorten(text);
};

/**
 * Why a request got no answer. A refused connection to a name with several addresses, such as
 * localhost, has no message of its own: Node lists one error for each address.
 */
export const reasonOf = ({ message, errors, cause, code }: any): string =>
  message ||
  errors?.map(reasonOf).join("; ") ||
  (cause && reasonOf(cause)) ||
  code ||
  "The request got no answer";

/** What axios threw, without its request: the headers of that carry the API key */
const withoutRequest = (error: AxiosError): Error => {
  const { message, stack, code, cause, response } = error;
  return Object.assign(new Error(message), {
    stack,
    ...(code !== undefined && { code }),
    ...(cause !== undefined && { cause }),
    ...(response && {
      response: { status: response.status, headers: { ...response.headers } },
    }),
  });
};

// Not `instanceof` alone: a test environment has an `Error` of its own
const isError = (value: unknown): value is Error =>
  value instanceof Error ||
  Object.prototype.toString.call(value) === "[object Error]";

/**
 * What to throw for a failed request: a `ProviderError` with the provider's own text, its answer
 * as `body`, and as `kind` what the status says. An Error that is not of a request comes back as
 * it is.
 * @param failure What the request was rejected with, or an answer without what was asked for
 * @param kinds What a status means for this request, where that differs from its usual meaning
 */
export const parseHttpError = (
  failure: unknown,
  kinds?: StatusKinds,
): Error => {
  if (!axios.isAxiosError(failure)) {
    if (isError(failure)) return failure;
    return new ProviderError(
      textOf(failure) ??
        "The provider gave an answer without what was asked for",
      { kind: "invalidRequest", body: failure },
    );
  }

  const { response } = failure;
  const cause = withoutRequest(failure);
  if (!response) {
    // With this code axios has sent nothing, as it cannot take the URL
    const sent = failure.code !== "ERR_BAD_REQUEST";
    const kind = sent ? "unavailable" : "invalidRequest";
    return new ProviderError(reasonOf(failure), { kind, cause });
  }
  const { status, data } = response;
  return new ProviderError(textOf(data) ?? failure.message, {
    kind: statusKind(status, data, kinds),
    status,
    // A used-up quota or a ban does not end with another try
    ...((status === 402 || status === 418) && { retryable: false }),
    body: data || undefined,
    cause,
  });
};

/**
 * What to throw when `fetch` has failed, or when its answer cannot be read
 * @param label What the message begins with
 */
export const parseFetchError = (
  label: string,
  error: unknown,
): ProviderError => {
  const { name, cause } = error as { name?: string; cause?: unknown };
  return new ProviderError(`${label}: ${reasonOf(cause ?? error)}`, {
    // The answer is not JSON: it is not from the server that was meant
    kind: name === "SyntaxError" ? "invalidRequest" : "unavailable",
    cause: error,
  });
};

/**
 * Fetches a part of something the provider has already shown, such as the script of an output.
 * That thing is there, so a 404 only means that this part of it is not served now.
 */
export const fetchPart = async (
  client: AxiosInstance,
  url: string,
): Promise<any> => {
  try {
    const { data, status } = await client.get(url);
    if (status === 200 || status === 202) return data;
    throw parseHttpError(data);
  } catch (error) {
    throw parseHttpError(error, { 404: "unavailable" });
  }
};

/**
 * What a failed request for a list ends with. A provider may answer with a 404 for an address,
 * an asset or a policy that the chain has never seen: its list is empty, which is no failure.
 * Only the provider's own JSON says so, as a 404 with no body may be a missing endpoint.
 */
export const emptyIfUnseen = (failure: unknown): [] => {
  const error = parseHttpError(failure);
  if (!ProviderError.is(error)) throw error;
  if (error.kind !== "notFound" || error.body === undefined) throw error;
  return [];
};

/** Fetches one page of a list. Rejects unless the provider has answered with a list. */
export const fetchPage = async (
  client: AxiosInstance,
  url: string,
): Promise<any[]> => {
  try {
    const { data, status } = await client.get(url);
    const rows = data ?? [];
    if ((status === 200 || status === 202) && Array.isArray(rows)) return rows;
    throw parseHttpError(data);
  } catch (error) {
    return emptyIfUnseen(error);
  }
};

/** What to throw when a provider answers a request for one thing with nothing */
export const notFound = (what: string): ProviderError =>
  new ProviderError(`${what} not found`, { kind: "notFound" });

/** What to throw for a method that the provider does not support */
export const unsupported = (message: string): ProviderError =>
  new ProviderError(message, { kind: "unsupported" });
