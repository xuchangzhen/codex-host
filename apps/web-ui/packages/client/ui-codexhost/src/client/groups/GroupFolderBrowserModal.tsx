/**
 * Reusable folder browse & create modal for GroupEditorModal.
 * Wraps the shared `WorkspaceDirectoryBrowser` so users can browse directories
 * or create a brand-new project folder on either Local Host or any connected Remote Peer.
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import { Button, Modal } from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveRemotePeerColor } from "@codexhost/shared-contracts";
import { remotePeersApi } from "../api.ts";
import {
  normalizeLocalDirectoryListing,
  normalizeRemoteDirectoryListing,
  type UnifiedDirectoryListing,
} from "../create-workspace-model.ts";
import { WorkspaceDirectoryBrowser } from "../WorkspaceDirectoryBrowser.tsx";
import type { GroupsLocaleKey } from "./locales.ts";

export interface GroupFolderBrowserModalProps {
  readonly open: boolean;
  /** `"local"` or `"remote-peer:<peerId>"`. */
  readonly hostKey: string;
  readonly peerId?: string | undefined;
  readonly hostDisplayName: string;
  readonly hostColor?: string | undefined;
  readonly initialPath?: string | undefined;
  readonly title?: string | undefined;
  readonly listLocalDirectory?:
    ((path?: string, signal?: AbortSignal) => Promise<DirectoryListing>) | undefined;
  readonly createLocalDirectory?:
    ((parentPath: string, name: string) => Promise<string>) | undefined;
  readonly onSelect: (path: string) => void;
  readonly onClose: () => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

const IMPORT_KEY_MAP: Readonly<Record<string, GroupsLocaleKey>> = {
  "connectDevices.cancel": "cancel",
  "createWorkspace.openFolder": "folderBrowser.openFolder",
  "createWorkspace.pathPlaceholder": "folderBrowser.pathPlaceholder",
  "createWorkspace.selectCurrentFolder": "folderBrowser.selectCurrent",
  "createWorkspace.selectFolderNamed": "folderBrowser.selectNamed",
  "createWorkspace.showHidden": "folderBrowser.showHidden",
  "remotePeers.retry": "retry",
  "remoteWorkspace.dirListLabel": "folderBrowser.dirListLabel",
  "remoteWorkspace.editPath": "folderBrowser.editPath",
  "remoteWorkspace.emptyDir": "folderBrowser.emptyDir",
  "remoteWorkspace.error.folderNameRequired": "folderBrowser.folderNameRequired",
  "remoteWorkspace.loadingDirs": "folderBrowser.loadingDirs",
  "remoteWorkspace.newFolder": "folderBrowser.newFolder",
  "remoteWorkspace.newFolderPlaceholder": "folderBrowser.newFolderPlaceholder",
  "remoteWorkspace.pathLabel": "folderBrowser.pathLabel",
};

export function GroupFolderBrowserModal({
  open,
  hostKey,
  peerId,
  hostDisplayName,
  hostColor,
  initialPath,
  title,
  listLocalDirectory,
  createLocalDirectory,
  onSelect,
  onClose,
  t,
}: GroupFolderBrowserModalProps): ReactNode {
  const [candidatePath, setCandidatePath] = useState(initialPath ?? "");
  const isLocal = hostKey === "local";

  const adaptedT = useMemo(() => {
    return ((key: string, params?: Record<string, string>) => {
      const mapped = IMPORT_KEY_MAP[key];
      if (mapped !== undefined) return t(mapped, params);
      return key;
    }) as unknown as TranslateNS<"codexhostImport">;
  }, [t]);

  const listDirs = useCallback(
    async (path?: string, signal?: AbortSignal): Promise<UnifiedDirectoryListing> => {
      if (isLocal) {
        if (!listLocalDirectory) {
          throw new Error(t("folderBrowser.localUnavailable"));
        }
        return normalizeLocalDirectoryListing(await listLocalDirectory(path, signal));
      }
      if (!peerId) {
        throw new Error(t("folderBrowser.remoteUnavailable"));
      }
      return normalizeRemoteDirectoryListing(await remotePeersApi.listDirs(peerId, path));
    },
    [isLocal, listLocalDirectory, peerId, t],
  );

  const createDir = useCallback(
    async (parentPath: string, name: string): Promise<string> => {
      if (isLocal) {
        if (!createLocalDirectory) {
          throw new Error(t("folderBrowser.localUnavailable"));
        }
        return createLocalDirectory(parentPath, name);
      }
      if (!peerId) {
        throw new Error(t("folderBrowser.remoteUnavailable"));
      }
      const created = await remotePeersApi.createDir(peerId, parentPath, name);
      return created.path;
    },
    [isLocal, createLocalDirectory, peerId, t],
  );

  if (!open) return null;

  const modalTitle = title ?? t("folderBrowser.title", { host: hostDisplayName });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      closeLabel={t("close")}
      footer={
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            width: "100%",
          }}
        >
          <span
            style={{
              fontSize: 12,
              color: "var(--dsw-alias-label-tertiary)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              minWidth: 0,
            }}
            title={candidatePath}
          >
            {candidatePath || t("folderBrowser.noPathSelected")}
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "none" }}>
            <Button variant="ghost" size="sm" onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!candidatePath.trim()}
              onClick={() => {
                const chosen = candidatePath.trim();
                if (!chosen) return;
                onSelect(chosen);
                onClose();
              }}
            >
              {t("folderBrowser.confirm")}
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
        {!isLocal && (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              color: "var(--dsw-alias-label-secondary)",
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background:
                  resolveRemotePeerColor(hostKey, hostColor) === "blue"
                    ? "#3b76cc"
                    : resolveRemotePeerColor(hostKey, hostColor) === "green"
                      ? "#2f8c70"
                      : resolveRemotePeerColor(hostKey, hostColor) === "rose"
                        ? "#c94a6a"
                        : resolveRemotePeerColor(hostKey, hostColor) === "amber"
                          ? "#c27803"
                          : resolveRemotePeerColor(hostKey, hostColor) === "purple"
                            ? "#7460cc"
                            : resolveRemotePeerColor(hostKey, hostColor) === "cyan"
                              ? "#0e8fa8"
                              : "#64748b",
              }}
              aria-hidden="true"
            />
            <span>{hostDisplayName}</span>
          </div>
        )}
        <WorkspaceDirectoryBrowser
          hostKey={hostKey}
          initialPath={initialPath}
          disabled={false}
          listDirs={listDirs}
          createDir={createDir}
          onCandidatePathChange={setCandidatePath}
          onConfirmFolder={(path) => {
            onSelect(path);
            onClose();
          }}
          t={adaptedT}
        />
      </div>
    </Modal>
  );
}
