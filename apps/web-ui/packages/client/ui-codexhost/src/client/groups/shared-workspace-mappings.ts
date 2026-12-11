/**
 * Pure cross-OS path mapping and persistence for Cross-Host Shared Workspace Mode.
 * Allows users to configure reusable shared folder root mappings across hosts
 * (e.g. macOS `/Volumes/Share` <-> Linux `/srv/share` <-> Windows `Z:\` over LAN SMB,
 * Tailscale, or Syncthing/cloud-synced directories compatible with official/self-hosted relays)
 * and automatically resolves matching subfolders on every host without mixing separators.
 */

export const LOCAL_WORKSPACE_HOST_KEY = "local" as const;

export type SharedWorkspaceTransportHint = "smb-lan" | "tailscale" | "sync-relay" | "other";

export interface SharedWorkspaceMapping {
  readonly id: string;
  readonly name: string;
  readonly transportHint?: SharedWorkspaceTransportHint | undefined;
  /** Map of hostKey (`"local"` or `"remote-peer:<peerId>"`) -> absolute root folder path on that host. */
  readonly rootsByHost: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}

const STORAGE_KEY = "codexhost.groupSharedWorkspaceMappings.v1";
const CHANGED_EVENT = "codexhost:shared-workspace-mappings-changed";

export function isWindowsStylePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    /^[A-Za-z]:(?:[\\/]|$)/u.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    (trimmed.includes("\\") && !trimmed.startsWith("/"))
  );
}

/** Normalize a host folder path while preserving its native OS root & separator style. */
export function normalizeHostPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (isWindowsStylePath(trimmed)) {
    const slashes = trimmed.replace(/\//gu, "\\");
    // UNC root: \\server\share
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/u.exec(slashes);
    if (uncMatch) {
      const root = uncMatch[1] ?? "";
      const rest = (uncMatch[2] ?? "").replace(/\\+/gu, "\\").replace(/^\\+|\\+$/gu, "");
      return rest ? `${root}\\${rest}` : root;
    }
    // Drive root: C:\ or C:\foo\bar
    const driveMatch = /^([A-Za-z]:)(?:\\(.*))?$/u.exec(slashes);
    if (driveMatch) {
      const drive = (driveMatch[1] ?? "").toUpperCase();
      const rest = (driveMatch[2] ?? "").replace(/\\+/gu, "\\").replace(/^\\+|\\+$/gu, "");
      return rest ? `${drive}\\${rest}` : `${drive}\\`;
    }
    return slashes.replace(/\\+/gu, "\\").replace(/\\+$/u, "");
  }
  const collapsed = trimmed.replace(/\/+/gu, "/");
  if (collapsed === "/") return "/";
  return collapsed.replace(/\/+$/u, "");
}

function splitNormalizedPath(normalized: string): {
  readonly style: "win" | "posix";
  readonly root: string;
  readonly segments: readonly string[];
} | null {
  if (!normalized) return null;
  if (isWindowsStylePath(normalized)) {
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(?:\\(.*))?$/u.exec(normalized);
    if (uncMatch) {
      const root = uncMatch[1] ?? "";
      const rest = (uncMatch[2] ?? "").trim();
      return {
        style: "win",
        root,
        segments: rest ? rest.split("\\").filter(Boolean) : [],
      };
    }
    const driveMatch = /^([A-Za-z]:)\\?(.*)$/u.exec(normalized);
    if (driveMatch) {
      const root = `${(driveMatch[1] ?? "").toUpperCase()}\\`;
      const rest = (driveMatch[2] ?? "").trim();
      return {
        style: "win",
        root,
        segments: rest ? rest.split("\\").filter(Boolean) : [],
      };
    }
    return null;
  }
  if (!normalized.startsWith("/")) return null;
  const rest = normalized.slice(1);
  return {
    style: "posix",
    root: "/",
    segments: rest ? rest.split("/").filter(Boolean) : [],
  };
}

/**
 * Compute relative subpath segments of `fullPath` inside `rootPath`.
 * Returns `[]` when equal, relative segments when inside `rootPath`, or `null` otherwise.
 */
export function extractRelativeSubpath(
  rootPath: string,
  fullPath: string,
): readonly string[] | null {
  const normRoot = normalizeHostPath(rootPath);
  const normFull = normalizeHostPath(fullPath);
  const parsedRoot = splitNormalizedPath(normRoot);
  const parsedFull = splitNormalizedPath(normFull);
  if (!parsedRoot || !parsedFull || parsedRoot.style !== parsedFull.style) {
    return null;
  }
  const ci = parsedRoot.style === "win";
  const eq = (a: string, b: string) => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!eq(parsedRoot.root, parsedFull.root)) return null;
  if (parsedFull.segments.length < parsedRoot.segments.length) return null;
  for (let i = 0; i < parsedRoot.segments.length; i++) {
    if (!eq(parsedRoot.segments[i]!, parsedFull.segments[i]!)) return null;
  }
  const relative = parsedFull.segments.slice(parsedRoot.segments.length);
  if (relative.some((seg) => seg === "." || seg === "..")) return null;
  return relative;
}

