import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import * as c from "@codexhost/shared-contracts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostPolicyError, PeerHostStore } from "../src/peer-host-store.ts";
import { peerOutboundFetch } from "../src/peer-outbound-proxy.ts";
import { buildRemoteUpgradeCommand } from "../src/peer-ssh-remote-commands.ts";
import {
  appendRemoteSshAuthorizedKey,
  generateDedicatedSshKey,
  resolveEffectiveSshTarget,
  buildRemoteHandshakeCommand,
  buildRemoteInstallCommand,
  buildSshBaseArgs,
  classifySshExecFailure,
  installRemoteCodexhost,
  parseSshHandshakeOutput,
  runSshHandshake,
  SSH_HANDSHAKE_MARKER,
  SshTunnel,
  type SshSpawnFn,
} from "../src/peer-ssh-tunnel.ts";
import { SshAskpassBroker } from "../src/peer-ssh-askpass.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";

function createFakeChild(
  behavior: (
    child: EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: PassThrough;
      kill: (sig?: string) => boolean;
      exitCode: number | null;
      signalCode: string | null;
    },
  ) => void,
): ChildProcess {
  const emitter = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: (sig?: string) => boolean;
    exitCode: number | null;
    signalCode: string | null;
    killed: boolean;
  };
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.stdin = new PassThrough();
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killed = false;
  emitter.kill = (sig?: string) => {
    if (emitter.exitCode !== null || emitter.signalCode !== null) return false;
    emitter.killed = true;
    emitter.signalCode = sig ?? "SIGTERM";
    queueMicrotask(() => emitter.emit("close", null, emitter.signalCode));
    return true;
  };
  queueMicrotask(() => behavior(emitter));
  return emitter as unknown as ChildProcess;
}

async function startFakePeerHttpServer(
  t: TestContext,
  options: { token: string; nodeId: string; hostname: string },
): Promise<{ port: number; origin: string }> {
  const epoch = "ssh-peer-epoch-1";
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      res
        .writeHead(401, { "content-type": "application/json" })
        .end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/api/peer/v1/manifest") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          version: "0.33.0",
          platform: "linux",
          hostname: options.hostname,
          homeDir: "/home/remote",
          epoch,
          nodeId: options.nodeId,
          projects: [{ id: "p1", name: "demo", path: "/home/remote/demo", threadIds: [] }],
          capabilities: { attachments: 1, workspaceFiles: 1, peerPairing: 1 },
        }),
      );
      return;
    }
    if (pathname === "/api/ch/v1/events") {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch, sequence: 1 }, reset: false })}\n`,
      );
      req.once("close", () => res.end());
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const port = (server.address() as AddressInfo).port;
  return { port, origin: `http://127.0.0.1:${String(port)}` };
}

it("generates a private dedicated key and refuses malformed public keys before invoking SSH", async (t) => {
  if (process.platform === "win32") return t.skip("requires OpenSSH key generation");
  const keysDir = mkdtempSync(join(tmpdir(), "ssh-pairing-key-"));
  t.after(() => rmSync(keysDir, { recursive: true, force: true }));
  const { keyPath, publicKey } = await generateDedicatedSshKey({ keyId: "dedicated", keysDir });
  assert.equal(statSync(keyPath).mode & 0o777, 0o600);
  assert.match(publicKey, /^ssh-ed25519 /u);
  for (const key of [
    `${publicKey}\nssh-rsa second-key`,
    `${publicKey}\tcontrol`,
    "ssh-ed25519 AAAA forged",
    publicKey.replace(/^ssh-ed25519/u, "ssh-rsa"),
  ]) {
    await assert.rejects(
      () =>
        appendRemoteSshAuthorizedKey({ host: "example.test", authMode: "auto" }, key, {
          spawnImpl: () => {
            throw new Error("invalid key reached the SSH process");
          },
        }),
      /single OpenSSH ed25519 public key/u,
    );
  }
});

