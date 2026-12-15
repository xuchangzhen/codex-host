import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import * as c from "@codexhost/shared-contracts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { PeerLatestReleaseCache } from "../src/peer-latest-release.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import {
  buildRemoteUpgradeCommand,
  SSH_INSTALL_VERSION_MARKER,
  SSH_UPGRADE_RESTARTED_MARKER,
} from "../src/peer-ssh-remote-commands.ts";
import { upgradeRemoteCodexhost } from "../src/peer-ssh-tunnel.ts";
import { createPeerUpdateController } from "../src/peer-update-http.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

it("strictly compares remote peer semver versions and handles prerelease, dev, and missing edge cases", () => {
  // Outdated stable versions
  assert.equal(c.isRemotePeerVersionOutdated("0.37.0", "0.38.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("0.9.9", "0.10.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("v0.37.2", "0.38.0"), true);

  // Up-to-date or ahead versions
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0", "0.38.0"), false);
  assert.equal(c.isRemotePeerVersionOutdated("0.38.1", "0.38.0"), false);
  assert.equal(c.isRemotePeerVersionOutdated("1.0.0", "0.38.0"), false);
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0+build.42", "0.38.0"), false);

  // Prerelease vs stable rules
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0-rc.1", "0.38.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("0.38.0-beta.2", "0.38.0"), true);
  assert.equal(c.isRemotePeerVersionOutdated("0.39.0-rc.1", "0.38.0"), false);

  // Dev / local / placeholder / missing / non-semver versions are never flagged
  for (const ignored of [
    undefined,
    null,
    "",
    "0.0.0",
    "1",
    "dev",
    "unknown",
    "0.37",
    "01.2.3",
    "0.37.0-dev",
    "0.37.0-dev.12",
    "0.37.0-local.1",
    "0.37.0-dirty",
    "0.37.0-snapshot",
  ]) {
    assert.equal(
      c.isRemotePeerVersionOutdated(ignored, "0.38.0"),
      false,
      `expected ${String(ignored)} not to be flagged outdated`,
    );
  }

  // Non-stable or missing latestVersion never flags any peer
  for (const invalidLatest of [undefined, null, "", "0.0.0", "0.38.0-rc.1", "invalid"]) {
    assert.equal(c.isRemotePeerVersionOutdated("0.37.0", invalidLatest), false);
  }

  // Display version formatter strips v prefix and omits placeholders/non-semver
  assert.equal(c.formatRemotePeerVersion("v0.37.2"), "0.37.2");
  assert.equal(c.formatRemotePeerVersion("0.38.0-rc.1"), "0.38.0-rc.1");
  assert.equal(c.formatRemotePeerVersion("0.0.0"), undefined);
  assert.equal(c.formatRemotePeerVersion("1"), undefined);
});

