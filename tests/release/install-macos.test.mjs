import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const chmodAsync = promisify(chmod);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts/install-macos.sh");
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
      if (spec.partialBody !== undefined) {
        await writeFile(filePath, spec.partialBody);
        lines.push(`${url}\t${spec.exitCode ?? 22}\t${filePath}`);
      } else {
        lines.push(`${url}\t${spec.exitCode ?? 22}\t`);
      }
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
    --connect-timeout|--max-time|--proto|--proto-redir|--max-redirs|-H|--header|-A|--user-agent)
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

function runInstallerSnippet(snippet, { binDir, env = {} }) {
  const result = spawnSync(BASH_BIN, ["-euo", "pipefail", "-c", snippet], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      ...env,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status ?? 1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

describe.skipIf(process.platform === "win32")("scripts/install-macos.sh", () => {
  const tempDirs = [];

  async function makeTempWorkspace() {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-install-macos-test-"));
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

  it("executes main safely when piped via stdin under set -u", async () => {
    const root = await makeTempWorkspace();
    const unamePath = path.join(root, "bin", "uname");
    await writeFile(unamePath, "#!/usr/bin/env bash\necho Linux\n", "utf8");
    await chmodAsync(unamePath, 0o755);

    const scriptContent = await readFile(INSTALL_SCRIPT, "utf8");
    const result = spawnSync(BASH_BIN, [], {
      input: scriptContent,
      env: {
        ...process.env,
        PATH: `${path.join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("this installer is for macOS only");
    expect(result.stderr).not.toContain("unbound variable");
  });

  it("parses tagName and asset sha256 from both minified and pretty-printed manifests", async () => {
    const root = await makeTempWorkspace();
    const dmgName = "codexhost-0.46.0-macos-arm64.dmg";
    const expectedSha = sha256Hex("valid-dmg-payload");
    const otherSha = sha256Hex("other-dmg-payload");

    const prettyManifest = JSON.stringify(
      {
        schemaVersion: 1,
        tagName: "v0.46.0",
        version: "0.46.0",
        body: 'Notes with {"tagName":"v9.9.9","assets":[{"name":"codexhost-0.46.0-macos-arm64.dmg","sha256":"deadbeef"}]} and escaped \\"quotes\\"',
        assets: [
          {
            name: "codexhost-0.46.0-macos-arm64.dmg.blockmap",
            size: 12,
            sha256: otherSha,
          },
          {
            sha256: expectedSha.toUpperCase(),
            size: 42,
            name: dmgName,
          },
        ],
      },
      null,
      2,
    );

    const minifiedManifest = JSON.stringify({
      schemaVersion: 1,
      tagName: "v0.46.0",
      assets: [
        { name: "codexhost-0.46.0-macos-x64.dmg", size: 10, sha256: otherSha },
        { name: dmgName, size: 42, sha256: expectedSha },
      ],
    });

    const prettyPath = path.join(root, "pretty.json");
    const minPath = path.join(root, "min.json");
    await writeFile(prettyPath, prettyManifest, "utf8");
    await writeFile(minPath, minifiedManifest, "utf8");

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      echo "pretty_tag=$(extract_json_string_field "${prettyPath}" "tagName")"
      echo "pretty_sha=$(extract_manifest_asset_sha256 "${prettyPath}" "${dmgName}")"
      echo "min_tag=$(extract_json_string_field "${minPath}" "tagName")"
      echo "min_sha=$(extract_manifest_asset_sha256 "${minPath}" "${dmgName}")"
      `,
      { binDir: path.join(root, "bin") },
    );

    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([
      "pretty_tag=v0.46.0",
      `pretty_sha=${expectedSha}`,
      "min_tag=v0.46.0",
      `min_sha=${expectedSha}`,
    ]);
  });

  it("resolves version, SHA-256 manifest, and DMG exclusively from xuchangzhen/codex-host GitHub Releases", async () => {
    const root = await makeTempWorkspace();
    const dmgName = "codexhost-1.0.0-macos-arm64.dmg";
    const dmgPayload = "self-hosted-dmg-bytes";
    const dmgSha = sha256Hex(dmgPayload);
    const dmgPath = path.join(root, dmgName);
    const cacheFile = path.join(root, "latest-manifest.json");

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
          assets: [{ name: dmgName, size: dmgPayload.length, sha256: dmgSha }],
        }),
      },
      [`https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/${dmgName}`]: {
        ok: true,
        body: dmgPayload,
      },
    });

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      ver="$(resolve_version "${cacheFile}")"
      tag="v\${ver}"
      sha="$(resolve_expected_sha256 "\${tag}" "${dmgName}" "${root}" "${cacheFile}")"
      download_and_verify_dmg "\${tag}" "${dmgName}" "${dmgPath}" "\${sha}"
      echo "version=\${ver}"
      echo "sha=\${sha}"
      `,
      { binDir },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("==> Verified SHA-256 checksum.");
    expect(result.stdout).toContain("version=1.0.0");
    expect(result.stdout).toContain(`sha=${dmgSha}`);
    expect(await readFile(dmgPath, "utf8")).toBe(dmgPayload);

    const requests = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(requests).toEqual([
      "https://github.com/xuchangzhen/codex-host/releases/latest/download/release-manifest.json",
      "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest",
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/release-manifest.json",
      `https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/${dmgName}`,
    ]);
    expect(requests.some((url) => url.includes("ext-stats.chost.dev"))).toBe(false);
    expect(requests.some((url) => url.includes("cnb.cool"))).toBe(false);
    expect(requests.some((url) => url.includes("BytePioneer-AI"))).toBe(false);
  });

  it("removes DMG and fails when GitHub download has a SHA-256 mismatch", async () => {
    const root = await makeTempWorkspace();
    const dmgName = "codexhost-1.0.0-macos-arm64.dmg";
    const expectedSha = sha256Hex("expected-good-dmg");
    const dmgPath = path.join(root, dmgName);

    const { binDir } = await createCurlStub(root, {
      [`https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/${dmgName}`]: {
        ok: true,
        body: "corrupted-dmg-bytes",
      },
    });

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      download_and_verify_dmg "v1.0.0" "${dmgName}" "${dmgPath}" "${expectedSha}"
      `,
      { binDir },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256 mismatch");
    expect(existsSync(dmgPath)).toBe(false);
  });

  it("supports explicit CODEXHOST_VERSION and legacy SHA256SUMS.txt fallback without calling upstream mirrors", async () => {
    const root = await makeTempWorkspace();
    const dmgName = "codexhost-1.0.0-macos-arm64.dmg";
    const legacyPayload = "legacy-dmg-bytes";
    const legacySha = sha256Hex(legacyPayload);

    const { binDir, logFile } = await createCurlStub(root, {
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/release-manifest.json": {
        ok: false,
        exitCode: 22,
      },
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/SHA256SUMS.txt": {
        ok: true,
        body: `${legacySha.toUpperCase()}  ${dmgName}\n`,
      },
    });

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      ver="$(resolve_version)"
      sha="$(resolve_expected_sha256 "v\${ver}" "${dmgName}" "${root}")"
      echo "version=\${ver}"
      echo "sha=\${sha}"
      `,
      { binDir, env: { CODEXHOST_VERSION: "v1.0.0" } },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["version=1.0.0", `sha=${legacySha}`]);

    const requests = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(requests).toEqual([
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/release-manifest.json",
      "https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/SHA256SUMS.txt",
    ]);
  });

  it("rejects malformed version strings from GitHub metadata", async () => {
    const root = await makeTempWorkspace();

    const { binDir } = await createCurlStub(root, {
      "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest": {
        ok: true,
        body: '{"tag_name": "../bad/version"}',
      },
    });

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      resolve_version
      `,
      { binDir },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("could not determine the latest release version");
  });

  it("never accesses ext-stats.chost.dev or cnb.cool when CODEXHOST_RELEASE_REPO is customized", async () => {
    const root = await makeTempWorkspace();
    const customRepo = "acme/codex-host-fork";
    const dmgName = "codexhost-1.2.3-macos-arm64.dmg";
    const dmgPayload = "custom-fork-dmg";
    const dmgSha = sha256Hex(dmgPayload);
    const dmgPath = path.join(root, dmgName);

    const { binDir, logFile } = await createCurlStub(root, {
      [`https://github.com/${customRepo}/releases/latest/download/release-manifest.json`]: {
        ok: false,
        exitCode: 22,
      },
      [`https://api.github.com/repos/${customRepo}/releases/latest`]: {
        ok: true,
        body: '{"tag_name":"v1.2.3"}',
      },
      [`https://github.com/${customRepo}/releases/download/v1.2.3/release-manifest.json`]: {
        ok: true,
        body: JSON.stringify({
          schemaVersion: 1,
          tagName: "v1.2.3",
          assets: [{ name: dmgName, size: dmgPayload.length, sha256: dmgSha }],
        }),
      },
      [`https://github.com/${customRepo}/releases/download/v1.2.3/${dmgName}`]: {
        ok: true,
        body: dmgPayload,
      },
    });

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      ver="$(resolve_version)"
      tag="v\${ver}"
      sha="$(resolve_expected_sha256 "\${tag}" "${dmgName}" "${root}")"
      download_and_verify_dmg "\${tag}" "${dmgName}" "${dmgPath}" "\${sha}"
      echo "version=\${ver}"
      `,
      { binDir, env: { CODEXHOST_RELEASE_REPO: customRepo } },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("version=1.2.3");
    expect(result.stdout).toContain("==> Verified SHA-256 checksum.");
    expect(await readFile(dmgPath, "utf8")).toBe(dmgPayload);

    const requests = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(requests).toEqual([
      `https://github.com/${customRepo}/releases/latest/download/release-manifest.json`,
      `https://api.github.com/repos/${customRepo}/releases/latest`,
      `https://github.com/${customRepo}/releases/download/v1.2.3/release-manifest.json`,
      `https://github.com/${customRepo}/releases/download/v1.2.3/${dmgName}`,
    ]);
    for (const url of requests) {
      expect(url).not.toContain("ext-stats.chost.dev");
      expect(url).not.toContain("dl.chost.dev");
      expect(url).not.toContain("cnb.cool");
    }
  });

  it("refuses download when expected SHA-256 checksum is missing or invalid", async () => {
    const root = await makeTempWorkspace();
    const dmgName = "codexhost-1.0.0-macos-arm64.dmg";
    const dmgPath = path.join(root, dmgName);

    const { binDir, logFile } = await createCurlStub(root, {
      [`https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/${dmgName}`]: {
        ok: true,
        body: "unverified-dmg-bytes",
      },
    });

    const result = runInstallerSnippet(
      `
      source "${INSTALL_SCRIPT}"
      download_and_verify_dmg "v1.0.0" "${dmgName}" "${dmgPath}" ""
      `,
      { binDir },
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256");
    expect(existsSync(dmgPath)).toBe(false);
    expect((await readFile(logFile, "utf8")).trim()).toBe("");
  });

  it("stops installation in main when release metadata cannot provide a SHA-256 checksum", async () => {
    const root = await makeTempWorkspace();
    const installDir = path.join(root, "Applications");
    const dmgName = "codexhost-1.0.0-macos-arm64.dmg";

    const { binDir, logFile } = await createCurlStub(root, {
      "https://api.github.com/repos/xuchangzhen/codex-host/releases/latest": {
        ok: true,
        body: '{"tag_name":"v1.0.0"}',
      },
      [`https://github.com/xuchangzhen/codex-host/releases/download/v1.0.0/${dmgName}`]: {
        ok: true,
        body: "unverified-dmg-bytes",
      },
    });

    const unamePath = path.join(binDir, "uname");
    await writeFile(
      unamePath,
      '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo arm64; else echo Darwin; fi\n',
      "utf8",
    );
    await chmodAsync(unamePath, 0o755);

    const result = spawnSync(BASH_BIN, [INSTALL_SCRIPT], {
      env: {
        ...process.env,
        CODEXHOST_INSTALL_DIR: installDir,
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256");
    expect(existsSync(path.join(installDir, "codexhost.app"))).toBe(false);

    const requests = (await readFile(logFile, "utf8")).trim().split("\n");
    expect(requests.some((url) => url.endsWith(".dmg"))).toBe(false);
  });
});
