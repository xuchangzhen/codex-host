import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn,
}));
import { RuntimeMaintenance } from "../src/runtime-maintenance.js";
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  await Promise.all(directories.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function fixture(remote = false, updaterStartTimeoutMs?: number) {
  const root = await mkdtemp(path.join(tmpdir(), "codexhost-maintenance-"));
  directories.push(root);
  const pkg = path.join(root, "node_modules/@codexhost/cli-darwin-arm64");
  const runtimePath = path.join(pkg, "app/host-runtime.mjs");
  await Promise.all(
    ["app", "libexec", "../cli/bin"].map((dir) => mkdir(path.join(pkg, dir), { recursive: true })),
  );
  await writeFile(runtimePath, "// build one");
  await writeFile(path.join(pkg, "libexec/codexhost-updater"), "fixture");
  await writeFile(path.join(pkg, "../cli/bin/codexhost.js"), "fixture");
  const metadataPath = path.join(pkg, "app/codexhost-distribution.json");
  const metadata = (version: string) =>
    writeFile(
      metadataPath,
      JSON.stringify({ schemaVersion: 1, version, distribution: "npm", target: "macos-arm64" }),
    );
  await metadata("0.11.0");
  const control = new RuntimeMaintenance({
    runtimePath,
    remote,
    environment: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      CODEXHOST_DATA_DIR: path.join(root, "data"),
    },
    ...(updaterStartTimeoutMs === undefined ? {} : { updaterStartTimeoutMs }),
  });
  await control.status();
  return { control, root, runtimePath, metadata };
}
/** Stands in for the shell that starts the helper: echo $!, report status PID, then close. */
function helperStartedBy(statusPath: string, targetVersion: string, updaterPid: number) {
  const starter = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
  };
  starter.stdout = new EventEmitter();
  queueMicrotask(() => {
    starter.stdout.emit("data", `${updaterPid}\n`);
    void writeFile(
      statusPath,
      JSON.stringify({ phase: "installing", targetVersion, error: null, updaterPid }),
    ).then(() => {
      starter.emit("exit", 0);
      starter.emit("close", 0);
    });
  });
  return starter;
}
describe("runtime maintenance", () => {
  it("reads the workspace version for source launches without distribution metadata", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codexhost-source-"));
    directories.push(root);
    const runtimePath = path.join(root, "packages/host-runtime/dist/main.js");
    await mkdir(path.dirname(runtimePath), { recursive: true });
    await writeFile(runtimePath, "// source build");
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "codexhost", version: "0.11.0" }),
    );
    const control = new RuntimeMaintenance({
      runtimePath,
      remote: false,
      environment: { CODEXHOST_DATA_DIR: path.join(root, "data") },
    });
    expect(await control.status()).toMatchObject({
      runningVersion: "0.11.0-dev",
      installedVersion: "0.11.0-dev",
      restartRequired: false,
      updateSupported: false,
    });
    for (const [version, remote, expected] of [
      ["0.12.0", false, "0.12.0"],
      ["0.12.0", true, "0.12.0"],
      ["0.13.0-rc.1+test", false, "0.13.0-rc.1+test"],
      ["latest", false, null],
    ] as const) {
      const configured = new RuntimeMaintenance({
        runtimePath,
        remote,
        environment: {
          CODEXHOST_DATA_DIR: path.join(root, "data"),
          CODEXHOST_DEV_VERSION: version,
        },
      });
      const status = await configured.status();
      expect(status.runningVersion).toBe(expected);
      expect(status.installedVersion).toBe(expected);
      expect(status.updateSupported).toBe(false);
    }
  });
  it("ignores source version overrides in packaged installations", async () => {
    const f = await fixture();
    f.control.options.environment.CODEXHOST_DEV_VERSION = "0.12.0";
    expect((await f.control.status()).runningVersion).toBe("0.11.0");
  });
  it("drops a recorded update failure once the target version is the one running", async () => {
    const failed = (targetVersion: string) => ({
      phase: "failed",
      targetVersion,
      error: "stopped",
    });
    for (const [targetVersion, phase] of [
      ["0.11.0", "succeeded"],
      ["0.10.0", "succeeded"],
      ["0.12.0", "failed"],
    ] as const) {
      const f = await fixture(true);
      await mkdir(path.join(f.root, "data"), { recursive: true });
      await writeFile(
        path.join(f.root, "data/remote-update.json"),
        JSON.stringify(failed(targetVersion)),
      );
      expect((await f.control.status()).update).toMatchObject({ phase, targetVersion });
    }
  });
  it("retains the actual running version when npm replaces installed files", async () => {
    const f = await fixture();
    await f.metadata("0.12.0");
    expect(await f.control.status()).toMatchObject({
      runningVersion: "0.11.0",
      installedVersion: "0.12.0",
      restartRequired: true,
      updateSupported: false,
    });
  });
  it("detects replaced builds even when the version number is unchanged", async () => {
    const f = await fixture();
    await writeFile(f.runtimePath, "// build two");
    expect(await f.control.status()).toMatchObject({
      runningVersion: "0.11.0",
      installedVersion: "0.11.0",
      restartRequired: true,
    });
    await expect(f.control.start("0.11.0")).rejects.toThrow("npm installation");
  });
  it("disables remote npm self-updates so remote hosts never install upstream @codexhost/cli", async () => {
    const f = await fixture(true);
    expect((await f.control.status()).updateSupported).toBe(false);
    await expect(f.control.start("0.12.0")).rejects.toThrow("npm installation");
    expect(spawn).not.toHaveBeenCalled();
  });
  it("reports an interrupted updater instead of waiting forever after a service restart", async () => {
    const f = await fixture();
    await mkdir(path.join(f.root, "data"), { recursive: true });
    await writeFile(
      path.join(f.root, "data/remote-update.json"),
      JSON.stringify({
        phase: "installing",
        targetVersion: "0.12.0",
        error: null,
        updaterPid: 999999999,
      }),
    );
    expect((await f.control.status()).update).toMatchObject({
      phase: "failed",
      error: expect.stringContaining("interrupted"),
    });
  });
  it("detects bundled plugin catalog changes without changing the runtime version", async () => {
    const f = await fixture();
    await mkdir(path.join(path.dirname(f.runtimePath), "plugins"));
    await writeFile(path.join(path.dirname(f.runtimePath), "plugins/enabled.json"), '["pi"]');
    expect((await f.control.status()).restartRequired).toBe(true);
  });
});
