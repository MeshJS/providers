import { KoiosProvider } from "@meshsdk/provider";

// Reads the default headers of the provider's axios instance without making a
// network request.
const authHeader = (provider: KoiosProvider): unknown =>
  (
    provider as unknown as {
      _axiosInstance: { defaults: { headers: Record<string, unknown> } };
    }
  )._axiosInstance.defaults.headers.Authorization;

describe("KoiosProvider constructor", () => {
  it("sends no Authorization header for a custom URL without a token", () => {
    const provider = new KoiosProvider("https://preview.koios.rest/api/v1");
    expect(authHeader(provider)).toBeUndefined();
  });

  it("sends the bearer token for a custom URL with a token", () => {
    const provider = new KoiosProvider(
      "https://preview.koios.rest/api/v1",
      "my-token",
    );
    expect(authHeader(provider)).toBe("Bearer my-token");
  });

  it("ignores an empty token for a custom URL", () => {
    const provider = new KoiosProvider("https://preview.koios.rest/api/v1", "");
    expect(authHeader(provider)).toBeUndefined();
  });

  it("keeps the network-name form unchanged", () => {
    expect(
      authHeader(new KoiosProvider("preview", undefined as unknown as string)),
    ).toBeUndefined();
    expect(authHeader(new KoiosProvider("preview", ""))).toBeUndefined();
    expect(authHeader(new KoiosProvider("preview", "my-token"))).toBe(
      "Bearer my-token",
    );
  });

  it("accepts ProviderOptions without requiring a token placeholder", () => {
    const customUrl = new KoiosProvider("https://preview.koios.rest/api/v1", {
      timeoutMs: 4321,
    }) as any;
    expect(authHeader(customUrl)).toBeUndefined();
    expect(customUrl._axiosInstance.defaults.timeout).toBe(4321);

    const byNetwork = new KoiosProvider("preview", { timeoutMs: 1234 }) as any;
    expect(authHeader(byNetwork)).toBeUndefined();
    expect(byNetwork._axiosInstance.defaults.timeout).toBe(1234);
  });
});