it("validates the resolved SSH hostname rather than the user-facing alias", async () => {
  const config: c.RemotePeerSshConfig = {
    host: "remote-alias",
    authMode: "auto",
    remoteDataDir: "/srv/host",
  };
  const output =
    (host: string): SshSpawnFn =>
    () =>
      createFakeChild((child) => {
        child.stdout.end(`hostname ${host}\nport 2222\nuser operator\n`);
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
  for (const host of ["localhost.", "127.0.0.8", "::1", "::ffff:127.0.0.1"]) {
    await assert.rejects(
      () => resolveEffectiveSshTarget(config, { spawnImpl: output(host) }),
      /Loopback/u,
    );
  }
  assert.deepEqual(
    await resolveEffectiveSshTarget(config, { spawnImpl: output("UPPER.example.test") }),
    {
      host: "upper.example.test",
      port: 2222,
      user: "operator",
      remoteDataDir: "/srv/host",
    },
  );
  assert.equal(
    (
      await resolveEffectiveSshTarget(config, {
        spawnImpl: output("127.0.0.8"),
        allowLoopback: true,
      })
    ).host,
    "127.0.0.8",
  );
});

it("parses SSH handshake JSON through .bashrc banner noise and classifies missing/outdated codexhost", async () => {
  const noisyStdout = [
    "Welcome to Ubuntu 24.04 LTS!",
    "Last login: Thu Dec 3 18:00:00 2026 from 10.0.0.1",
    `${SSH_HANDSHAKE_MARKER}{"port":4400,"token":"remote-tok-1","nodeId":"node-remote-1","version":"0.33.0","platform":"linux","hostname":"gpu-01"}`,
    "bye",
  ].join("\n");

  const parsed = parseSshHandshakeOutput(noisyStdout);
  assert.deepEqual(parsed, {
    port: 4400,
    token: "remote-tok-1",
    nodeId: "node-remote-1",
    version: "0.33.0",
    platform: "linux",
    hostname: "gpu-01",
  });

  const missingSpawn: SshSpawnFn = () =>
    createFakeChild((child) => {
      child.stdout.end("__CODEXHOST_SSH_MISSING__\n");
      child.stderr.end();
      child.exitCode = 127;
      child.emit("close", 127, null);
    });
  const missingResult = await runSshHandshake(
    { host: "gpu.internal", authMode: "auto" },
    { interactive: false, spawnImpl: missingSpawn },
  );
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) {
    assert.equal(missingResult.codexhostInstalled, false);
    assert.equal(missingResult.errorCode, "remote/ssh-codexhost-missing");
  }

  const outdated = classifySshExecFailure({
    stdout: "",
    stderr: "error: unrecognized subcommand 'ssh-handshake'\nUsage: codexhost web [OPTIONS]",
    code: 2,
    signal: null,
    timedOut: false,
  });
  assert.equal(outdated.codexhostInstalled, true);
  assert.equal(outdated.errorCode, "remote/ssh-codexhost-outdated");

  const outdatedLauncher = classifySshExecFailure({
    stdout: "",
    stderr: "codexhost launcher: Unknown web option: ssh-handshake\n",
    code: 1,
    signal: null,
    timedOut: false,
  });
  assert.equal(outdatedLauncher.codexhostInstalled, true);
  assert.equal(outdatedLauncher.errorCode, "remote/ssh-codexhost-outdated");

  for (const brokenStderr of [
    "codexhost: missing optional platform package '@codexhost/cli-linux-x64'. Reinstall @codexhost/cli without --omit=optional.\n",
    "codexhost: cannot read platform package metadata for '@codexhost/cli-linux-x64'.\n",
    "codexhost: platform package version mismatch (expected 0.33.0, got 0.32.0).\n",
    "codexhost: missing launcher: /usr/local/lib/node_modules/@codexhost/cli-linux-x64/bin/codexhost\n",
  ]) {
    const broken = classifySshExecFailure({
      stdout: "",
      stderr: brokenStderr,
      code: 1,
      signal: null,
      timedOut: false,
    });
    assert.equal(broken.codexhostInstalled, true);
    assert.equal(broken.errorCode, "remote/ssh-codexhost-outdated");
    assert.match(broken.error, /reinstall/iu);
  }
});

it("keeps AccessAuth local=false when a remote Access Token arrives over 127.0.0.1 loopback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-auth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const tokens = new AccessTokenStore(data, { token: "local-secret-token" });
  const remoteSecret = tokens.current().secret;
  const auth = new AccessAuth(tokens, new RequestTrust(undefined), new CredentialConnections());

  const server = createServer((req, res) => {
    void (async () => {
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";
      const admission = await auth.gate(req, res, pathname);
      if (admission.handled) return;
      res.writeHead(200).end("ok");
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const port = (server.address() as AddressInfo).port;

  const remoteRes = await fetch(`http://127.0.0.1:${String(port)}/api/auth/status`, {
    headers: { authorization: `Bearer ${remoteSecret}` },
  });
  assert.equal(remoteRes.status, 200);
  assert.deepEqual(await remoteRes.json(), { authenticated: true, local: false });

  const localRes = await fetch(`http://127.0.0.1:${String(port)}/api/auth/status`, {
    headers: { authorization: "Bearer local-secret-token" },
  });
  assert.equal(localRes.status, 200);
  assert.deepEqual(await localRes.json(), { authenticated: true, local: true });
});

it("allows managed SSH loopback port directly while still blocking all other loopback targets and ordinary peers", async (t) => {
  const remotePeer = await startFakePeerHttpServer(t, {
    token: "ssh-peer-secret",
    nodeId: "node-ssh-1",
    hostname: "gpu-remote",
  });

  // 1. peerOutboundFetch with managedLoopbackPort allows ONLY http://127.0.0.1:<livePort>.
  const allowed = await peerOutboundFetch(
    `http://127.0.0.1:${String(remotePeer.port)}/api/peer/v1/manifest`,
    {
      headers: { authorization: "Bearer ssh-peer-secret" },
      allowLoopback: false,
      managedLoopbackPort: () => remotePeer.port,
    },
  );
  assert.equal(allowed.status, 200);

  // Different loopback port or hostname must still be rejected by SSRF policy.
  const otherPort = remotePeer.port === 65534 ? 65533 : remotePeer.port + 1;
  await assert.rejects(
    () =>
      peerOutboundFetch(`http://127.0.0.1:${String(otherPort)}/api/peer/v1/manifest`, {
        allowLoopback: false,
        managedLoopbackPort: () => remotePeer.port,
      }),
    PeerHostPolicyError,
  );
  await assert.rejects(
    () =>
      peerOutboundFetch(`http://localhost:${String(remotePeer.port)}/api/peer/v1/manifest`, {
        allowLoopback: false,
        managedLoopbackPort: () => remotePeer.port,
      }),
    PeerHostPolicyError,
  );

  // 2. Full PeerHostManager with allowLoopback: false (production default).
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-mgr-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const spawnedTunnelChildren: ChildProcess[] = [];
  const fakeSpawn: SshSpawnFn = (_cmd, _args) => {
    const child = createFakeChild(() => {
      // Stays alive until terminated on remove/close.
    });
    spawnedTunnelChildren.push(child);
    return child;
  };

  let createdKeyPath: string | undefined;
  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-node",
    sshRuntime: {
      spawnImpl: fakeSpawn,
      allocatePortImpl: async () => remotePeer.port,
      waitForReadyImpl: async () => true,
      handshakeImpl: async () => ({
        ok: true,
        latencyMs: 12,
        handshake: {
          port: 4400,
          token: "ssh-peer-secret",
          nodeId: "node-ssh-1",
          version: "0.33.0",
          platform: "linux",
          hostname: "gpu-remote",
        },
      }),
      installKeyImpl: async (_config, opts) => {
        mkdirSync(opts.keysDir, { recursive: true, mode: 0o700 });
        const keyPath = join(opts.keysDir, opts.peerId);
        writeFileSync(keyPath, "FAKE-PRIVATE-KEY", { mode: 0o600 });
        writeFileSync(`${keyPath}.pub`, "ssh-ed25519 AAAA fake-key\n");
        createdKeyPath = keyPath;
        return { keyPath };
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  const localAuth = { local: true, credential: "local", release() {} };
  const remoteAuth = { local: false, credential: "remote-token-id", release() {} };

  // Unauthenticated callers cannot invoke any of the 5 SSH management RPCs.
  for (const method of [
    c.REMOTE_PEERS_METHODS.listSshConfigHosts,
    c.REMOTE_PEERS_METHODS.testSsh,
    c.REMOTE_PEERS_METHODS.addSsh,
    c.REMOTE_PEERS_METHODS.installSsh,
    c.REMOTE_PEERS_METHODS.respondSshAuth,
  ]) {
    const denied = await rpc.dispatch(method, { args: {} });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error.code, "auth/required");
  }
  // Authenticated remote sessions (e.g. mobile Web UI) can invoke SSH management RPCs.
  const remoteConfigHosts = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.listSshConfigHosts,
    { args: {} },
    remoteAuth,
  );
  assert.equal(remoteConfigHosts.ok, true);

  // Ordinary HTTP add and introducePeer MUST still reject loopback addresses!
  const httpLoopbackAdd = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.add,
    { args: { origin: remotePeer.origin, token: "ssh-peer-secret" } },
    localAuth,
  );
  assert.equal(httpLoopbackAdd.ok, false);
  await assert.rejects(
    () => manager.introducePeer({ origin: remotePeer.origin, token: "ssh-peer-secret" }),
    /Loopback peer addresses are not allowed/u,
  );

  // addSsh succeeds over the managed tunnel with allowLoopback: false and NEVER persists password!
  const secretPassword = "super-secret-ssh-password-never-persist";
  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    {
      args: {
        host: "gpu.internal",
        user: "mlops",
        port: 2222,
        authMode: "password",
        password: secretPassword,
        installAuthorizedKey: true,
      },
    },
    localAuth,
  );
  assert.equal(added.ok, true, JSON.stringify(added));
  const peer = (added.ok ? (added.value as { peer: c.RemotePeerSummary }).peer : undefined)!;
  assert.equal(peer.transportKind, "ssh");
  assert.equal(peer.encrypted, true);
  assert.equal(peer.origin, "ssh://mlops@gpu.internal:2222");
  assert.deepEqual(peer.ssh, {
    host: "gpu.internal",
    port: 2222,
    user: "mlops",
    authMode: "auto",
    keyInstalled: true,
  });

  // Verify zero password persistence and logical origin on disk (never 127.0.0.1).
  const persistedRaw = readFileSync(data.path("remote-peers-v1.json"), "utf8");
  assert.equal(persistedRaw.includes(secretPassword), false);
  assert.equal(persistedRaw.includes("127.0.0.1"), false);
  assert.equal(persistedRaw.includes("ssh://mlops@gpu.internal:2222"), true);
  assert.ok(createdKeyPath && existsSync(createdKeyPath));

  // Removing the SSH peer terminates the tunnel process and removes dedicated key files.
  const removed = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.remove,
    { args: { peerId: peer.peerId } },
    localAuth,
  );
  assert.equal(removed.ok, true);
  assert.equal(spawnedTunnelChildren.length, 1);
  assert.equal(spawnedTunnelChildren[0]?.killed, true);
  assert.equal(existsSync(createdKeyPath!), false);
  assert.equal(existsSync(`${createdKeyPath!}.pub`), false);
});

it("transitions persisted password-only SSH peer to auth-error on background reconnect without spamming prompts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-bg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const now = new Date().toISOString();
  store.save([
    {
      peerId: "ssh-peer-bg",
      name: "gpu-bg",
      origin: "ssh://alice@gpu.internal:22",
      token: "stale-token",
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "gpu.internal", user: "alice", port: 22, authMode: "password" },
      createdAt: now,
      updatedAt: now,
    },
  ]);

  let handshakeCalls = 0;
  let interactiveCalls = 0;
  const events = new EventHub(root);
  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    sshRuntime: {
      handshakeImpl: async (_config, opts) => {
        handshakeCalls += 1;
        if (opts?.interactive) interactiveCalls += 1;
        return {
          ok: false,
          codexhostInstalled: false,
          errorCode: "remote/auth-error",
          error: "SSH authentication required; reconnect manually",
          latencyMs: 5,
        };
      },
    },
  });
  t.after(() => manager.close());

  await manager.waitForInitialConnection("remote-peer:ssh-peer-bg");
  await new Promise((r) => setTimeout(r, 150));

  const client = manager.client("remote-peer:ssh-peer-bg");
  assert.equal(client?.state, "auth-error");
  assert.equal(interactiveCalls, 0);
  assert.equal(handshakeCalls, 1);
});

