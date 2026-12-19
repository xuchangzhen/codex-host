/**
 * Cross-Host Shared Workspace Mode panel for GroupEditorModal.
 * Lets users pick a primary host & project folder (or browse/create a new folder on any host),
 * automatically resolves matching paths across hosts from saved shared-root mappings,
 * verifies live folder reachability on each online host, and saves reusable root mappings.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  Button,
  SelectField,
  useLocalHostDisplayLabel,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { remotePeersApi } from "../api.ts";
import {
  findMatchingSharedMapping,
  inferReusableSharedRoots,
  joinHostPath,
  LOCAL_WORKSPACE_HOST_KEY,
  normalizeHostPath,
  type SharedWorkspaceMapping,
} from "./shared-workspace-mappings.ts";
import type { RemotePeerOption } from "./use-remote-peers.ts";
import css from "./SharedWorkspacePanel.module.css";

export type GroupWorkspaceMode = "per-host" | "shared";

export interface SharedWorkspacePanelProps {
  readonly primaryHostKey: string;
  readonly onChangePrimaryHost: (hostKey: string) => void;
  readonly pathsByHost: Readonly<Record<string, string>>;
  readonly onChangeHostPath: (hostKey: string, nextPath: string) => void;
  readonly onApplyMappedPaths: (nextPaths: Readonly<Record<string, string>>) => void;
  readonly localWorkspaces: readonly WorkspaceView[];
  readonly remotePeers: readonly RemotePeerOption[];
  readonly remoteWorkspacesForHost: (hostId: string) => readonly WorkspaceView[];
  readonly savedMappings: readonly SharedWorkspaceMapping[];
  readonly onSaveMapping: (name: string, rootsByHost: Record<string, string>) => void;
  readonly onDeleteMapping: (id: string) => void;
  readonly onOpenBrowse: (hostKey: string, currentPath: string) => void;
  readonly listLocalDirectory?:
    ((path?: string, signal?: AbortSignal) => Promise<DirectoryListing>) | undefined;
  readonly disabled: boolean;
  readonly t: TranslateNS<"codexhostGroups">;
}

type PathCheckStatus = "idle" | "checking" | "ready" | "missing" | "offline";

export function SharedWorkspacePanel({
  primaryHostKey,
  onChangePrimaryHost,
  pathsByHost,
  onChangeHostPath,
  onApplyMappedPaths,
  localWorkspaces,
  remotePeers,
  remoteWorkspacesForHost,
  savedMappings,
  onSaveMapping,
  onDeleteMapping,
  onOpenBrowse,
  listLocalDirectory,
  disabled,
  t,
}: SharedWorkspacePanelProps): ReactNode {
  const [selectedMappingId, setSelectedMappingId] = useState<string>("");
  const [savingOpen, setSavingOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  const [checkStatusByKey, setCheckStatusByKey] = useState<Record<string, PathCheckStatus>>({});

  const localHostLabel = useLocalHostDisplayLabel(t("host.local"));
  const allHosts = useMemo(
    () => [
      {
        hostKey: LOCAL_WORKSPACE_HOST_KEY,
        peerId: undefined as string | undefined,
        displayName: localHostLabel,
        color: undefined as string | undefined,
        online: true,
      },
      ...remotePeers.map((peer) => ({
        hostKey: peer.hostId,
        peerId: peer.peerId,
        displayName: peer.displayName,
        color: peer.color,
        online: peer.online,
      })),
    ],
    [localHostLabel, remotePeers],
  );

  const primaryPath = (pathsByHost[primaryHostKey] ?? "").trim();
  const primaryWorkspaces = useMemo(
    () =>
      primaryHostKey === LOCAL_WORKSPACE_HOST_KEY
        ? localWorkspaces
        : remoteWorkspacesForHost(primaryHostKey),
    [primaryHostKey, localWorkspaces, remoteWorkspacesForHost],
  );

  const matchedMapping = useMemo(
    () =>
      primaryPath
        ? findMatchingSharedMapping(savedMappings, primaryHostKey, primaryPath)
        : undefined,
    [savedMappings, primaryHostKey, primaryPath],
  );

  const primaryOptions = useMemo(() => {
    const opts = primaryWorkspaces.map((ws) => {
      const p = ws.path ?? "";
      const label = ws.title || workspaceTitleOf(p) || p;
      return {
        value: p,
        label,
        ...(p && p !== label ? { description: p } : {}),
      };
    });
    if (primaryPath && !opts.some((o) => o.value === primaryPath)) {
      const label = workspaceTitleOf(primaryPath) || primaryPath;
      opts.unshift({
        value: primaryPath,
        label,
        description: primaryPath,
      });
    }
    return [
      {
        value: "",
        label: t("sharedWorkspace.primaryPlaceholder"),
      },
      ...opts,
    ];
  }, [primaryWorkspaces, primaryPath, t]);

  // Verify entered paths on each online host (debounced, non-blocking) so users see immediately
  // whether a mounted SMB / Tailscale / synced folder exists on every host.
  const verifySignature = useMemo(
    () =>
      allHosts
        .map((h) => `${h.hostKey}|${h.online ? "1" : "0"}|${(pathsByHost[h.hostKey] ?? "").trim()}`)
        .join("\n"),
    [allHosts, pathsByHost],
  );

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      for (const host of allHosts) {
        const rawPath = (pathsByHost[host.hostKey] ?? "").trim();
        const checkKey = `${host.hostKey}\0${rawPath}`;
        if (!rawPath) continue;
        if (!host.online) {
          setCheckStatusByKey((prev) =>
            prev[checkKey] === "offline" ? prev : { ...prev, [checkKey]: "offline" },
          );
          continue;
        }
        if (host.hostKey === LOCAL_WORKSPACE_HOST_KEY && !listLocalDirectory) {
          continue;
        }
        if (host.hostKey !== LOCAL_WORKSPACE_HOST_KEY && !host.peerId) {
          continue;
        }
        setCheckStatusByKey((prev) =>
          prev[checkKey] === "checking" || prev[checkKey] === "ready"
            ? prev
            : { ...prev, [checkKey]: "checking" },
        );
        const probe =
          host.hostKey === LOCAL_WORKSPACE_HOST_KEY
            ? listLocalDirectory!(rawPath)
            : remotePeersApi.listDirs(host.peerId!, rawPath);
        void probe
          .then(() => {
            if (cancelled) return;
            setCheckStatusByKey((prev) => ({ ...prev, [checkKey]: "ready" }));
          })
          .catch(() => {
            if (cancelled) return;
            setCheckStatusByKey((prev) => ({ ...prev, [checkKey]: "missing" }));
          });
      }
    }, 320);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [verifySignature, allHosts, pathsByHost, listLocalDirectory]);

  const applyPrimaryFolder = (nextPrimaryPath: string) => {
    const normalized = normalizeHostPath(nextPrimaryPath);
    const nextMap: Record<string, string> = {
      ...pathsByHost,
      [primaryHostKey]: normalized,
    };
    const explicit = selectedMappingId
      ? savedMappings.find((m) => m.id === selectedMappingId)
      : undefined;
    const matched = normalized
      ? findMatchingSharedMapping(
          explicit ? [explicit, ...savedMappings] : savedMappings,
          primaryHostKey,
          normalized,
        )
      : undefined;
    if (matched) {
      for (const host of allHosts) {
        if (host.hostKey === primaryHostKey) continue;
        const targetRoot = matched.mapping.rootsByHost[host.hostKey];
        if (targetRoot) {
          nextMap[host.hostKey] = joinHostPath(targetRoot, matched.relativeSegments);
        }
      }
    }
    onApplyMappedPaths(nextMap);
  };

  const applySavedMappingSelection = (mappingId: string) => {
    setSelectedMappingId(mappingId);
    const mapping = savedMappings.find((m) => m.id === mappingId);
    if (!mapping) return;
    const nextMap: Record<string, string> = { ...pathsByHost };
    const matched = primaryPath
      ? findMatchingSharedMapping([mapping], primaryHostKey, primaryPath)
      : undefined;
    const rel = matched?.relativeSegments ?? [];
    for (const host of allHosts) {
      const root = mapping.rootsByHost[host.hostKey];
      if (!root) continue;
      if (host.hostKey === primaryHostKey && primaryPath && matched) {
        nextMap[host.hostKey] = primaryPath;
      } else {
        nextMap[host.hostKey] = joinHostPath(root, rel);
      }
    }
    onApplyMappedPaths(nextMap);
  };

  const populatedCount = allHosts.filter(
    (h) => (pathsByHost[h.hostKey] ?? "").trim().length > 0,
  ).length;

  const handleSaveRootMapping = () => {
    const trimmedName = saveName.trim();
    if (!trimmedName) return;
    const roots = inferReusableSharedRoots(pathsByHost);
    if (Object.keys(roots).length < 2) return;
    onSaveMapping(trimmedName, roots);
    setSavingOpen(false);
    setSaveName("");
    setJustSaved(true);
    setTimeout(() => setJustSaved(false), 2000);
  };

  return (
    <div className={css.sharedCard} data-group-shared-workspace-panel="">
      {/* Primary Host & Project Folder Row */}
      <div className={css.primaryRow}>
        <SelectField
          size="sm"
          value={primaryHostKey}
          ariaLabel={t("sharedWorkspace.primaryHost")}
          disabled={disabled}
          options={allHosts.map((host) => ({
            value: host.hostKey,
            label: host.online
              ? host.displayName
              : `${host.displayName} (${t("host.state.offline")})`,
          }))}
          onChange={(nextHostKey) => {
            onChangePrimaryHost(nextHostKey);
          }}
        />
        <SelectField
          size="sm"
          value={primaryPath}
          ariaLabel={t("sharedWorkspace.primaryFolder")}
          disabled={disabled}
          options={primaryOptions}
          onChange={(nextPath) => applyPrimaryFolder(nextPath)}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={disabled || !allHosts.find((h) => h.hostKey === primaryHostKey)?.online}
          data-group-shared-browse-primary=""
          onClick={() => onOpenBrowse(primaryHostKey, primaryPath)}
        >
          {t("folderBrowser.browse")}
        </Button>
      </div>

      {/* Saved Reusable Root Mappings Row */}
      {savedMappings.length > 0 && (
        <div className={css.savedBar}>
          <div className={css.savedBarLeft}>
            <span>{t("sharedWorkspace.savedMapping")}</span>
            <SelectField
              size="sm"
              className={css.savedSelect}
              value={selectedMappingId}
              ariaLabel={t("sharedWorkspace.savedMapping")}
              disabled={disabled}
              options={[
                { value: "", label: t("sharedWorkspace.savedNone") },
                ...savedMappings.map((m) => ({
                  value: m.id,
                  label: m.name,
                })),
              ]}
              onChange={applySavedMappingSelection}
            />
            {matchedMapping && (
              <span className={css.matchedBadge} data-group-shared-matched="">
                {t("sharedWorkspace.matched", { name: matchedMapping.mapping.name })}
              </span>
            )}
          </div>
          {selectedMappingId && (
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => {
                onDeleteMapping(selectedMappingId);
                setSelectedMappingId("");
              }}
            >
              {t("sharedWorkspace.deleteSaved")}
            </Button>
          )}
        </div>
      )}

      {/* Per-Host Mapped Paths */}
      <div className={css.mappingList}>
        {allHosts.map((host) => {
          const isPrimary = host.hostKey === primaryHostKey;
          const hostPath = pathsByHost[host.hostKey] ?? "";
          const trimmed = hostPath.trim();
          const checkKey = `${host.hostKey}\0${trimmed}`;
          const status: PathCheckStatus = !trimmed
            ? "idle"
            : !host.online
              ? "offline"
              : (checkStatusByKey[checkKey] ?? "idle");
          const canBrowseHost =
            host.online &&
            (host.hostKey === LOCAL_WORKSPACE_HOST_KEY
              ? listLocalDirectory !== undefined
              : host.peerId !== undefined);

          return (
            <div
              key={host.hostKey}
              className={css.mappingRow}
              data-group-shared-host-row={host.hostKey}
            >
              <span
                className={css.hostTag}
                data-color={
                  host.hostKey === LOCAL_WORKSPACE_HOST_KEY
                    ? undefined
                    : resolveRemotePeerColor(host.hostKey, host.color)
                }
                title={host.displayName}
              >
                <span
                  className={clsx(css.hostDot, !host.online && css.hostDotOffline)}
                  aria-hidden="true"
                />
                <span className={css.hostNameText}>{host.displayName}</span>
                {isPrimary && (
                  <span className={css.primaryTag}>{t("sharedWorkspace.primaryTag")}</span>
                )}
              </span>

              <input
                type="text"
                className={css.pathInput}
                data-group-shared-path-input={host.hostKey}
                value={hostPath}
                disabled={disabled}
                placeholder={t("sharedWorkspace.pathPlaceholder", { host: host.displayName })}
                onChange={(e) => {
                  const val = e.target.value;
                  if (isPrimary) {
                    applyPrimaryFolder(val);
                  } else {
                    onChangeHostPath(host.hostKey, val);
                  }
                }}
              />

              <Button
                variant="outline"
                size="sm"
                disabled={disabled || !canBrowseHost}
                onClick={() => onOpenBrowse(host.hostKey, trimmed)}
              >
                {t("folderBrowser.browse")}
              </Button>

              <span
                className={clsx(
                  css.checkBadge,
                  status === "ready"
                    ? css.checkOk
                    : status === "missing" || status === "offline"
                      ? css.checkWarn
                      : css.checkMuted,
                )}
                data-group-shared-status={status}
              >
                {status === "ready"
                  ? t("sharedWorkspace.statusReady")
                  : status === "missing"
                    ? t("sharedWorkspace.statusMissing")
                    : status === "offline"
                      ? t("sharedWorkspace.statusOffline")
                      : status === "checking"
                        ? t("sharedWorkspace.statusChecking")
                        : "—"}
              </span>
            </div>
          );
        })}
      </div>

      {/* Footer: Transport Hint + Save Reusable Root Mapping */}
      <div className={css.footerRow}>
        <span className={css.transportHint}>{t("sharedWorkspace.transportHint")}</span>
        <div className={css.saveInline}>
          {savingOpen ? (
            <>
              <input
                type="text"
                className={css.saveNameInput}
                value={saveName}
                placeholder={t("sharedWorkspace.saveNamePlaceholder")}
                onChange={(e) => setSaveName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleSaveRootMapping();
                  } else if (e.key === "Escape") {
                    setSavingOpen(false);
                  }
                }}
              />
              <Button
                variant="primary"
                size="sm"
                disabled={!saveName.trim() || populatedCount < 2}
                onClick={handleSaveRootMapping}
              >
                {t("save")}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setSavingOpen(false)}>
                {t("cancel")}
              </Button>
            </>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || populatedCount < 2}
              data-group-shared-save-btn=""
              onClick={() => {
                setSaveName("");
                setSavingOpen(true);
              }}
            >
              {justSaved ? t("sharedWorkspace.savedSuccess") : t("sharedWorkspace.saveMapping")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
