// The network transport Better Auth's CIMD plugin uses to fetch a Client ID
// Metadata Document (for example https://chatgpt.com/oauth/client.json).
//
// Better Auth ships a transport for Node only, so on Workers we supply our own.
// The client_id URL comes from whoever is connecting, so this fetch is aimed by
// an outsider. That makes it a server-side request forgery (SSRF) risk, and the
// rules below are the guard:
//
// - HTTPS only, GET or HEAD only.
// - Never follow a redirect. A document at a trusted URL must not be able to
//   bounce us to some other address. 301, 302, 303, 307 and 308 are refused.
// - 304 Not Modified is NOT a redirect: the plugin revalidates a cached document
//   with If-None-Match, and 304 means "your copy is still good". It passes through.
// - A time limit, so a slow server can't hold the sign-in open.
//
// What we can't do on Workers: resolve the hostname ourselves and pin the IP,
// as the Node transport does. Workers' fetch resolves DNS inside Cloudflare's
// network, and a Worker can't reach private (RFC 1918) addresses or the cloud
// metadata address, so that part of the risk is handled by the platform. The
// plugin itself also rejects IP-literal, loopback and private hosts in the
// client_id before it calls us (validateClientIdUrl).

/** The redirect statuses we refuse. 304 is deliberately not in this list. */
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const TIMEOUT_MS = 5_000;

/** Thrown for a request this transport will not make or a response it won't pass on. */
export class CimdFetchRefusedError extends TypeError {}

export type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Builds the transport. `fetchImpl` is the global fetch in production; tests
 * pass a stub so they can return each status without a network.
 */
export function createWorkersCimdFetcher(fetchImpl: FetchFn = (input, init) => fetch(input, init)) {
  return async function fetchClientMetadataResource(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol !== "https:") throw new CimdFetchRefusedError("Client metadata must be fetched over HTTPS.");
    if (request.method !== "GET" && request.method !== "HEAD") {
      throw new CimdFetchRefusedError("Client metadata may only be fetched with GET or HEAD.");
    }
    if (url.username || url.password) throw new CimdFetchRefusedError("Client metadata URLs must not carry credentials.");

    // Combine the plugin's own abort signal (if any) with our time limit.
    const signals = [AbortSignal.timeout(TIMEOUT_MS)];
    if (init?.signal) signals.push(init.signal);

    const response = await fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      // "manual" hands the 3xx back to us instead of following it.
      redirect: "manual",
      signal: AbortSignal.any(signals),
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      // Drain the body so the connection can be reused, then refuse.
      await response.body?.cancel();
      throw new CimdFetchRefusedError(
        `Client metadata at ${url.origin}${url.pathname} answered with a redirect (${response.status}); redirects are not followed.`,
      );
    }
    return response;
  };
}

/** The transport used by the deployed Worker. */
export const workersCimdFetcher = createWorkersCimdFetcher();