it("reuses the interactively confirmed password across addSsh handshake and tunnel open without prompting twice", async (t) => {
  const remotePeer = await startFakePeerHttpServer(t, {
    token: "ssh-peer-reused-pw-token",
    nodeId: "node-ssh-reused-pw",
    hostname: "gpu-pw-reuse",
  });

  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-pw-reuse-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const prompts: c.RemotePeerSshAuthPrompt[] = [];
  events.handler(
    {},
    {
      id: "remote-ui-pw-reuse",
      local: false,
      closed: false,
      push(value) {
        const frame = value as { type?: string; event?: string; args?: unknown[] };
        if (frame.type === "emit" && frame.event === c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT) {
          const prompt = c.remotePeerSshAuthPromptSchema.parse(frame.args?.[0]);
          prompts.push(prompt);
          queueMicrotask(() => {
            void rpc.dispatch(
              c.REMOTE_PEERS_METHODS.respondSshAuth,
              {
                args: {
                  promptId: prompt.promptId,
                  sessionId: prompt.sessionId,
                  response: "correct-secret-pw",
                },
              },
              localAuth,
            );
          });
        }
      },
      end() {},
      fail() {},
      onClose() {},
    },
  );

  const askpassPost = async (env: NodeJS.ProcessEnv | undefined, promptText: string) => {
    const res = await fetch(env!.CODEXHOST_SSH_ASKPASS_URL!, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env!.CODEXHOST_SSH_ASKPASS_TOKEN!}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: promptText }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; response: string };
    assert.equal(body.ok, true);
    return body.response;
  };

  let tunnelPasswordReceived: string | undefined;
  const fakeSpawn: SshSpawnFn = (_cmd, args, options) => {
    const isTunnel = args.includes("-N");
    return createFakeChild((child) => {
      void (async () => {
        if (!isTunnel) {
          // 1st attempt consumes wrong initial password; 2nd prompts UI and gets corrected password.
          const first = await askpassPost(options.env, "root@gpu-pw-reuse's password:");
          assert.equal(first, "wrong-initial-pw");
          const second = await askpassPost(options.env, "root@gpu-pw-reuse's password:");
          assert.equal(second, "correct-secret-pw");
          child.stdout.end(
            `${SSH_HANDSHAKE_MARKER}${JSON.stringify({
              port: remotePeer.port,
              token: "ssh-peer-reused-pw-token",
              nodeId: "node-ssh-reused-pw",
              version: "0.33.0",
              platform: "linux",
              hostname: "gpu-pw-reuse",
            })}\n`,
          );
          child.stderr.end();
          child.exitCode = 0;
          child.emit("close", 0, null);
        } else {
          // Tunnel open must immediately receive the corrected password without emitting a second UI prompt.
          tunnelPasswordReceived = await askpassPost(options.env, "root@gpu-pw-reuse's password:");
        }
      })();
    });
  };

  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-pw-reuse",
    sshRuntime: {
      spawnImpl: fakeSpawn,
      allocatePortImpl: async () => remotePeer.port,
      waitForReadyImpl: async () => {
        for (let i = 0; i < 50 && tunnelPasswordReceived === undefined; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        return tunnelPasswordReceived === "correct-secret-pw";
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  const localAuth = { local: true, credential: "local", release() {} };
  const added = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    {
      args: {
        host: "gpu-pw-reuse.internal",
        user: "root",
        authMode: "password",
        password: "wrong-initial-pw",
        installAuthorizedKey: false,
        sessionId: "sess-pw-reuse",
      },
    },
    localAuth,
  );
  assert.equal(added.ok, true, JSON.stringify(added));
  assert.equal(prompts.length, 1);
  assert.equal(tunnelPasswordReceived, "correct-secret-pw");
  const persisted = readFileSync(data.path("remote-peers-v1.json"), "utf8");
  assert.equal(persisted.includes("wrong-initial-pw"), false);
  assert.equal(persisted.includes("correct-secret-pw"), false);
});

