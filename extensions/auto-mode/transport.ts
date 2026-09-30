import { AsyncLocalStorage } from "node:async_hooks";
import diagnostics from "node:diagnostics_channel";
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
 *
 * It also records which socket carried the request (undici diagnostics
 * channels, attributed to this fetch through AsyncLocalStorage): a reset that
 * arrives faster than one round trip means the request never reached the
 * server, and only the socket's history (fresh vs reused, connection age, how
 * long since its previous request) says whether a pooled connection had died
 * while idle or new connections are being cut.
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

type SocketUse = {
  remote: string;
  fresh: boolean;
  nth: number;
  connAgeMs: number;
  sincePrevMs?: number;
};

type ProbeStore = { socket?: SocketUse };

const probeContext = new AsyncLocalStorage<ProbeStore>();
const storeByRequest = new WeakMap<object, ProbeStore>();
const socketHistory = new WeakMap<object, { connectedAt: number; requests: number; lastSendAt?: number }>();
let channelsSubscribed = false;

/** Subscribe once per process; every handler is guarded so observation never breaks a request. */
function subscribeSocketChannels(): void {
  if (channelsSubscribed) return;
  channelsSubscribed = true;
  const guard = <T>(fn: (message: T) => void) => (message: unknown) => {
    try {
      fn(message as T);
    } catch {
      // Observation only.
    }
  };
  diagnostics.subscribe("undici:request:create", guard<{ request: object }>(({ request }) => {
    const store = probeContext.getStore();
    if (store) storeByRequest.set(request, store);
  }));
  diagnostics.subscribe("undici:client:connected", guard<{ socket: object }>(({ socket }) => {
    socketHistory.set(socket, { connectedAt: Date.now(), requests: 0 });
  }));
  diagnostics.subscribe(
    "undici:client:sendHeaders",
    guard<{ request: object; socket: { remoteAddress?: string } & object }>(({ request, socket }) => {
      const now = Date.now();
      const history = socketHistory.get(socket);
      const store = storeByRequest.get(request);
      if (history) history.requests += 1;
      if (store) {
        store.socket = {
          remote: socket.remoteAddress ?? "?",
          fresh: history?.requests === 1,
          nth: history?.requests ?? 0,
          connAgeMs: history ? now - history.connectedAt : -1,
          ...(history?.lastSendAt === undefined ? {} : { sincePrevMs: now - history.lastSendAt }),
        };
      }
      if (history) history.lastSendAt = now;
    }),
  );
}

function describeSocket(store: ProbeStore): string {
  const s = store.socket;
  if (!s) return "no socket assigned";
  if (s.fresh) return `fresh socket ${s.remote}`;
  const since = s.sincePrevMs === undefined ? "" : `, prev request ${(s.sincePrevMs / 1000).toFixed(1)}s ago`;
  return `reused socket ${s.remote} (request #${s.nth}, conn ${(s.connAgeMs / 1000).toFixed(1)}s old${since})`;
}

export function createTransportProbe(model: Model<any>): TransportProbe {
  if (!FETCH_INJECTABLE_APIS.has(model.api)) return { describe: () => undefined };
  subscribeSocketChannels();
  let startedAt: number | undefined;
  let headersMs: number | undefined;
  let failure: string | undefined;
  let store: ProbeStore = {};
  return {
    fetch: async (input, init) => {
      startedAt = Date.now();
      headersMs = undefined;
      failure = undefined;
      store = {};
      try {
        const response = await probeContext.run(store, () => globalThis.fetch(input, init));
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
      const socket = describeSocket(store);
      if (failure !== undefined) return `${failure}, ${socket}`;
      if (headersMs !== undefined) return `response headers after ${headersMs} ms, ${socket}`;
      // Still pending: the attempt's own timeout won the race before fetch settled.
      if (startedAt !== undefined) {
        return `no response headers after ${Date.now() - startedAt} ms, ${socket}`;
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
