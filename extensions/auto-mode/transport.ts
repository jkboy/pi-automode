import type { Model } from "@earendil-works/pi-ai";

/**
 * Per-attempt transport probe for classifier requests.
 *
 * Provider SDKs collapse every fetch rejection into a bare "Connection error."
 * or "Request timed out." and drop the undici cause chain. That chain is what
 * tells a dead local proxy (`ECONNREFUSED 127.0.0.1:7897`) from a blackholed
 * route (`UND_ERR_CONNECT_TIMEOUT` also surfaces as "Request timed out.") or a
 * stalled upstream (headers arrived, body never finished). The probe wraps the
 * request's fetch to record the chain and the time to response headers, so a
 * fail-closed reason names the failing hop instead of a generic SDK message.
 */

// Adapters that forward StreamOptions.fetch to their HTTP client. The Google
// adapters reject a custom fetch outright, so any API not listed here keeps the
// provider's own fetch and simply gets no transport detail.
const FETCH_INJECTABLE_APIS = new Set([
  "anthropic-messages",
  "azure-openai-responses",
  "mistral-conversations",
  "openai-codex-responses",
  "openai-completions",
  "openai-responses",
  "pi-messages",
]);

const MAX_CAUSE_DEPTH = 4;
const MAX_DETAIL_CHARS = 300;

export type TransportProbe = {
  /** Fetch to inject into the completion call; undefined when the API cannot take one. */
  fetch?: typeof globalThis.fetch;
  /** One line on how far the last request got; undefined when nothing was observed. */
  describe(): string | undefined;
};

export function createTransportProbe(model: Model<any>): TransportProbe {
  if (!FETCH_INJECTABLE_APIS.has(model.api)) return { describe: () => undefined };
  let startedAt: number | undefined;
  let headersMs: number | undefined;
  let failure: string | undefined;
  return {
    fetch: async (input, init) => {
      startedAt = Date.now();
      headersMs = undefined;
      failure = undefined;
      try {
        const response = await globalThis.fetch(input, init);
        headersMs = Date.now() - startedAt;
        return response;
      } catch (error) {
        const elapsed = Date.now() - startedAt;
        failure = isAbortError(error)
          ? `aborted before response headers after ${elapsed} ms`
          : `${describeErrorChain(error)} after ${elapsed} ms`;
        throw error;
      }
    },
    describe: () => {
      if (failure !== undefined) return failure;
      if (headersMs !== undefined) return `response headers after ${headersMs} ms`;
      // Still pending: the attempt's own timeout won the race before fetch settled.
      if (startedAt !== undefined) {
        return `no response headers after ${Date.now() - startedAt} ms`;
      }
      return undefined;
    },
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError");
}

/** `fetch failed ← ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:7897`, capped. */
export function describeErrorChain(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && parts.length < MAX_CAUSE_DEPTH && !seen.has(current)) {
    seen.add(current);
    parts.push(describeOne(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  const text = parts.join(" ← ");
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS)}…` : text;
}

function describeOne(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const rawCode = (error as { code?: unknown }).code;
  const code = typeof rawCode === "string" ? rawCode : undefined;
  const message = error.message.trim();
  const head = !message
    ? code ?? error.name
    : code !== undefined && !message.includes(code)
    ? `${code}: ${message}`
    : message;
  // Happy Eyeballs failures arrive as an AggregateError with one entry per address.
  const inner = (error as { errors?: unknown }).errors;
  if (!Array.isArray(inner) || inner.length === 0) return head;
  return `${head} {${inner.slice(0, 2).map(describeOne).join(" | ")}}`;
}
