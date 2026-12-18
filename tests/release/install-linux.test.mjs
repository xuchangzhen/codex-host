import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const chmodAsync = promisify(chmod);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts/install-linux.sh");
const BASH_BIN = process.platform === "darwin" ? "/bin/bash" : "bash";

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function createCurlStub(rootDir, routes) {
  const binDir = path.join(rootDir, "bin");
  const fixturesDir = path.join(rootDir, "fixtures");
  const logFile = path.join(rootDir, "curl-requests.log");
  const routesFile = path.join(rootDir, "routes.tsv");

  await writeFile(logFile, "", "utf8");
  const lines = [];
  let index = 0;
  for (const [url, spec] of Object.entries(routes)) {
    const filePath = path.join(fixturesDir, `resp-${index}`);
    index += 1;
    if (spec.ok) {
      await writeFile(filePath, spec.body);
      lines.push(`${url}\t0\t${filePath}`);
    } else {
      lines.push(`${url}\t${spec.exitCode ?? 22}\t`);
    }
  }
  await writeFile(routesFile, `${lines.join("\n")}\n`, "utf8");

  const curlPath = path.join(binDir, "curl");
  const stubScript = `#!/usr/bin/env bash
set -euo pipefail
out=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o|--output)
      out="$2"
      shift 2
      ;;
    --connect-timeout|--max-time|-H|--header|-A|--user-agent)
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done

printf '%s\\n' "$url" >> "${logFile}"

while IFS=$'\\t' read -r route_url route_code route_file; do
  [[ -z "$route_url" ]] && continue
  if [[ "$route_url" == "$url" ]]; then
    if [[ -n "$route_file" && -f "$route_file" ]]; then
      if [[ -n "$out" ]]; then
        cp "$route_file" "$out"
      else
        cat "$route_file"
      fi
    fi
    exit "$route_code"
  fi
done < "${routesFile}"

exit 22
`;
  await writeFile(curlPath, stubScript, "utf8");
  await chmodAsync(curlPath, 0o755);

  return { binDir, logFile };
}

describe.skipIf(process.platform === "win32")("scripts/install-linux.sh", () => {
  const tempDirs = [];

  async function makeTempWorkspace() {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-install-linux-test-"));
    tempDirs.push(root);
    await mkdir(path.join(root, "bin"), { recursive: true });
    await mkdir(path.join(root, "fixtures"), { recursive: true });
    return root;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes bash syntax check", () => {
    execFileSync(BASH_BIN, ["-n", INSTALL_SCRIPT], { stdio: "pipe" });
  });

  it("installs a verified linux-x64 release archive headlessly from xuchangzhen/codex-host while preserving user data", async () => {
    const root = await makeTempWorkspace();
    const fakeHome = path.join(root, "home");
    const dataDir = path.join(fakeHome, ".codexhost");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, "groups.json"), '{"keep":true}\n', "utf8");

    const archiveRoot = path.join(root, "pkg", "codexhost-1.0.0-linux-x64");
    await mkdir(path.join(archiveRoot, "bin"), { recursive: true });
    await mkdir(path.join(archiveRoot, "app"), { recursive: true });
    await writeFile(
      path.join(archiveRoot, "bin", "codexhost"),
      "#!/usr/bin/env bash\necho 1.0.0\n",
    );
    await chmodAsync(path.join(archiveRoot, "bin", "codexhost"), 0o755);
    await writeFile(
      path.join(archiveRoot, "app", "codexhost-distribution.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.0.0",
        distribution: "installer",
        target: "linux-x64",
      }),
    );

    const archivePath = path.join(root, "codexhost-1.0.0-linux-x64.tar.gz");
    execFileSync("tar", [
      "-czf",
      archivePath,
      "-C",
      path.join(root, "pkg"),
      "codexhost-1.0.0-linux-x64",
    ]);
    const archiveBytes = await readFile(archivePath);
    const archiveSha = sha256Hex(archiveBytes);

    const { binDir, logFile } = await createCurlStub(root, {
      "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest": {
        ok: true,
        body: '{"tag_name":"v1.0.0"}',
      },
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/release-manifest.json": {
        ok: true,
        body: JSON.stringify({
          schemaVersion: 1,
          tagName: "v1.0.0",
          version: "1.0.0",
          assets: [
            {
              name: "codexhost-1.0.0-linux-x64.tar.gz",
              size: archiveBytes.length,
              sha256: archiveSha,
            },
          ],
        }),
      },
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/codexhost-1.0.0-linux-x64.tar.gz":
        {
          ok: true,
          body: archiveBytes,
        },
    });

    const unamePath = path.join(binDir, "uname");
    await writeFile(
      unamePath,
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo x86_64; else echo Linux; fi\n',
      "utf8",
    );
    await chmodAsync(unamePath, 0o755);

    const installDir = path.join(fakeHome, ".local", "share", "codexhost");
    const userBinDir = path.join(fakeHome, ".local", "bin");

    const result = spawnSync(
      BASH_BIN,
      [INSTALL_SCRIPT, "--install-dir", installDir, "--bin-dir", userBinDir],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
        encoding: "utf8",
      },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("==> Verified SHA-256 checksum.");
    expect(existsSync(path.join(installDir, "bin", "codexhost"))).toBe(true);
    expect(await readlink(path.join(userBinDir, "codexhost"))).toBe(
      path.join(installDir, "bin", "codexhost"),
    );
    expect(await readFile(path.join(dataDir, "groups.json"), "utf8")).toBe('{"keep":true}\n');

    const requests = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(requests).toEqual([
      "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest",
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/release-manifest.json",
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/codexhost-1.0.0-linux-x64.tar.gz",
    ]);
  });

  it("refuses installation when SHA-256 checksum cannot be retrieved from release metadata", async () => {
    const root = await makeTempWorkspace();
    const fakeHome = path.join(root, "home");
    await mkdir(fakeHome, { recursive: true });

    const { binDir, logFile } = await createCurlStub(root, {
      "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest": {
        ok: true,
        body: '{"tag_name":"v1.0.0"}',
      },
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/codexhost-1.0.0-linux-x64.tar.gz":
        {
          ok: true,
          body: "unverified-archive-bytes",
        },
    });

    const unamePath = path.join(binDir, "uname");
    await writeFile(
      unamePath,
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo x86_64; else echo Linux; fi\n',
      "utf8",
    );
    await chmodAsync(unamePath, 0o755);

    const installDir = path.join(fakeHome, ".local", "share", "codexhost");
    const userBinDir = path.join(fakeHome, ".local", "bin");

    const result = spawnSync(
      BASH_BIN,
      [INSTALL_SCRIPT, "--install-dir", installDir, "--bin-dir", userBinDir],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
        encoding: "utf8",
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256");
    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(path.join(userBinDir, "codexhost"))).toBe(false);

    const requests = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(requests.some((url) => url.endsWith(".tar.gz"))).toBe(false);
  });
});
