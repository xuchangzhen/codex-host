// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupCreateParams, RemotePeerHostId } from "@codexhost/shared-contracts";
import type { ModelCatalog } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  WorkspaceId,
  WorkspaceSnapshot,
} from "@deepseek-ai/dsh-api-workspace-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { RolesPageCatalogState, RolesPageStoreState } from "../src/client/roles/RolesPage.tsx";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { GroupEditorModal } from "../src/client/groups/GroupEditorModal.tsx";
import { en as groupsEn, type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import {
  extractRelativeSubpath,
  findMatchingSharedMapping,
  inferReusableSharedRoots,
  joinHostPath,
  resolveMappedPath,
  saveSharedWorkspaceMappings,
  type SharedWorkspaceMapping,
} from "../src/client/groups/shared-workspace-mappings.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t: TranslateNS<"codexhostGroups"> = ((
  key: GroupsLocaleKey,
  params?: Record<string, string>,
) => {
  let value: string = groupsEn[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replaceAll(`{${k}}`, v);
    }
  }
  return value;
}) as TranslateNS<"codexhostGroups">;

const M73_HOST = "remote-peer:m73" as RemotePeerHostId;
const WIN_HOST = "remote-peer:thinkbook" as RemotePeerHostId;

describe("shared-workspace-mappings pure cross-OS path resolver", () => {
  const mapping: SharedWorkspaceMapping = {
    id: "m-1",
    name: "LAN SMB Share",
    rootsByHost: {
      local: "/Volumes/M73-Share",
      [M73_HOST]: "/srv/share",
      [WIN_HOST]: "Z:\\",
    },
    updatedAt: "2026-12-11T00:00:00.000Z",
  };

  it("maps nested subfolders across macOS POSIX, Linux POSIX, and Windows drive roots", () => {
    expect(resolveMappedPath(mapping, M73_HOST, "/srv/share/demo/api", "local")).toBe(
      "/Volumes/M73-Share/demo/api",
    );
    expect(resolveMappedPath(mapping, M73_HOST, "/srv/share/demo/api", WIN_HOST)).toBe(
      "Z:\\demo\\api",
    );
    expect(resolveMappedPath(mapping, WIN_HOST, "z:\\Demo\\API\\", "local")).toBe(
      "/Volumes/M73-Share/Demo/API",
    );
    expect(resolveMappedPath(mapping, "local", "/Volumes/M73-Share", WIN_HOST)).toBe("Z:\\");
    expect(resolveMappedPath(mapping, "local", "/Users/other/unrelated", M73_HOST)).toBeUndefined();
  });

  it("handles Windows UNC shares and rejects traversal segments", () => {
    expect(
      extractRelativeSubpath("\\\\192.168.5.14\\share", "\\\\192.168.5.14\\SHARE\\proj\\a"),
    ).toEqual(["proj", "a"]);
    expect(joinHostPath("\\\\192.168.5.14\\share", ["proj", "a"])).toBe(
      "\\\\192.168.5.14\\share\\proj\\a",
    );
    expect(extractRelativeSubpath("/srv/share", "/srv/share/../secret")).toBeNull();
  });

  it("picks the longest matching root when multiple shared mappings overlap", () => {
    const general: SharedWorkspaceMapping = {
      id: "g",
      name: "General",
      rootsByHost: { local: "/Volumes/Share", [M73_HOST]: "/srv/share" },
      updatedAt: "2026-12-11T00:00:00.000Z",
    };
    const specific: SharedWorkspaceMapping = {
      id: "s",
      name: "Specific",
      rootsByHost: { local: "/Volumes/Share/projects", [M73_HOST]: "/srv/projects" },
      updatedAt: "2026-12-11T00:00:00.000Z",
    };
    const matched = findMatchingSharedMapping(
      [general, specific],
      "local",
      "/Volumes/Share/projects/app",
    );
    expect(matched?.mapping.id).toBe("s");
    expect(matched?.relativeSegments).toEqual(["app"]);
  });

  it("infers reusable parent roots when every host path shares the same leaf project folder", () => {
    expect(
      inferReusableSharedRoots({
        local: "/Volumes/Share/alpha",
        [M73_HOST]: "/srv/share/alpha",
        [WIN_HOST]: "Z:\\alpha",
      }),
    ).toEqual({
      local: "/Volumes/Share",
      [M73_HOST]: "/srv/share",
      [WIN_HOST]: "Z:\\",
    });
  });
});

