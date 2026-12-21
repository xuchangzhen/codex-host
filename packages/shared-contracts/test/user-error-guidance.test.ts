import { describe, expect, it } from "vitest";
import {
  OFFICIAL_CODEX_MINIMUM_VERSION,
  detectUserErrorLocale,
  formatNativeCodexUnavailableDiagnostic,
  formatUserActionableError,
} from "../src/index.js";

describe("formatNativeCodexUnavailableDiagnostic", () => {
  it("reports exact detected version and npm upgrade command for outdated Codex CLI", () => {
    const message = formatNativeCodexUnavailableDiagnostic({
      discovery: {
        executablePath: null,
        version: "0.158.0",
        source: "cli",
        installChannel: "npm",
        rejectedCandidate: {
          executablePath: "C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.exe",
          version: "0.158.0",
          reason: "outdated",
        },
      },
      startupReason: "no compatible Codex executable found",
    });

    expect(message).toBe(
      `Native Codex is unavailable: Codex CLI 0.158.0 is older than required >= ${OFFICIAL_CODEX_MINIMUM_VERSION}. Run "npm install -g @openai/codex@latest" (or update Codex in Settings -> Engines) and restart CodexHost.`,
    );
    expect(message).not.toContain("C:\\Users\\demo");
  });

  it("reports Homebrew upgrade command when outdated Codex came from Homebrew", () => {
    const message = formatNativeCodexUnavailableDiagnostic({
      codexStatus: {
        status: "outdated",
        source: "cli",
        installChannel: "homebrew",
        version: "0.150.2",
        minimumVersion: OFFICIAL_CODEX_MINIMUM_VERSION,
        rejectedCandidate: {
          executablePath: "/opt/homebrew/bin/codex",
          version: "0.150.2",
          reason: "outdated",
        },
        errorMessage: null,
      },
    });

    expect(message).toContain("Codex CLI 0.150.2 is older than required");
    expect(message).toContain('Run "brew upgrade codex"');
  });

  it("reports missing compatible Codex CLI, auth required, timeout, and bare fallback", () => {
    expect(
      formatNativeCodexUnavailableDiagnostic({
        startupReason: "no compatible Codex executable found",
      }),
    ).toContain('Install it with "npm install -g @openai/codex@latest"');

    expect(
      formatNativeCodexUnavailableDiagnostic({
        startupReason: "app-server exited before ready with code 1 (not logged in)",
      }),
    ).toContain('Run "codex login"');

    expect(
      formatNativeCodexUnavailableDiagnostic({
        startupReason: "app-server readiness timed out",
      }),
    ).toContain("timed out while starting");

    expect(formatNativeCodexUnavailableDiagnostic({})).toBe("Native Codex is unavailable");
  });
});

describe("formatUserActionableError", () => {
  it("detects locale from translated sample text", () => {
    expect(detectUserErrorLocale("无法打开会话")).toBe("zh");
    expect(detectUserErrorLocale("Could not open conversation")).toBe("en");
  });

  it("localizes outdated Codex CLI diagnostic with version and upgrade steps in zh", () => {
    const raw = formatNativeCodexUnavailableDiagnostic({
      discovery: {
        executablePath: null,
        version: "0.158.0",
        source: "cli",
        installChannel: "npm",
        rejectedCandidate: {
          executablePath: "/usr/local/bin/codex",
          version: "0.158.0",
          reason: "outdated",
        },
      },
    });

    const zh = formatUserActionableError(raw, { locale: "zh" });
    expect(zh).toContain("0.158.0");
    expect(zh).toContain(OFFICIAL_CODEX_MINIMUM_VERSION);
    expect(zh).toContain("npm install -g @openai/codex@latest");
    expect(zh).toContain("重启 CodexHost");
  });

  it("adds actionable guidance even for bare Native Codex is unavailable from older peers", () => {
    const zh = formatUserActionableError("Native Codex is unavailable", { locale: "zh" });
    expect(zh).toContain(OFFICIAL_CODEX_MINIMUM_VERSION);
    expect(zh).toContain("codex --version");

    const en = formatUserActionableError("Native Codex is unavailable", { locale: "en" });
    expect(en).toContain(OFFICIAL_CODEX_MINIMUM_VERSION);
    expect(en).toContain("codex --version");
  });

  it("explains External Native Session unavailable and common Harness setup errors", () => {
    expect(
      formatUserActionableError("External Native Session is unavailable", { locale: "zh" }),
    ).toContain("0 轮空会话");
    expect(
      formatUserActionableError("External Harness CLI is not installed. Install it and retry.", {
        locale: "zh",
      }),
    ).toContain("未安装");
    expect(
      formatUserActionableError(
        "External Harness requires authentication. Sign in to its CLI and retry.",
        { locale: "zh" },
      ),
    ).toContain("登录");
    expect(
      formatUserActionableError("External Thread working directory is unavailable: /mnt/missing", {
        locale: "zh",
      }),
    ).toContain("/mnt/missing");
    expect(formatUserActionableError("Custom unmapped error", { locale: "zh" })).toBe(
      "Custom unmapped error",
    );
  });
});