it("caches latest formal release across callers, reuses local update check, and falls back safely", async () => {
  let localCalls = 0;
  let githubCalls = 0;
  let currentTime = 100_000;
  let updatesNotified = 0;

  // 1. Primary local Host update check is cached and deduplicated across concurrent callers.
  const localCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 60_000,
    disableGitHubFallback: true,
    checkLocalUpdate: async () => {
      localCalls += 1;
      await sleep(20);
      return {
        currentVersion: "0.38.0",
        installation: "macos-dmg",
        latestVersion: "0.38.0",
        updateAvailable: false,
        installationAvailable: false,
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: null,
      };
    },
    onUpdated: () => {
      updatesNotified += 1;
    },
  });

  const [v1, v2] = await Promise.all([localCache.resolve(), localCache.resolve()]);
  assert.equal(v1, "0.38.0");
  assert.equal(v2, "0.38.0");
  assert.equal(localCalls, 1);
  assert.equal(updatesNotified, 1);

  // Subsequent call within TTL reuses cache without hitting checkLocalUpdate again.
  assert.equal(await localCache.resolve(), "0.38.0");
  assert.equal(localCalls, 1);

  // 2. Fallback to GitHub Releases API with ETag when local check returns null (e.g. source checkout).
  let seenIfNoneMatch: string | null = null;
  const ghCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 1_000,
    checkLocalUpdate: async () => ({
      currentVersion: "0.39.0",
      installation: null,
      latestVersion: null,
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: "source checkout",
    }),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("cnb.cool")) {
        throw new Error("CNB unavailable in ETag test");
      }
      githubCalls += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch = headers.get("if-none-match");
      if (githubCalls === 1) {
        return new Response(
          JSON.stringify({
            draft: false,
            prerelease: false,
            tag_name: "v0.38.2",
          }),
          { status: 200, headers: { etag: '"etag-v0.38.2"' } },
        );
      }
      return new Response(null, { status: 304, headers: { etag: '"etag-v0.38.2"' } });
    }) as typeof fetch,
  });

  assert.equal(await ghCache.resolve(), "0.38.2");
  assert.equal(githubCalls, 1);
  currentTime += 2_000;
  assert.equal(await ghCache.resolve(), "0.38.2");
  assert.equal(githubCalls, 2);
  assert.equal(seenIfNoneMatch, '"etag-v0.38.2"');

  // Offline fallback does not overwrite a previously confirmed newer release with an older local version.
  let online = true;
  const stickyCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 1_000,
    disableGitHubFallback: true,
    checkLocalUpdate: async () =>
      online
        ? {
            currentVersion: "0.38.0",
            installation: "npm",
            latestVersion: "0.40.0",
            updateAvailable: true,
            installationAvailable: true,
            releaseNotes: null,
            releaseNotesUrl: null,
            status: null,
            error: null,
          }
        : {
            currentVersion: "0.38.0",
            installation: "npm",
            latestVersion: null,
            updateAvailable: false,
            installationAvailable: false,
            releaseNotes: null,
            releaseNotesUrl: null,
            status: null,
            error: "network unreachable",
          },
  });
  assert.equal(await stickyCache.resolve(), "0.40.0");
  online = false;
  currentTime += 2_000;
  assert.equal(await stickyCache.resolve(), "0.40.0");

  // 3. Offline fallback uses local installed stable version (never a source checkout).
  const offlineInstalledCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "npm",
      latestVersion: null,
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: "network unreachable",
    }),
    fetchImpl: (async () => {
      throw new Error("offline");
    }) as typeof fetch,
  });
  assert.equal(await offlineInstalledCache.resolve(), "0.38.0");

  // 4. Remote lookup queries only xuchangzhen/codex-host GitHub Releases without falling back to CNB.
  const requestedRemoteUrls: string[] = [];
  const githubOnlyCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    freshnessWaitMs: 50,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      requestedRemoteUrls.push(url);
      if (url === "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest") {
        throw new Error("ECONNREFUSED api.github.com");
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch,
  });
  assert.equal(await githubOnlyCache.resolve(), null);
  assert.deepEqual(requestedRemoteUrls, [
    "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest",
  ]);

  // 5. Monotonicity (local check): once confirmed at 0.46.0, a later lagging local check (0.45.0)
  //    must not downgrade confirmedVersion/cachedVersion and must retry after failureTtlMs.
  let localReportedLatest = "0.46.0";
  let localMonotonicCalls = 0;
  let localMonotonicNotifications = 0;
  const localMonotonicCache = new PeerLatestReleaseCache({
    now: () => currentTime,
    ttlMs: 60_000,
    failureTtlMs: 5_000,
    disableGitHubFallback: true,
    onUpdated: () => {
      localMonotonicNotifications += 1;
    },
    checkLocalUpdate: async () => {
      localMonotonicCalls += 1;
      return {
        currentVersion: "0.45.0",
        installation: "npm",
        latestVersion: localReportedLatest,
        updateAvailable: localReportedLatest !== "0.45.0",
        installationAvailable: localReportedLatest !== "0.45.0",
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: null,
      };
    },
  });

  assert.equal(await localMonotonicCache.resolve(), "0.46.0");
  assert.equal(localMonotonicCalls, 1);
  assert.equal(localMonotonicNotifications, 1);

  localReportedLatest = "0.45.0";
  currentTime += 65_000;
  assert.equal(await localMonotonicCache.resolve(), "0.46.0");
  assert.equal(localMonotonicCalls, 2);
  assert.equal(localMonotonicNotifications, 1);

  // Rejected downgrade records lastSucceeded = false, so retrying after failureTtlMs calls local check again.
  currentTime += 6_000;
  assert.equal(await localMonotonicCache.resolve(), "0.46.0");
  assert.equal(localMonotonicCalls, 3);
  assert.equal(localMonotonicNotifications, 1);
});