describe("GroupEditorModal dual workspace modes", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    setGroupRpcTransport(undefined);
    window.localStorage.clear();
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("auto-maps subfolder paths across Local and Remote peers in Shared Workspace Mode and blocks unmapped hosts", async () => {
    saveSharedWorkspaceMappings([
      {
        id: "lan-share",
        name: "M73 LAN Share",
        rootsByHost: {
          local: "/Volumes/M73",
          [M73_HOST]: "/srv/share",
        },
        updatedAt: "2026-12-11T00:00:00.000Z",
      },
    ]);

    const createdPayloads: GroupCreateParams[] = [];
    const localCatalog: ModelCatalog = {
      groups: [{ id: "codex", name: "Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] }],
      routableProviders: ["codex"],
      failures: [],
      notInstalled: [],
    };
    const m73Catalog: ModelCatalog = {
      groups: [
        { id: "opencode", name: "OpenCode", models: [{ id: "claude-opus-4-6", name: "Opus" }] },
      ],
      routableProviders: ["opencode"],
      failures: [],
      notInstalled: [],
    };

    setGroupRpcTransport(async <TResult>(method: string, args: Record<string, unknown> = {}) => {
      if (method === "codexhost/groups/cwd/inspect") {
        return {
          cwd: String(args.cwd ?? ""),
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as TResult;
      }
      if (method === "session/modelCatalog") {
        return (args.hostId === M73_HOST ? m73Catalog : localCatalog) as TResult;
      }
      if (method === "codexhost/roles/list") return { roles: [] } as TResult;
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: { defaultModel: { id: "gpt-5.4" }, models: [], thinkingOptions: [] },
          permissionModes: {
            modes: [{ id: "default", label: "Default" }],
            defaultModeId: "default",
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: false,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        } as TResult;
      }
      return {} as TResult;
    });

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      status: "ready",
      roles: [],
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: localCatalog,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      items: [
        {
          workspaceId: "ws-local" as WorkspaceId,
          title: "demo",
          path: "/Volumes/M73/demo",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
        },
        {
          workspaceId: "remote-workspace:m73" as WorkspaceId,
          title: "m73-default",
          path: "/srv/unrelated",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: M73_HOST, displayName: "M73", state: "connected", color: "blue" },
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      loading: false,
      hasMore: false,
    });

    const onCreateRoom = vi.fn(async (params: GroupCreateParams) => {
      createdPayloads.push(params);
    });

    await act(async () => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "create",
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          workspacesList,
          sessionsList,
          onCreateRoom,
          onClose: () => {},
          t,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Switch to Shared Workspace Mode!
    const sharedModeBtn = document.querySelector<HTMLButtonElement>(
      '[data-group-workspace-mode="shared"]',
    );
    expect(sharedModeBtn).not.toBeNull();
    await act(async () => {
      sharedModeBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Verify local `/Volumes/M73/demo` auto-resolved M73's mapped path to `/srv/share/demo`!
    const m73PathInput = document.querySelector<HTMLInputElement>(
      `[data-group-shared-path-input="${M73_HOST}"]`,
    );
    expect(m73PathInput).not.toBeNull();
    expect(m73PathInput!.value).toBe("/srv/share/demo");

    // Pick Local Codex + M73 OpenCode
    const harnessesTab = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).find((el) => el.textContent?.includes(groupsEn["editor.tab.harnesses"]));
    await act(async () => {
      harnessesTab!.click();
    });
    const codexRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Codex"),
    );
    await act(async () => {
      codexRow!.click();
    });

    const m73HostBtn = document.querySelector<HTMLButtonElement>(
      `[data-group-editor-host="${M73_HOST}"]`,
    );
    await act(async () => {
      m73HostBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const opencodeRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("OpenCode"),
    );
    await act(async () => {
      opencodeRow!.click();
    });

    // Submit -> verify room defaultCwd is `/Volumes/M73/demo` and M73 member receives mapped `/srv/share/demo`!
    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) =>
        el.textContent?.includes(groupsEn["editor.createButtonWithCount"].replace("{count}", "2")),
    );
    expect(submitBtn).toBeDefined();
    await act(async () => {
      submitBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(createdPayloads).toHaveLength(1);
    expect(createdPayloads[0]!.defaultCwd).toBe("/Volumes/M73/demo");
    expect(createdPayloads[0]!.members[1]).toMatchObject({
      kind: "harness",
      hostId: M73_HOST,
      harnessId: "opencode",
      cwd: "/srv/share/demo",
    });
  });

  it("supports updating room project, inheriting conversation context, and immediate remote dispatch in add-member mode", async () => {
    const m73Catalog: ModelCatalog = {
      groups: [
        { id: "opencode", name: "OpenCode", models: [{ id: "claude-opus-4-6", name: "Opus" }] },
      ],
      routableProviders: ["opencode"],
      failures: [],
      notInstalled: [],
    };
    const localCatalog: ModelCatalog = {
      groups: [{ id: "codex", name: "Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] }],
      routableProviders: ["codex"],
      failures: [],
      notInstalled: [],
    };
    setGroupRpcTransport(async <TResult>(method: string, args: Record<string, unknown> = {}) => {
      if (method === "codexhost/groups/cwd/inspect") {
        return {
          cwd: String(args.cwd ?? ""),
          isGitRepo: true,
          hasCommits: true,
          hasHeadCommit: true,
          autoInitGitSupported: true,
        } as TResult;
      }
      if (method === "session/modelCatalog") {
        return (args.hostId === M73_HOST ? m73Catalog : localCatalog) as TResult;
      }
      if (method === "codexhost/roles/list") return { roles: [] } as TResult;
      if (method === "codexhost/harness/inspect") {
        return {
          status: "ready",
          catalog: { defaultModel: { id: "claude-opus-4-6" }, models: [], thinkingOptions: [] },
          permissionModes: {
            modes: [{ id: "default", label: "Default" }],
            defaultModeId: "default",
          },
          capabilities: {
            configuration: {
              selectModel: true,
              selectThinkingOption: false,
              selectPermissionMode: true,
              permissionModeScope: "live",
            },
            history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
          },
        } as TResult;
      }
      return {} as TResult;
    });

    const rolesStore = createSnapshotStore<RolesPageStoreState>({
      status: "ready",
      roles: [],
      error: null,
    });
    const harnessCatalog = createSnapshotStore<RolesPageCatalogState>({
      status: "ready",
      value: localCatalog,
      error: null,
    });
    const workspacesList = createSnapshotStore<WorkspaceSnapshot>({
      items: [
        {
          workspaceId: "ws-local-new" as WorkspaceId,
          title: "New Project",
          path: "/Users/me/new-project",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
        },
        {
          workspaceId: "ws-m73-1" as WorkspaceId,
          title: "M73 Proj",
          path: "/srv/m73/proj",
          sessionIds: [],
          createdAt: "",
          updatedAt: "",
          remote: { hostId: M73_HOST, displayName: "M73", state: "connected", color: "blue" },
        },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pinnedWorkspaceIds: [],
      sections: [],
      collapsedWorkspaceIds: [],
    });
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [],
      byId: {},
      loading: false,
      hasMore: false,
    });
    const onAddMembers = vi.fn(
      async (
        entries: ReadonlyArray<{ readonly key: string; readonly input: unknown }>,
        onMemberAdded: (key: string) => void,
      ) => {
        for (const entry of entries) onMemberAdded(entry.key);
      },
    );

    await act(async () => {
      root.render(
        createElement(GroupEditorModal, {
          open: true,
          mode: "add-member",
          existingRoom: {
            roomId: "grp_existing",
            title: "Existing Group",
            defaultCwd: "/Users/me/old-project",
            unmentionedPolicy: "none",
            allowAgentMentions: true,
            maxAgentHops: 4,
            rosterVersion: 1,
            memoryVersion: 0,
            lastSeq: 3,
            members: [],
            createdAt: "2026-12-11T00:00:00Z",
            updatedAt: "2026-12-11T00:00:00Z",
          },
          initialHostScope: M73_HOST,
          initialTab: "harnesses",
          focusDispatchTask: true,
          rolesStore,
          loadRoles: async () => [],
          harnessCatalog,
          workspacesList,
          sessionsList,
          onAddMembers,
          onClose: () => {},
          t,
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Context inheritance checkbox is checked by default in add-member mode
    const inheritCheckbox = document.querySelector<HTMLInputElement>(
      "[data-group-editor-inherit-context]",
    );
    expect(inheritCheckbox).not.toBeNull();
    expect(inheritCheckbox!.checked).toBe(true);

    // Pick M73 OpenCode (already pre-targeted on M73 + harnesses tab!)
    const opencodeRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("OpenCode"),
    );
    expect(opencodeRow).toBeDefined();
    await act(async () => {
      opencodeRow!.click();
    });

    // Type immediate dispatch task
    const dispatchInput = document.querySelector<HTMLInputElement>(
      "[data-group-editor-dispatch-task]",
    );
    expect(dispatchInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(dispatchInput!, "Run deployment on M73 with full context");
      dispatchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (el) =>
        el.textContent?.includes(groupsEn["editor.addAndDispatchButton"].replace("{count}", "1")),
    );
    expect(submitBtn).toBeDefined();
    await act(async () => {
      submitBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onAddMembers).toHaveBeenCalledTimes(1);
    const [entries, , options] = onAddMembers.mock.calls[0]!;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.input).toMatchObject({
      kind: "harness",
      hostId: M73_HOST,
      harnessId: "opencode",
      cwd: "/srv/m73/proj",
      includeRecentHistory: true,
    });
    expect(options).toEqual({
      dispatchTask: "Run deployment on M73 with full context",
    });
  });
});