/** Join relative subpath segments onto `targetRootPath` using the target OS separator style. */
export function joinHostPath(targetRootPath: string, segments: readonly string[]): string {
  const normRoot = normalizeHostPath(targetRootPath);
  if (!normRoot) return "";
  if (segments.length === 0) return normRoot;
  const cleanSegments = segments.map((s) => s.trim()).filter(Boolean);
  if (cleanSegments.length === 0) return normRoot;
  if (isWindowsStylePath(normRoot)) {
    const suffix = cleanSegments.join("\\");
    return normRoot.endsWith("\\") ? `${normRoot}${suffix}` : `${normRoot}\\${suffix}`;
  }
  const suffix = cleanSegments.join("/");
  return normRoot === "/" ? `/${suffix}` : `${normRoot}/${suffix}`;
}

/** Resolve `sourceFullPath` on `sourceHostKey` to its matching path on `targetHostKey` via `mapping`. */
export function resolveMappedPath(
  mapping: SharedWorkspaceMapping,
  sourceHostKey: string,
  sourceFullPath: string,
  targetHostKey: string,
): string | undefined {
  const sourceRoot = mapping.rootsByHost[sourceHostKey];
  const targetRoot = mapping.rootsByHost[targetHostKey];
  if (!sourceRoot || !targetRoot) return undefined;
  const relative = extractRelativeSubpath(sourceRoot, sourceFullPath);
  if (relative === null) return undefined;
  return joinHostPath(targetRoot, relative);
}

/** Find the most specific (longest matching root) saved mapping covering `(sourceHostKey, sourceFullPath)`. */
export function findMatchingSharedMapping(
  mappings: readonly SharedWorkspaceMapping[],
  sourceHostKey: string,
  sourceFullPath: string,
):
  | { readonly mapping: SharedWorkspaceMapping; readonly relativeSegments: readonly string[] }
  | undefined {
  let best:
    | {
        readonly mapping: SharedWorkspaceMapping;
        readonly relativeSegments: readonly string[];
        readonly rootLength: number;
      }
    | undefined;
  for (const mapping of mappings) {
    const sourceRoot = mapping.rootsByHost[sourceHostKey];
    if (!sourceRoot) continue;
    const relative = extractRelativeSubpath(sourceRoot, sourceFullPath);
    if (relative === null) continue;
    const rootLength = normalizeHostPath(sourceRoot).length;
    if (best === undefined || rootLength > best.rootLength) {
      best = { mapping, relativeSegments: relative, rootLength };
    }
  }
  if (!best) return undefined;
  return { mapping: best.mapping, relativeSegments: best.relativeSegments };
}

/**
 * Given per-host project paths (e.g. Mac `/Volumes/Share/demo`, Linux `/srv/share/demo`,
 * Windows `Z:\demo`), infer reusable parent shared roots when every mapped host ends with
 * the same project folder name. Otherwise keep the provided paths as roots directly.
 */
export function inferReusableSharedRoots(
  pathsByHost: Readonly<Record<string, string>>,
): Record<string, string> {
  const entries = Object.entries(pathsByHost)
    .map(([hostKey, path]) => [hostKey, normalizeHostPath(path)] as const)
    .filter(([, path]) => path.length > 0);
  if (entries.length < 2) {
    return Object.fromEntries(entries);
  }
  const parsed = entries.map(([hostKey, path]) => ({
    hostKey,
    path,
    parts: splitNormalizedPath(path),
  }));
  if (parsed.every((item) => item.parts !== null && item.parts.segments.length >= 1)) {
    const firstLeaf = parsed[0]!.parts!.segments[parsed[0]!.parts!.segments.length - 1]!;
    const allMatchLeaf = parsed.every((item) => {
      const leaf = item.parts!.segments[item.parts!.segments.length - 1]!;
      return leaf.toLowerCase() === firstLeaf.toLowerCase();
    });
    if (allMatchLeaf) {
      const parentRoots: Record<string, string> = {};
      for (const item of parsed) {
        const parentSegments = item.parts!.segments.slice(0, -1);
        parentRoots[item.hostKey] = joinHostPath(item.parts!.root, parentSegments);
      }
      return parentRoots;
    }
  }
  return Object.fromEntries(entries);
}

export function loadSharedWorkspaceMappings(): SharedWorkspaceMapping[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: SharedWorkspaceMapping[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || !rec.id.trim()) continue;
      if (typeof rec.name !== "string" || !rec.name.trim()) continue;
      if (
        typeof rec.rootsByHost !== "object" ||
        rec.rootsByHost === null ||
        Array.isArray(rec.rootsByHost)
      ) {
        continue;
      }
      const roots: Record<string, string> = {};
      for (const [k, v] of Object.entries(rec.rootsByHost as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) {
          roots[k] = normalizeHostPath(v);
        }
      }
      if (Object.keys(roots).length === 0) continue;
      const hint = rec.transportHint;
      result.push({
        id: rec.id.trim(),
        name: rec.name.trim(),
        ...(hint === "smb-lan" || hint === "tailscale" || hint === "sync-relay" || hint === "other"
          ? { transportHint: hint }
          : {}),
        rootsByHost: roots,
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
      });
    }
    return result;
  } catch {
    return [];
  }
}

export function saveSharedWorkspaceMappings(mappings: readonly SharedWorkspaceMapping[]): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(mappings));
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function subscribeSharedWorkspaceMappings(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (ev: StorageEvent) => {
    if (ev.key === null || ev.key === STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(CHANGED_EVENT, listener);
  };
}