it("enforces strict validation, active-task protection, and idempotency on /api/peer/v1/update", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-update-http-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Manifest advertises selfUpdate capability when enabled and remains parseable when omitted.
  const ws = new Workspaces(new DataDir(root), root, true);
  const rpc = new RpcRegistry();
  ws.register(rpc, new StreamRegistry());
  const manifestWith = await peerEndpoint(
    "GET",
    new URL("http://localhost/api/peer/v1/manifest"),
    {},
    ws,
    rpc,
    "ep-1",
    "0.37.0",
    { selfUpdate: true },
  );
  assert.equal((manifestWith as c.RemotePeerManifest).capabilities?.selfUpdate, 1);

  let runningTaskCount = 2;
  let installation: c.UpdateInstallation | null = "npm";
  let updateAvailable = true;
  let startCount = 0;
  let activeStatus: c.UpdateStatus | null = null;

  const controller = createPeerUpdateController({
    currentVersion: "0.37.0",
    chHost: {
      realtime: {
        subscribe: () => () => {},
        snapshot: async () => {
          throw new Error("unused");
        },
        respond: async () => ({ resolved: true }),
        request: async <T>(method: string): Promise<T> => {
          if (method === "codexhost/update/status") {
            return { status: activeStatus } as T;
          }
          if (method === "codexhost/update/check") {
            return {
              currentVersion: "0.37.0",
              installation,
              latestVersion: "0.38.0",
              updateAvailable,
              installationAvailable: updateAvailable && installation !== null,
              releaseNotes: null,
              releaseNotesUrl: null,
              status: activeStatus,
              error: installation === null ? "Source checkout cannot update itself" : null,
              ...(runningTaskCount > 0 ? { runningTaskCount } : {}),
            } as T;
          }
          if (method === "codexhost/update/start") {
            startCount += 1;
            activeStatus = {
              version: "0.38.0",
              installation: "npm",
              phase: "downloading",
              updatedAt: Math.floor(Date.now() / 1000),
              npmDownload: { completed: 1, total: 4 },
              error: null,
            };
            return { status: activeStatus } as T;
          }
          throw new Error(`Unexpected method ${method}`);
        },
      },
    },
  });

  const token = "peer-update-token";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    void controller.serve(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

  // 1. Unauthenticated request rejected with 401.
  const unauth = await fetch(`${baseUrl}/api/peer/v1/update`, { method: "POST" });
  assert.equal(unauth.status, 401);

  // 2. Arbitrary command injection fields rejected with 400.
  const injected = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ command: "echo pwned" }),
  });
  assert.equal(injected.status, 400);

  // 3. Running tasks require explicit confirmation (409).
  const needsConfirm = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(needsConfirm.status, 409);
  const confirmPayload = (await needsConfirm.json()) as {
    code: string;
    runningTaskCount: number;
  };
  assert.equal(confirmPayload.code, "running-tasks");
  assert.equal(confirmPayload.runningTaskCount, 2);
  assert.equal(startCount, 0);

  // 4. Confirming running tasks starts update safely.
  const started = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ confirmRunningTasks: true }),
  });
  assert.equal(started.status, 200);
  const startedPayload = c.remotePeerSelfUpdateResponseSchema.parse(await started.json());
  assert.equal(startedPayload.outcome, "started");
  assert.equal(startedPayload.targetVersion, "0.38.0");
  assert.equal(startCount, 1);

  // 5. Repeat POST while active returns idempotent in-progress without double-starting.
  const duplicate = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ confirmRunningTasks: true }),
  });
  assert.equal(duplicate.status, 200);
  const dupPayload = c.remotePeerSelfUpdateResponseSchema.parse(await duplicate.json());
  assert.equal(dupPayload.outcome, "in-progress");
  assert.equal(startCount, 1);

  // 6. GET /api/peer/v1/update returns live status.
  const statusRes = await fetch(`${baseUrl}/api/peer/v1/update`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(statusRes.status, 200);
  const statusPayload = c.remotePeerSelfUpdateStatusResponseSchema.parse(await statusRes.json());
  assert.equal(statusPayload.status?.phase, "downloading");
  assert.equal(statusPayload.status?.npmDownload?.completed, 1);

  // 7. Source checkout (installation: null) returns 422 unsupported without leaking internal paths.
  activeStatus = null;
  runningTaskCount = 0;
  installation = null;
  const unsupported = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(unsupported.status, 422);
  const unsupportedBody = (await unsupported.json()) as { code: string; error: string };
  assert.equal(unsupportedBody.code, "unsupported");
  assert.equal(unsupportedBody.error.includes("Source checkout"), false);

  // 8. Already up-to-date returns 200 up-to-date.
  installation = "npm";
  updateAvailable = false;
  const upToDate = await fetch(`${baseUrl}/api/peer/v1/update`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(upToDate.status, 200);
  assert.equal(((await upToDate.json()) as { outcome: string }).outcome, "up-to-date");
});