it("allows adding multiple distinct SSH peers while rejecting duplicate SSH origins", async (t) => {
  const peerA = await startFakePeerHttpServer(t, {
    token: "ssh-tok-a",
    nodeId: "node-ssh-multi-a",
    hostname: "gpu-a",
  });
  const peerB = await startFakePeerHttpServer(t, {
    token: "ssh-tok-b",
    nodeId: "node-ssh-multi-b",
    hostname: "gpu-b",
  });

  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-multi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const portQueue = [peerA.port, peerB.port];
  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-multi",
    sshRuntime: {
      spawnImpl: () => createFakeChild(() => {}),
      allocatePortImpl: async () => portQueue.shift() ?? peerA.port,
      waitForReadyImpl: async () => true,
      handshakeImpl: async (cfg) => {
        const isA = cfg.host.toLowerCase() === "host-a.internal";
        return {
          ok: true,
          latencyMs: 10,
          handshake: {
            port: isA ? peerA.port : peerB.port,
            token: isA ? "ssh-tok-a" : "ssh-tok-b",
            nodeId: isA ? "node-ssh-multi-a" : "node-ssh-multi-b",
            version: "0.33.0",
            platform: "linux",
            hostname: isA ? "gpu-a" : "gpu-b",
          },
        };
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  const localAuth = { local: true, credential: "local", release() {} };

  const first = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    { args: { host: "host-a.internal", user: "alice", port: 22, authMode: "auto" } },
    localAuth,
  );
  assert.equal(first.ok, true, JSON.stringify(first));

  const second = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    { args: { host: "host-b.internal", user: "alice", port: 22, authMode: "auto" } },
    localAuth,
  );
  assert.equal(second.ok, true, JSON.stringify(second));

  const dup = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.addSsh,
    { args: { host: "HOST-A.internal", user: "alice", port: 22, authMode: "auto" } },
    localAuth,
  );
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.error.code, "remote/duplicate-peer");
  }
});

it("hardens OpenSSH args against config forwardings/multiplexing and preserves interactive 2FA in key mode", () => {
  const execArgs = buildSshBaseArgs(
    { host: "gpu.internal", authMode: "key", identityFile: "~/.ssh/id_ed25519" },
    { interactive: true, homeDir: "/home/alice" },
  );
  assert.ok(execArgs.includes("ClearAllForwardings=yes"));
  assert.ok(execArgs.includes("ControlMaster=no"));
  assert.ok(execArgs.includes("ControlPath=none"));
  assert.ok(execArgs.includes("ControlPersist=no"));
  assert.ok(execArgs.includes("ForwardAgent=no"));
  assert.ok(execArgs.includes("ForwardX11=no"));
  assert.ok(execArgs.includes("PermitLocalCommand=no"));
  assert.ok(execArgs.includes("GatewayPorts=no"));
  assert.ok(execArgs.includes("PubkeyAuthentication=yes"));
  assert.ok(execArgs.includes("PasswordAuthentication=no"));
  // Interactive key mode must NOT disable KbdInteractiveAuthentication so publickey+2FA works.
  assert.equal(execArgs.includes("KbdInteractiveAuthentication=no"), false);

  const bgKeyArgs = buildSshBaseArgs(
    { host: "gpu.internal", authMode: "key" },
    { interactive: false },
  );
  assert.ok(bgKeyArgs.includes("KbdInteractiveAuthentication=no"));
  assert.ok(bgKeyArgs.includes("BatchMode=yes"));

  const tunnelArgs = buildSshBaseArgs(
    { host: "gpu.internal", authMode: "auto" },
    { interactive: true, clearAllForwardings: false },
  );
  assert.ok(tunnelArgs.includes("ClearAllForwardings=no"));
  assert.ok(tunnelArgs.includes("ControlMaster=no"));
  assert.ok(tunnelArgs.includes("ControlPath=none"));
});

