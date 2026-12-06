import axios from "axios";

import { parseHttpError } from "../../src/utils/parse-http-error";

const axiosError = (fields: Record<string, unknown>) =>
  Object.assign(new Error(String(fields.message ?? "request failed")), {
    isAxiosError: true,
    ...fields,
  });

describe("parseHttpError", () => {
  const original = globalThis.XMLHttpRequest;

  afterEach(() => {
    if (original === undefined) {
      delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    } else {
      globalThis.XMLHttpRequest = original;
    }
  });

  it("keeps an HTTP response body when the server answered", () => {
    const parsed = parseHttpError(
      axiosError({
        message: "Request failed with status code 500",
        response: {
          data: { error: "boom" },
          headers: { "content-type": "application/json" },
          status: 500,
        },
        request: {},
      }),
    );

    expect(JSON.parse(parsed)).toEqual({
      data: { error: "boom" },
      headers: { "content-type": "application/json" },
      status: 500,
    });
  });

  it("reports the axios code when Node has no XMLHttpRequest", () => {
    delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

    const parsed = parseHttpError(
      axiosError({
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1",
        request: { host: "127.0.0.1" },
      }),
    );

    expect(parsed).toBe(
      JSON.stringify({
        code: "ECONNREFUSED",
        message: "connect ECONNREFUSED 127.0.0.1",
      }),
    );
  });

  it("stringifies a non-XHR request when XMLHttpRequest exists", () => {
    class XMLHttpRequest {}
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest =
      XMLHttpRequest;
    const request = { path: "/api/v0/txs" };

    expect(
      parseHttpError(
        axiosError({
          code: "ECONNABORTED",
          message: "timeout",
          request,
        }),
      ),
    ).toBe(JSON.stringify(request));
  });

  it("reports code and message for an XHR request", () => {
    class XMLHttpRequest {}
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest =
      XMLHttpRequest;

    expect(
      parseHttpError(
        axiosError({
          code: "ERR_NETWORK",
          message: "Network Error",
          request: new XMLHttpRequest(),
        }),
      ),
    ).toBe(JSON.stringify({ code: "ERR_NETWORK", message: "Network Error" }));
  });
});