it("executes Path A native peer upgrade end-to-end across restart and auto-reconnect", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-path-a-"));
  const token = "path-a-secret";
  let peerVersion = "0.37.0";
  let epoch = randomUUID();
  let runningTasks = 1;
  let updateStatus: c.UpdateStatus | null = null;
  let startHits = 0;
  const openStreams = new Set<ServerResponse>();

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: peerVersion,
          epoch,
          updateChannel: c.SELF_HOSTED_UPDATE_CHANNEL,
          platform: "darwin",
          hostname: "home-mac",
          homeDir: root,
          nodeId: "node-home-mac",
          projects: [],
          capabilities: { selfUpdate: 1 },
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    if (url.pathname === "/api/peer/v1/update" && req.method === "GET") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: updateStatus, currentVersion: peerVersion }));
      return;
    }
    if (url.pathname === "/api/peer/v1/update" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        confirmRunningTasks?: boolean;
      };
      if (runningTasks > 0 && body.confirmRunningTasks !== true) {
        res.writeHead(409, { "content-type": "application/json" }).end(
          JSON.stringify({
            code: "running-tasks",
            error: "Remote peer has active running tasks",
            runningTaskCount: runningTasks,
            currentVersion: peerVersion,
            targetVersion: "0.38.0",
          }),
        );
        return;
      }
      startHits += 1;
      updateStatus = {
        version: "0.38.0",
        installation: "macos-dmg",
        phase: "downloading",
        updatedAt: Math.floor(Date.now() / 1000),
        downloadedBytes: 5_000_000,
        totalBytes: 10_000_000,
        error: null,
      };
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          outcome: "started",
          currentVersion: peerVersion,
          targetVersion: "0.38.0",
          installation: "macos-dmg",
          status: updateStatus,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${String(port)}`;

  const latestRelease = new PeerLatestReleaseCache({
    disableGitHubFallback: true,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "macos-dmg",
      latestVersion: "0.38.0",
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: null,
    }),
  });
  const manager = new PeerHostManager(
    new PeerHostStore(new DataDir(root)),
    async () => [],
    new EventHub(root),
    {
      allowLoopback: true,
      latestRelease,
      localVersion: "0.38.0",
      upgradePoll: { intervalMs: 30, timeoutMs: 15_000, terminalClearMs: 60_000 },
    },
  );
  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { connectionUrl: `${origin}/#token=${token}`, name: "home" } },
    authCtx,
  );
  assert.equal(added.ok, true);
  const peerId = (added.value as { peer: c.RemotePeerSummary }).peer.peerId;

  // Wait for peer to connect.
  let listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
    .value as c.RemotePeerListResult;
  for (let i = 0; i < 60 && listed.peers[0]?.state !== "connected"; i++) {
    await sleep(25);
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
  }
  assert.equal(listed.latestVersion, "0.38.0");
  assert.equal(listed.peers[0]?.version, "0.37.0");
  assert.equal(listed.peers[0]?.supportsSelfUpdate, true);
  assert.equal(c.isRemotePeerVersionOutdated(listed.peers[0]?.version, listed.latestVersion), true);

  // First upgrade attempt returns confirm-running-tasks.
  const confirmReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId } },
    authCtx,
  );
  assert.equal(confirmReply.ok, true);
  const confirmVal = c.remotePeerUpgradeResultSchema.parse(confirmReply.value);
  assert.equal(confirmVal.status, "confirm-running-tasks");
  assert.equal(confirmVal.runningTaskCount, 1);

  // Confirm and start upgrade.
  const startReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId, confirmRunningTasks: true } },
    authCtx,
  );
  assert.equal(startReply.ok, true);
  const startVal = c.remotePeerUpgradeResultSchema.parse(startReply.value);
  assert.equal(startVal.status, "started");
  assert.equal(startVal.path, "peer-api");
  assert.equal(startVal.peer.upgrade?.phase, "downloading");

  // Duplicate click while in progress is coalesced safely without calling peer start twice.
  const dupReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId, confirmRunningTasks: true } },
    authCtx,
  );
  assert.equal(dupReply.ok, true);
  assert.equal(c.remotePeerUpgradeResultSchema.parse(dupReply.value).status, "in-progress");
  assert.equal(startHits, 1);

  // Simulate peer restarting on the new version 0.38.0 with a new epoch.
  for (const s of openStreams) s.destroy();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  peerVersion = "0.38.0";
  runningTasks = 0;
  epoch = randomUUID();
  updateStatus = {
    version: "0.38.0",
    installation: "macos-dmg",
    phase: "succeeded",
    updatedAt: Math.floor(Date.now() / 1000),
    error: null,
  };
  await sleep(60);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");

  // Wait for Hub to auto-reconnect, refresh manifest version, and mark upgrade succeeded.
  for (let i = 0; i < 120; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.upgrade?.phase === "succeeded") break;
    await sleep(50);
  }

  assert.equal(listed.peers[0]?.state, "connected");
  assert.equal(listed.peers[0]?.version, "0.38.0");
  assert.equal(listed.peers[0]?.upgrade?.phase, "succeeded");
  assert.equal(listed.peers[0]?.upgrade?.updatedVersion, "0.38.0");
  assert.equal(
    c.isRemotePeerVersionOutdated(listed.peers[0]?.version, listed.latestVersion),
    false,
  );
});