it("refuses to treat a port-stolen TCP listener as ready and retries until ssh confirms its own local bind", async (t) => {
  // Occupy port1 with a rogue listener to simulate a local port-hijacking race.
  const rogue = createServer((_req, res) => res.writeHead(200).end("rogue"));
  await new Promise<void>((resolve) => rogue.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => rogue.close(() => resolve())));
  const stolenPort = (rogue.address() as AddressInfo).port;

  // Bind port2 as a real listener that our fake ssh will claim via OpenSSH verbose stderr.
  const legit = createServer((_req, res) => res.writeHead(200).end("legit"));
  await new Promise<void>((resolve) => legit.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => legit.close(() => resolve())));
  const legitPort = (legit.address() as AddressInfo).port;

  const events = new EventHub("tunnel-bind-race");
  const askpass = new SshAskpassBroker(events);
  t.after(() => askpass.close());

  const ports = [stolenPort, legitPort];
  let attempt = 0;
  const tunnel = new SshTunnel({
    peerId: "peer-bind-race",
    config: { host: "gpu.internal", authMode: "auto" },
    askpass,
    allocatePortImpl: async () => ports.shift() ?? legitPort,
    spawnImpl: (_cmd, args) => {
      attempt += 1;
      assert.ok(args.includes("-v"));
      assert.ok(args.includes("ClearAllForwardings=no"));
      if (attempt === 1) {
        return createFakeChild((child) => {
          setTimeout(() => {
            child.stderr.write("debug1: Connecting to gpu.internal\n");
            child.stderr.write(`bind [127.0.0.1]:${String(stolenPort)}: Address already in use\n`);
            child.stderr.end("Error: remote port forwarding failed / cannot listen to port\n");
            child.exitCode = 255;
            child.emit("close", 255, null);
          }, 120);
        });
      }
      return createFakeChild((child) => {
        child.stderr.write(
          `debug1: Local forwarding listening on 127.0.0.1 port ${String(legitPort)}.\n`,
        );
      });
    },
  });
  t.after(() => tunnel.close());

  const boundPort = await tunnel.open({ remotePort: 4400, interactive: false });
  assert.equal(boundPort, legitPort);
  assert.equal(attempt, 2);
});

it("aborts in-flight SSH reconnect on remove and never writes the deleted peer back to disk", async (t) => {
  const remotePeer = await startFakePeerHttpServer(t, {
    token: "ssh-tok-initial",
    nodeId: "node-ssh-race",
    hostname: "gpu-race",
  });

  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-remove-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const now = new Date().toISOString();
  store.save([
    {
      peerId: "peer-remove-race",
      name: "gpu-race",
      origin: "ssh://alice@gpu-race.internal:22",
      token: "ssh-tok-initial",
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "gpu-race.internal", user: "alice", port: 22, authMode: "password" },
      createdAt: now,
      updatedAt: now,
    },
  ]);

  let releaseHandshake!: () => void;
  const handshakeStarted = new Promise<void>((resolve) => {
    releaseHandshake = resolve;
  });
  let finishHandshake!: () => void;
  const handshakeGate = new Promise<void>((resolve) => {
    finishHandshake = resolve;
  });
  let reconnectSignalAborted = false;

  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-race",
    sshRuntime: {
      spawnImpl: () => createFakeChild(() => {}),
      allocatePortImpl: async () => remotePeer.port,
      waitForReadyImpl: async () => true,
      handshakeImpl: async (_cfg, opts) => {
        if (!opts?.interactive) {
          return {
            ok: false,
            codexhostInstalled: false,
            errorCode: "remote/auth-error",
            error: "Manual reconnect required",
            latencyMs: 5,
          };
        }
        opts.signal?.addEventListener("abort", () => {
          reconnectSignalAborted = true;
        });
        releaseHandshake();
        await handshakeGate;
        return {
          ok: true,
          latencyMs: 15,
          handshake: {
            port: remotePeer.port,
            token: "ssh-tok-rotated-after-remove",
            nodeId: "node-ssh-race",
            version: "0.33.0",
            platform: "linux",
            hostname: "gpu-race",
          },
        };
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  await manager.waitForInitialConnection("remote-peer:peer-remove-race");

  const localAuth = { local: true, credential: "local", release() {} };
  const reconnectPromise = rpc.dispatch(
    c.REMOTE_PEERS_METHODS.reconnect,
    { args: { peerId: "peer-remove-race" } },
    localAuth,
  );
  await handshakeStarted;

  const removed = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.remove,
    { args: { peerId: "peer-remove-race" } },
    localAuth,
  );
  assert.equal(removed.ok, true);
  assert.equal(reconnectSignalAborted, true);

  finishHandshake();
  const reconnectResult = await reconnectPromise;
  assert.equal(reconnectResult.ok, false);

  const persistedAfter = store.load();
  assert.equal(persistedAfter.length, 0);
  const rawAfter = readFileSync(data.path("remote-peers-v1.json"), "utf8");
  assert.equal(rawAfter.includes("ssh-tok-rotated-after-remove"), false);
});

