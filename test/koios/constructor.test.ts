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

  it("ignores an empty token for a network", () => {
    expect(authHeader(new KoiosProvider("preview", ""))).toBeUndefined();
  });

  it("keeps the network-name form unchanged", () => {
    expect(
      authHeader(new KoiosProvider("preview", undefined as unknown as string)),
    ).toBeUndefined();
    expect(authHeader(new KoiosProvider("preview", "my-token"))).toBe(
      "Bearer my-token",
    );
  });
});