it("falls back to Path C graceful degradation for legacy non-SSH peers returning 404", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-path-c-"));
  const token = "path-c-secret";
  const epoch = randomUUID();
  const openStreams = new Set<ServerResponse>();

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.35.0",
          epoch,
          platform: "darwin",
          hostname: "legacy-relay",
          homeDir: root,
          nodeId: "node-legacy-relay",
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    // Legacy peer has no /api/peer/v1/update endpoint -> 404.
    res
      .writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Unknown peer endpoint" }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

  const latestRelease = new PeerLatestReleaseCache({
    disableGitHubFallback: true,
    checkLocalUpdate: async () => ({
      currentVersion: "0.38.0",
      installation: "macos-dmg",
      latestVersion: "0.38.0",
      updateAvailable: false,
      installationAvailable: false,
      releaseNotes: null,
      releaseNotesUrl: null,
      status: null,
      error: null,
    }),
  });
  const manager = new PeerHostManager(
    new PeerHostStore(new DataDir(root)),
    async () => [],
    new EventHub(root),
    { allowLoopback: true, latestRelease },
  );
  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { connectionUrl: `${origin}/#token=${token}`, name: "legacy-home" } },
    authCtx,
  );
  assert.equal(added.ok, true);
  const peerId = (added.value as { peer: c.RemotePeerSummary }).peer.peerId;

  await latestRelease.resolve();
  for (let i = 0; i < 60; i++) {
    const listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.state === "connected") break;
    await sleep(25);
  }

  const res = await rpc.dispatch(c.REMOTE_PEERS_METHODS.upgrade, { args: { peerId } }, authCtx);
  assert.equal(res.ok, true);
  const parsed = c.remotePeerUpgradeResultSchema.parse(res.value);
  assert.equal(parsed.status, "unsupported-legacy");
  assert.equal(parsed.currentVersion, "0.35.0");
  assert.equal(parsed.targetVersion, "0.38.0");
  assert.equal(
    parsed.recommendedCommand,
    "curl -fsSL https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-macos.sh | bash",
  );
  assert.equal(parsed.fallbackCommand, "https://github.com/xuchangzhen/codex-host/releases/latest");
});

