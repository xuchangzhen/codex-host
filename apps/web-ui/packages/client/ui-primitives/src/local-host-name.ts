import { useSyncExternalStore } from "react";

export const OPEN_HOST_RENAME_EVENT = "codexhost:open-host-rename";

export interface HostRenameRequestDetail {
  /** `"local"` or `"remote-peer:<peerId>"`. */
  readonly hostKey: string;
  readonly currentName?: string | undefined;
}

export function dispatchOpenHostRename(detail: HostRenameRequestDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<HostRenameRequestDetail>(OPEN_HOST_RENAME_EVENT, { detail }),
  );
}

interface LocalHostIdentityState {
  readonly localHostName: string | null;
  readonly localHostname: string | null;
}

let state: LocalHostIdentityState = {
  localHostName: null,
  localHostname: null,
};

const listeners = new Set<() => void>();

function normalizeOptionalName(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getLocalHostName(): string | null {
  return state.localHostName;
}

export function getLocalHostname(): string | null {
  return state.localHostname;
}

export function setLocalHostIdentity(next: {
  readonly localHostName?: string | null | undefined;
  readonly localHostname?: string | null | undefined;
}): void {
  const nextName =
    next.localHostName === undefined
      ? state.localHostName
      : normalizeOptionalName(next.localHostName);
  const nextHostname =
    next.localHostname === undefined
      ? state.localHostname
      : normalizeOptionalName(next.localHostname);
  if (nextName === state.localHostName && nextHostname === state.localHostname) return;
  state = { localHostName: nextName, localHostname: nextHostname };
  for (const listener of [...listeners]) listener();
}

export function subscribeLocalHostName(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocalHostName(): string | null {
  return useSyncExternalStore(subscribeLocalHostName, getLocalHostName, getLocalHostName);
}

export function useLocalHostname(): string | null {
  return useSyncExternalStore(subscribeLocalHostName, getLocalHostname, getLocalHostname);
}

export function useLocalHostDisplayLabel(fallback: string): string {
  const custom = useLocalHostName();
  return custom ?? fallback;
}
