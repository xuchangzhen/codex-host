import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  REMOTE_PEERS_METHODS as methods,
  remotePeerListResultSchema,
} from "@codexhost/shared-contracts";
import { PeerHostStore, loadLocalHostDisplayName } from "../src/peer-host-store.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";

const AUTH_CTX = { local: true, credential: "local", release() {} };

it("persists local host display name, returns it in remote-peers/list, and resets to default", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-local-name-"));
  const data = new DataDir(root);
  const events = new EventHub(root);
  const manager = new PeerHostManager(new PeerHostStore(data), async () => [], events, {
    allowLoopback: true,
  });
  const rpc = new RpcRegistry();
  manager.register(rpc, { localHostname: "macbook-dev" });
  t.after(() => {
    manager.close();
    rmSync(root, { recursive: true, force: true });
  });

  const initial = await rpc.dispatch(methods.list, { args: {} }, AUTH_CTX);
  assert.equal(initial.ok, true);
  const parsedInitial = remotePeerListResultSchema.parse(initial.value);
  assert.equal(parsedInitial.localHostName, undefined);
  assert.equal(parsedInitial.localHostname, "macbook-dev");

  const setRes = await rpc.dispatch(
    methods.setLocalName,
    { args: { name: "  Studio Mac  " } },
    AUTH_CTX,
  );
  assert.equal(setRes.ok, true);
  assert.deepEqual(setRes.value, { localHostName: "Studio Mac" });
  assert.equal(loadLocalHostDisplayName(data), "Studio Mac");
  assert.equal(manager.localHostName(), "Studio Mac");

  const afterSet = await rpc.dispatch(methods.list, { args: {} }, AUTH_CTX);
  assert.equal(afterSet.ok, true);
  assert.equal(remotePeerListResultSchema.parse(afterSet.value).localHostName, "Studio Mac");

  // Persists across restart.
  const manager2 = new PeerHostManager(new PeerHostStore(data), async () => [], events, {
    allowLoopback: true,
  });
  t.after(() => manager2.close());
  assert.equal(manager2.localHostName(), "Studio Mac");

  // Blank or null clears custom name.
  const resetRes = await rpc.dispatch(methods.setLocalName, { args: { name: "   " } }, AUTH_CTX);
  assert.equal(resetRes.ok, true);
  assert.deepEqual(resetRes.value, { localHostName: null });
  assert.equal(loadLocalHostDisplayName(data), undefined);

  const afterReset = await rpc.dispatch(methods.list, { args: {} }, AUTH_CTX);
  assert.equal(afterReset.ok, true);
  assert.equal(remotePeerListResultSchema.parse(afterReset.value).localHostName, undefined);
});

it("forwards allowlisted Accounts & Quota RPCs to paired peer and blocks non-allowlisted methods", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-peer-accounts-"));
  const token = "peer-secret-token-for-accounts-test";
  const forwarded: Record<string, unknown>[] = [];
  const ws = new Workspaces(new DataDir(root), new EventHub(root));
  const peerRpc = new RpcRegistry();
  ws.register(peerRpc, new StreamRegistry());

  const peerServer = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.endsWith("/events")) {
      res.writeHead(200);
      res.write(
        `${JSON.stringify({ type: "hello", version: 1, cursor: { epoch: "ep1", sequence: 1 }, reset: true })}\n`,
      );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
    if (url.pathname.startsWith("/api/peer")) {
      const reply = await peerEndpoint(
        req.method ?? "GET",
        url,
        body,
        ws,
        peerRpc,
        "ep1",
        "1.0.3",
        {
          localHostName: "Peer Custom Name",
        },
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
      return;
    }
    forwarded.push(body);
    if (body.method === "codexhost/account/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          result: {
            phase: "ready",
            revision: 1,
            instanceId: "peer-1",
            currentAccountId: "acc-1",
            accounts: [
              {
                accountId: "acc-1",
                email: "peer@example.com",
                label: "peer@example.com",
                planType: "plus",
                current: true,
              },
            ],
          },
        }),
      );
      return;
    }
    if (body.method === "codexhost/harness/auth") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: -32089, message: "External client active" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result: { threads: [], ownership: [] } }));
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  const { port } = peerServer.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;

  const data = new DataDir(root);
  const manager = new PeerHostManager(new PeerHostStore(data), async () => [], new EventHub(root), {
    allowLoopback: true,
  });
  const rpc = new RpcRegistry();
  manager.register(rpc);
  t.after(() => {
    manager.close();
    peerServer.close();
    peerServer.closeAllConnections?.();
    rmSync(root, { recursive: true, force: true });
  });

  const addRes = await rpc.dispatch(
    methods.add,
    { args: { connectionUrl: `${origin}/#token=${token}` } },
    AUTH_CTX,
  );
  assert.equal(addRes.ok, true);
  const peer = (addRes.value as { peer: { peerId: string; name: string } }).peer;
  // Peer manifest advertises its custom localHostName as initial default name.
  assert.equal(peer.name, "Peer Custom Name");

  // Allowlisted account read succeeds.
  const listRes = await rpc.dispatch(
    methods.accounts,
    { args: { peerId: peer.peerId, method: "codexhost/account/list", params: {} } },
    AUTH_CTX,
  );
  assert.equal(listRes.ok, true);
  assert.equal(
    (listRes.value as { accounts: { email: string }[] }).accounts[0]?.email,
    "peer@example.com",
  );

  // Remote JSON-RPC hostCode (-32089) is preserved in error.data.hostCode.
  const conflictRes = await rpc.dispatch(
    methods.accounts,
    {
      args: {
        peerId: peer.peerId,
        method: "codexhost/harness/auth",
        params: { harnessId: "codex", action: "switchAccount", accountId: "acc-1" },
      },
    },
    AUTH_CTX,
  );
  assert.equal(conflictRes.ok, false);
  assert.equal((conflictRes.error.details as { hostCode?: number } | undefined)?.hostCode, -32089);

  // Non-allowlisted method is rejected before reaching the peer.
  const beforeCount = forwarded.length;
  const blockedRes = await rpc.dispatch(
    methods.accounts,
    { args: { peerId: peer.peerId, method: "codexhost/update/start", params: {} } },
    AUTH_CTX,
  );
  assert.equal(blockedRes.ok, false);
  assert.equal(forwarded.length, beforeCount);
});