it("blocks triggerSelfUpdate on legacy 0.44.1 peers lacking self-hosted updateChannel and returns platform-specific commands", async (t) => {
  const platforms = [
    {
      platform: "linux",
      name: "m73-linux",
      expectedRecommended:
        "curl -fsSL https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-linux.sh | bash -s -- --restart-web",
      expectedFallback: "https://github.com/xuchangzhen/codex-host/releases/latest",
    },
    {
      platform: "darwin",
      name: "mini-mac",
      expectedRecommended:
        "curl -fsSL https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-macos.sh | bash",
      expectedFallback: "https://github.com/xuchangzhen/codex-host/releases/latest",
    },
    {
      platform: "win32",
      name: "thinkbook-win",
      expectedRecommended: "https://github.com/xuchangzhen/codex-host/releases/latest",
      expectedFallback: undefined,
    },
  ] as const;

  for (const spec of platforms) {
    const root = mkdtempSync(join(tmpdir(), `peer-upgrade-channel-${spec.platform}-`));
    const token = `legacy-token-${spec.platform}`;
    const epoch = randomUUID();
    let selfUpdateHits = 0;
    const openStreams = new Set<ServerResponse>();

    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/api/peer/v1/manifest") {
        // Legacy 0.44.1 peer advertises selfUpdate: 1 and implements /api/peer/v1/update against
        // upstream BytePioneer-AI, so it omits our self-hosted `updateChannel`.
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            version: "0.44.1",
            epoch,
            platform: spec.platform,
            hostname: spec.name,
            homeDir: root,
            nodeId: `node-${spec.name}`,
            projects: [],
            capabilities: { selfUpdate: 1 },
          }),
        );
        return;
      }
      if (url.pathname === "/api/ch/v1/events") {
        openStreams.add(res);
        res.on("close", () => openStreams.delete(res));
        res.writeHead(200);
        res.write(
          `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
        );
        return;
      }
      if (url.pathname === "/api/peer/v1/update") {
        selfUpdateHits += 1;
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ outcome: "started" }));
        return;
      }
      res.writeHead(404).end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

    const latestRelease = new PeerLatestReleaseCache({
      disableGitHubFallback: true,
      checkLocalUpdate: async () => ({
        currentVersion: "1.0.0",
        installation: "macos-dmg",
        latestVersion: "1.0.0",
        updateAvailable: false,
        installationAvailable: false,
        releaseNotes: null,
        releaseNotesUrl: null,
        status: null,
        error: null,
      }),
    });
    const manager = new PeerHostManager(
      new PeerHostStore(new DataDir(root)),
      async () => [],
      new EventHub(root),
      { allowLoopback: true, latestRelease },
    );
    t.after(() => {
      manager.close();
      for (const s of openStreams) s.destroy();
      server.closeAllConnections();
      server.close();
      rmSync(root, { recursive: true, force: true });
    });

    const rpc = new RpcRegistry();
    manager.register(rpc);
    const authCtx = { local: true, credential: "local", release() {} };

    const added = await rpc.dispatch(
      c.REMOTE_PEERS_METHODS.add,
      { args: { connectionUrl: `${origin}/#token=${token}`, name: spec.name } },
      authCtx,
    );
    assert.equal(added.ok, true);
    const peerId = (added.value as { peer: c.RemotePeerSummary }).peer.peerId;

    await latestRelease.resolve();
    let listed!: c.RemotePeerListResult;
    for (let i = 0; i < 60; i++) {
      listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
        .value as c.RemotePeerListResult;
      if (listed.peers[0]?.state === "connected") break;
      await sleep(25);
    }
    assert.equal(listed.peers[0]?.supportsSelfUpdate, false);

    const res = await rpc.dispatch(c.REMOTE_PEERS_METHODS.upgrade, { args: { peerId } }, authCtx);
    assert.equal(res.ok, true);
    const parsed = c.remotePeerUpgradeResultSchema.parse(res.value);
    assert.equal(
      selfUpdateHits,
      0,
      `${spec.platform} legacy peer must never receive triggerSelfUpdate`,
    );
    assert.equal(parsed.status, "unsupported-legacy");
    assert.equal(parsed.currentVersion, "0.44.1");
    assert.equal(parsed.targetVersion, "1.0.0");
    assert.equal(parsed.recommendedCommand, spec.expectedRecommended);
    assert.equal(parsed.fallbackCommand, spec.expectedFallback);
  }
});

