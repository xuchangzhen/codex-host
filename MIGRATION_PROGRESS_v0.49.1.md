# Baseline migration progress: upstream v0.49.1 → custom fork

- Branch: `integration/upstream-v0.49.1-custom`
- Integration merge commit: `f12d16ff9e0036cb9493db9553a79488ddd0918d` (parents: upstream `v0.49.1` + `custom/daily` @ `0d4160c26`)
- Backups: `backup/upstream-v0.49.1`, `backup/custom-daily-pre-v0.49.1`
- Untouched: `main` (`27cf3469c`), `custom/daily` (`0d4160c26`), no push, no release.

## Module status

| Module | Status | Key files |
| --- | --- | --- |
| 项目群聊与会话交互 | 已迁移 | `project-group-rooms.ts`, `WorkspaceBrowser.tsx`, `GroupSidebarRow/Section.tsx`, `navigation.ts`, `StartGroupSessionModal`, `auto-join.ts`, `SessionOpeningNotice.tsx`, `ui-codexhost/index.ts` |
| 跨机器共享工作区与远程工作区管理 | 已迁移（官方跨机器实现为主体，合并定制面板/映射/置顶/默认 Agent 同步） | `SharedWorkspacePanel`, `shared-workspace-mappings.ts`, `GroupFolderBrowserModal.tsx`, `remote-workspaces.ts`, `mapping-store.ts` |
| 群成员恢复及其他兼容性修复 | 已迁移 | `group-seat-host-backfill.ts`, `mapping-store.ts` (`getGroupRoomStrict` / active member ref count), `app-server-host.ts` official thread read/probe, DSH extension compat, quota floating orb, projectless remote sessions |
| 自有发布和更新机制 | 已迁移为自托管 GitHub 唯一默认源（`xuchangzhen/codex-host`） | `update-manager/{github-release,cnb-release,release-manifest}.ts`, `console-server/updates.ts`, `host-runtime/update-coordinator.ts`, `web-server/peer-latest-release.ts`, `scripts/install-macos.sh`, `scripts/install-linux.sh`, `services/relay-v2/install.sh`, Android `ReleaseUpdates.kt`, `.github/workflows/release-packages.yml` |

Notes:
- Official v0.49.1 implementations retained as the base for cross-agent mixed group chat, cross-host delegation, group sidebar member expansion, relay/group routing, etc.
- Self-hosted update defaults: GitHub release manifest from `xuchangzhen/codex-host`; CNB/R2 mirrors are opt-in only and restricted to the own repo; npm auto-update disabled with explicit self-hosted error.
- Localized behavior: while the Groups section is visible, Recents omits group rows to avoid duplication (`recentGroupRoomRows`); official delegation-tree test adapted accordingly.

## Verification performed

- `npx tsc -b packages/mapping-store packages/shared-contracts packages/update-manager packages/console-server packages/web-server packages/host-runtime --pretty false` → PASS
- `npm run build:web:ui` (renderer + web UI production build) → PASS (built in ~2m10s)
- UI vitest: `apps/web-ui/packages/client/ui-workspace/test` + `ui-codexhost/test` → **81 files passed, 948 tests passed**
- `node --import tsx --test apps/web-ui/packages/client/ui-workspace/test/session-creation.test.ts` → **12/12 passed**
- Update/release targeted vitest: `packages/update-manager/test`, `host-runtime/{release-announcement,update-coordinator}.test.ts`, `web-server/test/peer-update.test.ts` → **15 files passed, 191 passed, 21 skipped** (skips: upstream default npm/CNB/R2 mirror cases intentionally disabled in self-hosted fork; adapted tests assert self-hosted GitHub-only behavior and custom-repo R2 rejection)
- `npx vitest run --config tests/vitest.config.js tests/release/install-macos.test.mjs` → **10/10 passed**
- Conflict markers: none (`git grep '^<<<<<<<'` clean)
- Not run: Android Kotlin build/tests, full Rust workspace tests, full repo `npm test`/`npm run check`, manual GUI E2E.
- SSH follow-up: restored `crates/updater/src/ssh.rs` install/update to use GitHub release archives from `xuchangzhen/codex-host` (manifest SHA-256 verification, self-hosted wrapper, no upstream npm); review fixes cover existing Linux CLI symlinks, preserving original SSH Host options on update, and macOS Harness Broker install/status/uninstall/stop; shell syntax and install/update/broker flows verified with local sh simulation; Rust unit tests added but not run because `cargo` is unavailable in this environment.

## Known issues / residual risks

- Official upstream tests that assume npm registry or upstream CNB/R2 default discovery were skipped/adapted as above; source behavior is intentional self-hosted policy.
- Android `ReleaseUpdates.kt` was edited (repo slug + mirrors) but Kotlin compilation/tests were not run.
- Rust/updater changes were merged but full `cargo test` was not run in this pass.
- Recent list intentionally omits group rows while Groups section is visible; visible group-member session rows may still appear as standalone Recent rows in some expansion states (existing custom behavior, non-blocking UI duplication risk).
- `tests/vitest.config.js` includes custom-specific `project-group-rooms.test.ts` / `sidebar-window.test.ts`; official `session-creation.test.ts` is a `node:test` file removed from vitest include and verified via Node runner.

## Codex review focus

- `apps/web-ui/packages/client/ui-codexhost/src/client/groups/{GroupSidebarRow.tsx,GroupSidebarSection.tsx,GroupSidebar.module.css}`
- `apps/web-ui/packages/client/ui-codexhost/src/client/{index.ts,SessionOpeningNotice.tsx}`
- `apps/web-ui/packages/client/ui-workspace/src/client/{navigation.ts,rows/WorkspaceBrowser.tsx,rows/project-group-rooms.ts}`
- `packages/update-manager/src/{github-release.ts,cnb-release.ts,release-manifest.ts}`
- `packages/host-runtime/src/{update-coordinator.ts,app-server-host.ts,group-seat-host-backfill.ts}`
- `packages/mapping-store/src/mapping-store.ts`
- `scripts/install-macos.sh`, `.github/workflows/release-packages.yml`, Android `ReleaseUpdates.kt`
