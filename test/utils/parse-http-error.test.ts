import http from "node:http";
import type { AddressInfo } from "node:net";
import axios from "axios";

import { ProviderError } from "@meshsdk/common";

import { parseHttpError, SUBMIT_KINDS } from "../../src/utils/parse-http-error";

/** What axios rejects with, for an answer of the server */
const answered = (status: number, data?: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    code: status < 500 ? "ERR_BAD_REQUEST" : "ERR_BAD_RESPONSE",
    config: { headers: { project_id: "secret-key" } },
    request: { path: "/secret-key" },
    response: {
      status,
      data,
      headers: { "retry-after": "7" },
      config: { headers: { project_id: "secret-key" } },
    },
  });

/** What axios rejects with when there is no answer */
const unanswered = (fields: Record<string, unknown>) =>
  Object.assign(new Error(String(fields.message ?? "")), {
    isAxiosError: true,
    config: { headers: { project_id: "secret-key" } },
    request: {},
    ...fields,
  });

describe("parseHttpError", () => {
  it.each([
    [400, "invalidRequest", false],
    [401, "unauthorized", false],
    [402, "rateLimited", false],
    [403, "unauthorized", false],
    [404, "notFound", false],
    [405, "invalidRequest", false],
    [408, "unavailable", true],
    [418, "rateLimited", false],
    [425, "unavailable", true],
    [429, "rateLimited", true],
    [500, "unavailable", true],
    [502, "unavailable", true],
    [503, "unavailable", true],
  ])("reads HTTP %i as %s", (status, kind, retryable) => {
    const body = { status_code: status, message: "What went wrong" };
    const error = parseHttpError(answered(status, body));

    expect(ProviderError.is(error)).toBe(true);
    expect(error).toMatchObject({
      name: "ProviderError",
      message: "What went wrong",
      kind,
      retryable,
      status,
      body,
    });
  });

  it("reads HTTP 400 for a submission as a refusal", () => {
    expect(
      parseHttpError(answered(400, { message: "BadInputs" }), SUBMIT_KINDS),
    ).toMatchObject({ kind: "rejected", retryable: false, status: 400 });
    expect(
      parseHttpError(answered(500, { message: "down" }), SUBMIT_KINDS),
    ).toMatchObject({ kind: "unavailable", retryable: true, status: 500 });
  });

  it.each([
    ["Yaci Store", { status: 404, detail: "No endpoint GET /api/v1/nothing." }],
    ["Spring", { status: 404, detail: "No static resource api/v1/nothing." }],
    ["Koios", { code: "PGRST202", message: "Could not find the function" }],
  ])("tells a missing endpoint of %s from a missing thing", (_name, body) => {
    expect(parseHttpError(answered(404, body))).toMatchObject({
      kind: "unsupported",
      status: 404,
    });
  });

  it("does not read the 404 page of another server as a missing thing", () => {
    const page = "<!DOCTYPE html><html><body>Not Found</body></html>";
    expect(parseHttpError(answered(404, page))).toMatchObject({
      kind: "invalidRequest",
      message: "Request failed with status code 404",
      body: page,
    });
  });

  it("reads a 404 without a body as a missing thing", () => {
    const error = parseHttpError(answered(404, "")) as ProviderError;
    expect(error).toMatchObject({
      kind: "notFound",
      message: "Request failed with status code 404",
    });
    expect(error.body).toBeUndefined();
  });

  it.each([
    ["message", { error: "Bad Request", message: "Not hex" }, "Not hex"],
    ["error.message", { error: { code: 1, message: "Nested" } }, "Nested"],
    ["error", { error: "Plain error" }, "Plain error"],
    ["detail", { title: "Not Found", detail: "No block" }, "No block"],
    ["hint", { hint: "Invalid pattern" }, "Invalid pattern"],
    ["anything else", { status_code: 400 }, '{"status_code":400}'],
    ["text", "Invalid token", "Invalid token"],
    ["an empty object", {}, "Request failed with status code 400"],
  ])("takes its message from %s", (_name, body, message) => {
    expect(parseHttpError(answered(400, body)).message).toBe(message);
  });

  it("shortens an answer that explains itself in no field, not its body", () => {
    const body = { rows: "x".repeat(5000) };
    const error = parseHttpError(answered(400, body)) as ProviderError;
    expect(error.message.length).toBeLessThan(2100);
    expect(error.body).toBe(body);
  });

  it("keeps what axios threw as the cause, without the API key", () => {
    const { cause } = parseHttpError(
      answered(429, { message: "Slow down" }),
    ) as ProviderError;

    expect(cause).toMatchObject({
      message: "Request failed with status code 429",
      code: "ERR_BAD_REQUEST",
      response: { status: 429, headers: { "retry-after": "7" } },
    });
    expect(Object.keys(cause as object)).not.toContain("config");
    expect(Object.keys(cause as object)).not.toContain("request");
  });

  it.each([
    ["its message", { message: "timeout of 9ms exceeded" }, "timeout of 9ms"],
    [
      "the errors of each address",
      {
        code: "ECONNREFUSED",
        cause: {
          errors: [
            new Error("connect ECONNREFUSED ::1:1"),
            new Error("connect ECONNREFUSED 127.0.0.1:1"),
          ],
        },
      },
      "connect ECONNREFUSED ::1:1; connect ECONNREFUSED 127.0.0.1:1",
    ],
    ["its code", { code: "ECONNRESET" }, "ECONNRESET"],
    ["nothing", {}, "The request got no answer"],
  ])("explains a request without an answer by %s", (_name, fields, text) => {
    const error = parseHttpError(unanswered(fields)) as ProviderError;
    expect(error).toMatchObject({ kind: "unavailable", retryable: true });
    expect(error.status).toBeUndefined();
    expect(error.message).toContain(text);
  });

  it("reads an answer that is not what was asked for", () => {
    expect(parseHttpError({ error: "Not today" })).toMatchObject({
      kind: "invalidRequest",
      message: "Not today",
      body: { error: "Not today" },
    });
    expect(parseHttpError(undefined).message).toBe(
      "The provider gave an answer without what was asked for",
    );
  });

  it("gives an Error that is not of a request back as it is", () => {
    for (const error of [
      new TypeError("x is not a function"),
      new ProviderError("Handle $x not found", { kind: "notFound" }),
    ]) {
      expect(parseHttpError(error)).toBe(error);
    }
  });

  it("reads what axios really throws, and keeps the key out of it", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end('{"status_code":403,"message":"Invalid project token."}');
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    const thrown = await axios
      .get(`http://127.0.0.1:${port}/`, {
        headers: { project_id: "secret-key" },
      })
      .catch((error) => error);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));

    const error = parseHttpError(thrown) as ProviderError;
    expect(error).toMatchObject({
      kind: "unauthorized",
      status: 403,
      message: "Invalid project token.",
    });
    const all = JSON.stringify(error, (_key, value) =>
      value instanceof Error
        ? Object.fromEntries(
            Object.getOwnPropertyNames(value).map((key) => [
              key,
              (value as unknown as Record<string, unknown>)[key],
            ]),
          )
        : value,
    );
    expect(all).toContain("Invalid project token.");
    expect(all).not.toContain("secret-key");
  });
});