it("keeps active SSH peer credentials untouched when candidate reconnect fails probe after handshake", async (t) => {
  const remotePeer = await startFakePeerHttpServer(t, {
    token: "ssh-tok-original",
    nodeId: "node-ssh-original",
    hostname: "gpu-stable",
  });

  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-reconnect-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const store = new PeerHostStore(data);
  const events = new EventHub(root);
  const rpc = new RpcRegistry();

  const now = new Date().toISOString();
  store.save([
    {
      peerId: "peer-stage-only",
      nodeId: "node-ssh-original",
      name: "gpu-stable",
      origin: "ssh://alice@gpu-stable.internal:22",
      token: "ssh-tok-original",
      enabled: true,
      transportKind: "ssh",
      ssh: { host: "gpu-stable.internal", user: "alice", port: 22, authMode: "password" },
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const manager = new PeerHostManager(store, async () => [], events, {
    allowLoopback: false,
    localNodeId: "local-hub-stage",
    sshRuntime: {
      spawnImpl: () => createFakeChild(() => {}),
      allocatePortImpl: async () => remotePeer.port,
      waitForReadyImpl: async () => true,
      handshakeImpl: async (_cfg, opts) => {
        if (!opts?.interactive) {
          return {
            ok: false,
            codexhostInstalled: false,
            errorCode: "remote/auth-error",
            error: "Manual reconnect required",
            latencyMs: 5,
          };
        }
        // Return a candidate token/nodeId that the remote manifest endpoint rejects with 401.
        return {
          ok: true,
          latencyMs: 12,
          handshake: {
            port: remotePeer.port,
            token: "ssh-tok-unverified-candidate",
            nodeId: "node-ssh-candidate",
            version: "0.33.0",
            platform: "linux",
            hostname: "gpu-stable",
          },
        };
      },
    },
  });
  t.after(() => manager.close());
  manager.register(rpc);

  await manager.waitForInitialConnection("remote-peer:peer-stage-only");

  const localAuth = { local: true, credential: "local", release() {} };
  const reconnectResult = await rpc.dispatch(
    c.REMOTE_PEERS_METHODS.reconnect,
    { args: { peerId: "peer-stage-only" } },
    localAuth,
  );
  assert.equal(reconnectResult.ok, false);

  const persisted = store.load();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.token, "ssh-tok-original");
  assert.equal(persisted[0]?.nodeId, "node-ssh-original");
  assert.equal(manager.client("remote-peer:peer-stage-only")?.record.token, "ssh-tok-original");
  assert.equal(manager.client("remote-peer:peer-stage-only")?.record.nodeId, "node-ssh-original");

  const verboseFailure = classifySshExecFailure({
    stdout: "",
    stderr:
      "OpenSSH_9.9p2, LibreSSL 3.3.6\ndebug1: Reading configuration data\nssh: connect to host gpu-stable.internal port 22: Connection refused\n",
    code: 255,
    signal: null,
    timedOut: false,
  });
  assert.equal(verboseFailure.errorCode, "remote/ssh-unreachable");
  assert.match(verboseFailure.error, /Connection refused/u);
  assert.doesNotMatch(verboseFailure.error, /^OpenSSH_/u);

  const unsupportedNodeFailure = classifySshExecFailure({
    stdout: "__CODEXHOST_SSH_NODE_UNSUPPORTED__=18.19.1\n",
    stderr: "",
    code: 1,
    signal: null,
    timedOut: false,
  });
  assert.equal(unsupportedNodeFailure.errorCode, "remote/ssh-failed");
  assert.match(unsupportedNodeFailure.error, /Node\.js 18\.19\.1 is not supported/u);
});

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

it(
  "selects compatible nvm Node without mutating PATH during SSH handshake and install",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-node-select-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const home = join(root, "home");
    const sysBin = join(root, "sysbin");
    const basePath = `${sysBin}:/usr/bin:/bin`;

    // Isolate OS detection from the host machine so macOS /Applications never leaks into the test.
    writeExecutable(join(sysBin, "uname"), '#!/bin/sh\necho "Linux"\n');
    // Old system node + npm on PATH (simulating Ubuntu /usr/bin/node v18.19.1)
    writeExecutable(
      join(sysBin, "node"),
      '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v18.19.1"; exit 0; fi\necho "OLD_NODE_INVOKED" >&2\nexit 1\n',
    );
    writeExecutable(join(sysBin, "npm"), '#!/bin/sh\necho "OLD_NPM_INVOKED" >&2\nexit 1\n');
    // Global codexhost JS entrypoint whose shebang uses `#!/usr/bin/env node`
    writeExecutable(join(sysBin, "codexhost"), "#!/usr/bin/env node\n// stub entrypoint\n");

    // nvm versions: v18.20.0 (too old), v22.22.3 (default), v23.5.0 (excluded), v24.2.0 (higher)
    const mkFakeNode = (ver: string, tag: string) =>
      [
        "#!/bin/sh",
        'if [ "$1" = "-v" ]; then echo "' + ver + '"; exit 0; fi',
        'script="$1"; shift',
        'if [ "$1" = "--version" ]; then echo "0.33.0-' + tag + '"; exit 0; fi',
        'printf "INTERPRETER=' +
          tag +
          '\\nSCRIPT=%s\\nARGS=%s\\nPATH=%s\\n" "$script" "$*" "$PATH"',
      ].join("\n") + "\n";

    writeExecutable(
      join(home, ".nvm/versions/node/v18.20.0/bin/node"),
      mkFakeNode("v18.20.0", "18"),
    );
    writeExecutable(
      join(home, ".nvm/versions/node/v22.22.3/bin/node"),
      mkFakeNode("v22.22.3", "22"),
    );
    writeExecutable(join(home, ".nvm/versions/node/v23.5.0/bin/node"), mkFakeNode("v23.5.0", "23"));
    writeExecutable(join(home, ".nvm/versions/node/v24.2.0/bin/node"), mkFakeNode("v24.2.0", "24"));

    // 1. Respect nvm default alias (`22` -> v22.22.3) and preserve PATH unchanged.
    mkdirSync(join(home, ".nvm/alias"), { recursive: true });
    writeFileSync(join(home, ".nvm/alias/default"), "22\n", "utf8");

    const handshakeCmd = buildRemoteHandshakeCommand("/srv/codex data");
    const hsRun = spawnSync("/bin/sh", ["-c", handshakeCmd], {
      env: { HOME: home, PATH: basePath },
      encoding: "utf8",
    });
    assert.equal(hsRun.status, 0, hsRun.stderr);
    assert.match(hsRun.stdout, /INTERPRETER=22/u);
    assert.match(
      hsRun.stdout,
      new RegExp(
        `SCRIPT=${join(sysBin, "codexhost").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
        "u",
      ),
    );
    assert.match(hsRun.stdout, /ARGS=web ssh-handshake --json --data \/srv\/codex data/u);
    assert.match(
      hsRun.stdout,
      new RegExp(`PATH=${basePath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\n`, "u"),
    );

    // 2. Without nvm default alias, skip 18.x and 23.x and pick highest compatible (24.2.0) for legacy handshake.
    rmSync(join(home, ".nvm/alias/default"));
    const hsRun24 = spawnSync("/bin/sh", ["-c", handshakeCmd], {
      env: { HOME: home, PATH: basePath },
      encoding: "utf8",
    });
    assert.equal(hsRun24.status, 0, hsRun24.stderr);
    assert.match(hsRun24.stdout, /INTERPRETER=24/u);

    // 3. SSH remote install downloads our verified self-hosted Linux installer (never npm @codexhost/cli).
    const stubBin = join(root, "stub-bin");
    mkdirSync(stubBin, { recursive: true });
    writeExecutable(join(stubBin, "uname"), '#!/bin/sh\necho "Linux"\n');
    writeExecutable(
      join(stubBin, "curl"),
      [
        "#!/bin/sh",
        'out=""',
        'url=""',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    -o|--output) out="$2"; shift 2 ;;',
        "    -*) shift ;;",
        '    *) url="$1"; shift ;;',
        "  esac",
        "done",
        'printf "%s\\n" "$url" >> "$HOME/curl-urls.log"',
        "cat <<'EOF' > \"${out:-/dev/stdout}\"",
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'mkdir -p "$HOME/.local/bin"',
        'ver="1.0.0"',
        'if [ "${1:-}" = "--version" ] && [ -n "${2:-}" ]; then ver="$2"; fi',
        'cat > "$HOME/.local/bin/codexhost" <<BIN',
        "#!/bin/sh",
        'if [ "\\$1" = "--version" ]; then echo "$ver"; exit 0; fi',
        'if [ "${BROKEN_REMOTE_BIN:-0}" = "1" ]; then echo "codexhost: broken native launcher" >&2; exit 1; fi',
        "exit 0",
        "BIN",
        'chmod +x "$HOME/.local/bin/codexhost"',
        "EOF",
      ].join("\n") + "\n",
    );

    const installCmd = buildRemoteInstallCommand("1.0.0");
    assert.ok(!installCmd.includes("@codexhost/cli"));
    assert.ok(!installCmd.includes("npm install"));
    const installRun = spawnSync("/bin/sh", ["-c", installCmd], {
      env: { HOME: home, PATH: `${stubBin}:${basePath}` },
      encoding: "utf8",
    });
    assert.equal(installRun.status, 0, installRun.stderr);
    assert.match(installRun.stdout, /__CODEXHOST_SSH_INSTALLED_VERSION__=1\.0\.0/u);
    assert.equal(
      readFileSync(join(home, "curl-urls.log"), "utf8").trim(),
      "https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-linux.sh",
    );

    // 4. Do not swallow post-install native launcher failure even if `--version` exits 0.
    const brokenInstallRun = spawnSync("/bin/sh", ["-c", installCmd], {
      env: { HOME: home, PATH: `${stubBin}:${basePath}`, BROKEN_REMOTE_BIN: "1" },
      encoding: "utf8",
    });
    assert.notEqual(brokenInstallRun.status, 0);
    assert.match(brokenInstallRun.stderr, /broken native launcher/u);
    assert.doesNotMatch(brokenInstallRun.stdout, /__CODEXHOST_SSH_INSTALLED_VERSION__/u);
  },
);

it("surfaces unsupported remote Node version from installRemoteCodexhost", async (t) => {
  const events = new EventHub("ssh-install-node-unsupported");
  const askpass = new SshAskpassBroker(events);
  t.after(() => askpass.close());

  const result = await installRemoteCodexhost(
    { host: "old-node.internal", authMode: "auto" },
    {
      askpass,
      spawnImpl: () =>
        createFakeChild((child) => {
          child.stdout.end("__CODEXHOST_SSH_NODE_UNSUPPORTED__=18.19.1\n");
          child.stderr.end();
          child.exitCode = 1;
          child.emit("close", 1, null);
        }),
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /Node\.js 18\.19\.1 is not supported/u);
});

it(
  "runs native non-Node codexhost directly without requiring compatible Node",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-native-bin-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const home = join(root, "home");
    const sysBin = join(root, "sysbin");
    writeExecutable(join(sysBin, "uname"), '#!/bin/sh\necho "Linux"\n');
    writeExecutable(join(sysBin, "codexhost"), '#!/bin/sh\nprintf "NATIVE_ARGS=%s\\n" "$*"\n');

    const handshakeCmd = buildRemoteHandshakeCommand();
    const run = spawnSync("/bin/sh", ["-c", handshakeCmd], {
      env: { HOME: home, PATH: `${sysBin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /NATIVE_ARGS=web ssh-handshake --json/u);
  },
);

it(
  "aborts SSH install/upgrade immediately on curl exit 22 or version mismatch without reporting stale 0.44.1",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-install-failclosed-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    for (const osName of ["Linux", "Darwin"] as const) {
      const caseRoot = join(root, osName.toLowerCase());
      const home = join(caseRoot, "home");
      const stubBin = join(caseRoot, "bin");
      const appsDir = join(caseRoot, "Applications");
      mkdirSync(home, { recursive: true });
      mkdirSync(stubBin, { recursive: true });
      mkdirSync(appsDir, { recursive: true });

      writeExecutable(join(stubBin, "uname"), `#!/bin/sh\necho "${osName}"\n`);

      // Pre-install a stale 0.44.1 binary in the isolated install location to prove a failed
      // download or no-op installer can NEVER report the stale binary as a successful 1.0.0 install.
      const expectedBin =
        osName === "Linux"
          ? join(home, ".local/bin/codexhost")
          : join(appsDir, "codexhost.app/Contents/MacOS/codexhost");
      writeExecutable(
        expectedBin,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.44.1"; exit 0; fi\nexit 0\n',
      );

      // 1. Simulated curl HTTP error (exit 22): must abort with exit 22 and no installed marker.
      writeExecutable(
        join(stubBin, "curl"),
        '#!/bin/sh\necho "curl: (22) The requested URL returned error: 404" >&2\nexit 22\n',
      );
      const env = {
        HOME: home,
        TMPDIR: caseRoot,
        PATH: `${stubBin}:/usr/bin:/bin`,
        ...(osName === "Darwin" ? { CODEXHOST_INSTALL_DIR: appsDir } : {}),
      };
      const installCmd = buildRemoteInstallCommand("1.0.0");
      const failInstall = spawnSync("/bin/sh", ["-c", installCmd], { env, encoding: "utf8" });
      assert.equal(failInstall.status, 22, `${osName} install stderr: ${failInstall.stderr}`);
      assert.doesNotMatch(failInstall.stdout, /__CODEXHOST_SSH_INSTALLED_VERSION__/u);

      const upgradeCmd = buildRemoteUpgradeCommand("1.0.0");
      const failUpgrade = spawnSync("/bin/sh", ["-c", upgradeCmd], { env, encoding: "utf8" });
      assert.equal(failUpgrade.status, 22, `${osName} upgrade stderr: ${failUpgrade.stderr}`);
      assert.doesNotMatch(failUpgrade.stdout, /__CODEXHOST_SSH_INSTALLED_VERSION__/u);
      assert.doesNotMatch(failUpgrade.stdout, /__CODEXHOST_SSH_UPGRADE_RESTARTED__/u);

      // 2. No-op installer leaving stale 0.44.1 on disk when 1.0.0 was requested: must fail version check.
      writeExecutable(
        join(stubBin, "curl"),
        [
          "#!/bin/sh",
          'out=""',
          'while [ "$#" -gt 0 ]; do case "$1" in -o|--output) out="$2"; shift 2 ;; *) shift ;; esac; done',
          'printf "#!/usr/bin/env bash\\nexit 0\\n" > "$out"',
        ].join("\n") + "\n",
      );
      const mismatchInstall = spawnSync("/bin/sh", ["-c", installCmd], { env, encoding: "utf8" });
      assert.notEqual(mismatchInstall.status, 0, `${osName} must reject version mismatch`);
      assert.match(mismatchInstall.stderr, /does not match requested version \(1\.0\.0\)/u);
      assert.doesNotMatch(mismatchInstall.stdout, /__CODEXHOST_SSH_INSTALLED_VERSION__/u);

      // 3. Isolated successful install writing requested 1.0.0 into temp install dir succeeds cleanly.
      writeExecutable(
        join(stubBin, "curl"),
        [
          "#!/bin/sh",
          'out=""',
          'while [ "$#" -gt 0 ]; do case "$1" in -o|--output) out="$2"; shift 2 ;; *) shift ;; esac; done',
          "cat <<'EOF' > \"$out\"",
          "#!/usr/bin/env bash",
          "set -euo pipefail",
          `target="${expectedBin}"`,
          'mkdir -p "$(dirname "$target")"',
          "cat > \"$target\" <<'BIN'",
          "#!/bin/sh",
          'if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi',
          "exit 0",
          "BIN",
          'chmod +x "$target"',
          "EOF",
        ].join("\n") + "\n",
      );
      const okInstall = spawnSync("/bin/sh", ["-c", installCmd], { env, encoding: "utf8" });
      assert.equal(okInstall.status, 0, `${osName} ok install stderr: ${okInstall.stderr}`);
      assert.match(okInstall.stdout, /__CODEXHOST_SSH_INSTALLED_VERSION__=1\.0\.0/u);
    }
  },
);

it(
  "prefers self-hosted installer binary over older PATH and npm installations during SSH handshake",
  { skip: process.platform === "win32" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-handshake-precedence-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    // 1. Linux coexistence: old 0.44.1 in PATH and nvm/npm vs new 1.0.0 in ~/.local/bin/codexhost.
    const linuxRoot = join(root, "linux");
    const linuxHome = join(linuxRoot, "home");
    const linuxSysBin = join(linuxRoot, "sysbin");
    writeExecutable(join(linuxSysBin, "uname"), '#!/bin/sh\necho "Linux"\n');
    writeExecutable(join(linuxSysBin, "codexhost"), '#!/bin/sh\necho "SELECTED=old-path-0.44.1"\n');
    writeExecutable(
      join(linuxHome, ".nvm/versions/node/v24.2.0/bin/node"),
      '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v24.2.0"; exit 0; fi\necho "SELECTED=old-nvm-0.44.1"\n',
    );
    writeExecutable(
      join(linuxHome, ".nvm/versions/node/v24.2.0/bin/codexhost"),
      "#!/usr/bin/env node\n// old npm cli 0.44.1\n",
    );
    writeExecutable(
      join(linuxHome, ".local/bin/codexhost"),
      '#!/bin/sh\necho "SELECTED=self-hosted-linux-1.0.0"\n',
    );

    const handshakeCmd = buildRemoteHandshakeCommand();
    const linuxRun = spawnSync("/bin/sh", ["-c", handshakeCmd], {
      env: { HOME: linuxHome, PATH: `${linuxSysBin}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(linuxRun.status, 0, linuxRun.stderr);
    assert.equal(linuxRun.stdout.trim(), "SELECTED=self-hosted-linux-1.0.0");

    // 2. macOS coexistence (isolated via CODEXHOST_INSTALL_DIR, never touching /Applications):
    //    old 0.44.1 in PATH and nvm/npm vs new 1.0.0 in isolated codexhost.app.
    const macRoot = join(root, "darwin");
    const macHome = join(macRoot, "home");
    const macSysBin = join(macRoot, "sysbin");
    const macAppsDir = join(macRoot, "Applications");
    writeExecutable(join(macSysBin, "uname"), '#!/bin/sh\necho "Darwin"\n');
    writeExecutable(join(macSysBin, "codexhost"), '#!/bin/sh\necho "SELECTED=old-path-0.44.1"\n');
    writeExecutable(
      join(macHome, ".nvm/versions/node/v24.2.0/bin/node"),
      '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v24.2.0"; exit 0; fi\necho "SELECTED=old-nvm-0.44.1"\n',
    );
    writeExecutable(
      join(macHome, ".nvm/versions/node/v24.2.0/bin/codexhost"),
      "#!/usr/bin/env node\n// old npm cli 0.44.1\n",
    );
    writeExecutable(
      join(macAppsDir, "codexhost.app/Contents/MacOS/codexhost"),
      '#!/bin/sh\necho "SELECTED=self-hosted-macos-1.0.0"\n',
    );

    const macRun = spawnSync("/bin/sh", ["-c", handshakeCmd], {
      env: {
        HOME: macHome,
        CODEXHOST_INSTALL_DIR: macAppsDir,
        PATH: `${macSysBin}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });
    assert.equal(macRun.status, 0, macRun.stderr);
    assert.equal(macRun.stdout.trim(), "SELECTED=self-hosted-macos-1.0.0");
  },
);