it("degrades legacy SSH peers returning 404 to self-hosted instructions without falling back to upstream npm @codexhost/cli", async (t) => {
  // 1. Verify SSH remote command builder uses self-hosted installers & strict version validation.
  const cmd = buildRemoteUpgradeCommand("1.0.0", "/srv/codexhost data");
  assert.ok(cmd.includes("xuchangzhen/codex-host/custom/daily/scripts/install-linux.sh"));
  assert.ok(cmd.includes("xuchangzhen/codex-host/custom/daily/scripts/install-macos.sh"));
  assert.ok(!cmd.includes("@codexhost/cli"));
  assert.ok(!cmd.includes("npm install"));
  assert.ok(cmd.includes("'1.0.0'"));
  assert.ok(cmd.includes("'/srv/codexhost data'"));
  assert.ok(cmd.includes("web --background"));
  assert.ok(cmd.includes(SSH_INSTALL_VERSION_MARKER));
  assert.ok(cmd.includes(SSH_UPGRADE_RESTARTED_MARKER));

  await assert.rejects(
    () =>
      upgradeRemoteCodexhost(
        { host: "vps.example.com", user: "root", authMode: "key" },
        { version: "0.38.0; rm -rf /" },
      ),
    /Invalid upgrade version specifier/u,
  );

  // 2. Legacy SSH peers returning 404 must degrade to unsupported-legacy instead of installing upstream @codexhost/cli.
  const root = mkdtempSync(join(tmpdir(), "peer-upgrade-legacy-ssh-"));
  const remoteToken = "ssh-token-v1";
  const epoch = randomUUID();
  let sshUpgradeCalls = 0;
  const openStreams = new Set<ServerResponse>();

  const remoteServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${remoteToken}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.36.0",
          epoch,
          platform: "linux",
          hostname: "us-vps",
          homeDir: "/root",
          nodeId: "node-us-vps",
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      openStreams.add(res);
      res.on("close", () => openStreams.delete(res));
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    res
      .writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: "Unknown peer endpoint" }));
  });
  remoteServer.listen(0, "127.0.0.1");
  await once(remoteServer, "listening");
  const remotePort = (remoteServer.address() as { port: number }).port;

  const store = new PeerHostStore(new DataDir(root));
  store.save([
    {
      peerId: "us-vps-ssh",
      nodeId: "node-us-vps",
      name: "美 VPS",
      origin: "ssh://root@173.249.199.109:22",
      token: remoteToken,
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "173.249.199.109", user: "root", port: 22, authMode: "key" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]);

  const fakeTunnelSpawn = (() => {
    const child = {
      exitCode: null,
      signalCode: null,
      stderr: { on() {} },
      once() {},
      kill() {
        (child as { exitCode: number | null }).exitCode = 0;
        return true;
      },
    };
    return child;
  }) as unknown as NonNullable<Parameters<typeof upgradeRemoteCodexhost>[1]>["spawnImpl"];

  const manager = new PeerHostManager(store, async () => [], new EventHub(root), {
    sshRuntime: {
      spawnImpl: fakeTunnelSpawn,
      allocatePortImpl: async () => remotePort,
      waitForReadyImpl: async () => true,
      handshakeImpl: async () => ({
        ok: true,
        latencyMs: 12,
        handshake: {
          port: remotePort,
          token: remoteToken,
          nodeId: "node-us-vps",
          version: "0.36.0",
          platform: "linux",
          hostname: "us-vps",
        },
      }),
      upgradeRemoteImpl: async () => {
        sshUpgradeCalls += 1;
        return { ok: true, version: "0.38.0", restarted: true, message: "should not run" };
      },
    },
  });

  t.after(() => {
    manager.close();
    for (const s of openStreams) s.destroy();
    remoteServer.closeAllConnections();
    remoteServer.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  let listed: c.RemotePeerListResult;
  for (let i = 0; i < 60; i++) {
    listed = (await rpc.dispatch(c.REMOTE_PEERS_METHODS.list, { args: {} }, authCtx))
      .value as c.RemotePeerListResult;
    if (listed.peers[0]?.state === "connected") break;
    await sleep(25);
  }
  assert.equal(listed!.peers[0]?.state, "connected");

  const upgradeReply = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.upgrade,
    { args: { peerId: "us-vps-ssh" } },
    authCtx,
  );
  assert.equal(upgradeReply.ok, true);
  const upgradeVal = c.remotePeerUpgradeResultSchema.parse(upgradeReply.value);
  assert.equal(upgradeVal.status, "unsupported-legacy");
  assert.equal(
    upgradeVal.recommendedCommand,
    "curl -fsSL https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-linux.sh | bash -s -- --restart-web",
  );
  assert.equal(
    upgradeVal.fallbackCommand,
    "https://github.com/xuchangzhen/codex-host/releases/latest",
  );
  assert.equal(sshUpgradeCalls, 0);
});
