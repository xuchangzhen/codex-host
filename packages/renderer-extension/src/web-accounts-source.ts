import {
  REMOTE_PEERS_METHODS,
  REMOTE_PEER_ACCOUNTS_FORWARDED_METHODS,
  peerIdFromRemoteHostId,
} from "@codexhost/shared-contracts";

import { createConsoleConnectionDiagnostics } from "./console/connection-diagnostics.js";
import { createRendererModelClient, type RendererModelClient } from "./renderer-model-client.js";
import {
  RendererRequestTransportError,
  type RendererRequestOptions,
} from "./renderer-request-sender.js";
import type {
  AccountsHostSummary,
  AccountsHostsSource,
  RendererCodexAccountClient,
} from "./settings/accounts-page.js";
import type { RendererConnectionDiagnostics } from "./settings/connections-page.js";
import type { WebServerCall } from "./web-usage-statistics-source.js";

const FORWARDED: ReadonlySet<string> = new Set(REMOTE_PEER_ACCOUNTS_FORWARDED_METHODS);

function extractTimeoutMs(options: unknown): number | undefined {
  if (!options || typeof options !== "object" || options instanceof AbortSignal) return undefined;
  const timeoutMs = (options as Partial<RendererRequestOptions>).timeoutMs;
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined;
}

/**
 * Calls one Web server RPC (`api/<method>`) while preserving `error.data.hostCode` as `code` /
 * `jsonRpcCode` on the thrown error so Harness auth (`-32078`, `-32089`) and reset-credit error
 * codes propagate from remote Peers identically to the local Host.
 */
export const webAccountsServerCall: WebServerCall = async (method, args, signal) => {
  let response: Response;
  try {
    response = await fetch(`api/${method}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
        method,
        payload: { args },
      }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new RendererRequestTransportError(error);
  }
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result?:
      | { ok: true; value: unknown }
      | {
          ok: false;
          error: {
            code?: string;
            message: string;
            details?: { hostCode?: unknown; httpStatus?: unknown };
            data?: { hostCode?: unknown; httpStatus?: unknown };
          };
        };
  };
  if (!envelope.result) throw new Error(`Invalid response to ${method}`);
  if (!envelope.result.ok) {
    const err = new Error(envelope.result.error.message) as Error & {
      code?: number | string;
      jsonRpcCode?: number;
    };
    const hostCode =
      envelope.result.error.details?.hostCode ?? envelope.result.error.data?.hostCode;
    if (typeof hostCode === "number") {
      err.code = hostCode;
      err.jsonRpcCode = hostCode;
    } else if (typeof envelope.result.error.code === "string") {
      err.code = envelope.result.error.code;
    }
    throw err;
  }
  return envelope.result.value;
};

function createRemoteAccountsRequestManager(peerId: string, call: WebServerCall) {
  return {
    async sendRequest(method: string, params: unknown, options?: unknown): Promise<unknown> {
      if (!FORWARDED.has(method)) {
        throw Object.assign(new Error(`${method} is not available for remote-peer:${peerId}`), {
          code: -32601,
        });
      }
      const callerSignal = options instanceof AbortSignal ? options : undefined;
      const timeoutMs = extractTimeoutMs(options);
      const timeoutController = timeoutMs !== undefined ? new AbortController() : undefined;
      let timedOut = false;
      const timer =
        timeoutController !== undefined && timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              timeoutController.abort();
            }, timeoutMs)
          : undefined;
      const signal =
        callerSignal && timeoutController
          ? AbortSignal.any([callerSignal, timeoutController.signal])
          : (callerSignal ?? timeoutController?.signal);
      try {
        return await call(
          REMOTE_PEERS_METHODS.accounts,
          {
            peerId,
            method,
            params: params && typeof params === "object" ? (params as Record<string, unknown>) : {},
          },
          signal,
        );
      } catch (error) {
        if (timedOut) {
          throw new Error(`Request ${method} timed out after ${timeoutMs}ms`);
        }
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

function parsePeerState(value: unknown): AccountsHostSummary["state"] {
  if (
    value === "connected" ||
    value === "connecting" ||
    value === "auth-error" ||
    value === "offline" ||
    value === "disabled"
  ) {
    return value;
  }
  return undefined;
}

/**
 * Multi-host Accounts & Quota transport for the Web settings page: local Host via its client
 * channel and each paired remote Peer via `codexhost/remote-peers/accounts`.
 */
export function createWebAccountsSource(options: {
  readonly localClient: RendererCodexAccountClient;
  readonly localDiagnostics: () => RendererConnectionDiagnostics | null;
  readonly call?: WebServerCall;
}): AccountsHostsSource {
  const call = options.call ?? webAccountsServerCall;
  const peerClients = new Map<string, RendererModelClient>();
  const peerDiagnostics = new Map<string, RendererConnectionDiagnostics>();

  const getPeerModelClient = (hostId: string): RendererModelClient | null => {
    const peerId = peerIdFromRemoteHostId(hostId);
    if (peerId === undefined) return null;
    const cached = peerClients.get(hostId);
    if (cached) return cached;
    const manager = createRemoteAccountsRequestManager(peerId, call);
    const client = createRendererModelClient([manager]);
    if (!client) return null;
    peerClients.set(hostId, client);
    return client;
  };

  return {
    async listHosts(signal) {
      const value = await call(REMOTE_PEERS_METHODS.list, {}, signal);
      const localHostName =
        value !== null &&
        typeof value === "object" &&
        "localHostName" in value &&
        typeof (value as { localHostName?: unknown }).localHostName === "string"
          ? (value as { localHostName: string }).localHostName.trim()
          : "";
      const peersRaw =
        value !== null && typeof value === "object" && "peers" in value
          ? (value as { peers?: unknown }).peers
          : undefined;
      const peers: AccountsHostSummary[] = [];
      if (Array.isArray(peersRaw)) {
        for (const entry of peersRaw as unknown[]) {
          if (entry === null || typeof entry !== "object") continue;
          const record = entry as Record<string, unknown>;
          const { hostId, name, color, state, enabled, lastError } = record;
          if (typeof hostId !== "string" || enabled === false) continue;
          if (peerIdFromRemoteHostId(hostId) === undefined) continue;
          const parsedState = parsePeerState(state);
          peers.push({
            hostId,
            label: typeof name === "string" && name.trim().length > 0 ? name.trim() : hostId,
            ...(typeof color === "string" && color.length > 0 ? { color } : {}),
            ...(parsedState !== undefined ? { state: parsedState } : {}),
            ...(typeof lastError === "string" && lastError.length > 0 ? { lastError } : {}),
          });
        }
      }
      return {
        ...(localHostName.length > 0 ? { localHostName } : {}),
        peers,
      };
    },
    getClient(hostId) {
      if (hostId === "local") return options.localClient;
      return getPeerModelClient(hostId);
    },
    getDiagnostics(hostId) {
      if (hostId === "local") return options.localDiagnostics();
      const cached = peerDiagnostics.get(hostId);
      if (cached) return cached;
      const client = getPeerModelClient(hostId);
      if (!client) return null;
      const diag = createConsoleConnectionDiagnostics(client);
      peerDiagnostics.set(hostId, diag);
      return diag;
    },
  };
}
