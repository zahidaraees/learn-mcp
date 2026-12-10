// The Workers transport for Client ID Metadata Documents: it must never follow
// a redirect, but must let 304 Not Modified through so Better Auth can
// revalidate a cached document with If-None-Match.
import { describe, expect, it } from "vitest";
import { CimdFetchRefusedError, createWorkersCimdFetcher, type FetchFn } from "../src/auth/cimd-fetcher";

const DOC_URL = "https://chatgpt.example/oauth/client.json";

/** A stub network that answers every request with `status`, and records what it was asked. */
function stubNetwork(status: number, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl: FetchFn = async (input, init) => {
    calls.push({ url: String(input), init });
    const body = status === 304 || status === 204 ? null : JSON.stringify({ client_id: DOC_URL });
    return new Response(body, { status, headers });
  };
  return { fetchImpl, calls };
}

describe("CIMD fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      const { fetchImpl, calls } = stubNetwork(status, { location: "https://169.254.169.254/latest/meta-data" });
      const fetcher = createWorkersCimdFetcher(fetchImpl);
      await expect(fetcher(DOC_URL)).rejects.toBeInstanceOf(CimdFetchRefusedError);
      expect(calls).toHaveLength(1); // the Location was never requested
      expect(calls[0]?.init?.redirect).toBe("manual");
    });
  }

  it("passes 304 Not Modified through for a conditional revalidation", async () => {
    const { fetchImpl, calls } = stubNetwork(304, { etag: '"v1"' });
    const fetcher = createWorkersCimdFetcher(fetchImpl);
    const response = await fetcher(DOC_URL, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
    expect(new Headers(calls[0]?.init?.headers).get("if-none-match")).toBe('"v1"');
  });

  it("passes a normal 200 document through", async () => {
    const { fetchImpl } = stubNetwork(200, { "content-type": "application/json" });
    const response = await createWorkersCimdFetcher(fetchImpl)(DOC_URL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: DOC_URL });
  });

  it("refuses plain HTTP, non-GET methods and URLs with credentials before any request", async () => {
    const { fetchImpl, calls } = stubNetwork(200);
    const fetcher = createWorkersCimdFetcher(fetchImpl);
    await expect(fetcher("http://chatgpt.example/oauth/client.json")).rejects.toBeInstanceOf(CimdFetchRefusedError);
    await expect(fetcher(DOC_URL, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(CimdFetchRefusedError);
    await expect(fetcher("https://user:pass@chatgpt.example/client.json")).rejects.toBeInstanceOf(CimdFetchRefusedError);
    expect(calls).toHaveLength(0);
  });
});
