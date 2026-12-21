import {
  OFFICIAL_CODEX_MINIMUM_VERSION,
  OFFICIAL_CODEX_NPM_PACKAGE,
  type CodexEngineInstallChannel,
  type CodexEngineSource,
  type CodexRejectedCandidate,
  type CodexStatusResult,
} from "./codex-engine.js";

export type UserErrorLocale = "zh" | "en";

export interface NativeCodexUnavailableDiagnosisInput {
  readonly codexStatus?:
    | Pick<
        CodexStatusResult,
        | "status"
        | "version"
        | "minimumVersion"
        | "installChannel"
        | "source"
        | "rejectedCandidate"
        | "errorMessage"
      >
    | null
    | undefined;
  readonly discovery?:
    | {
        readonly executablePath: string | null;
        readonly version: string | null;
        readonly source: CodexEngineSource;
        readonly installChannel: CodexEngineInstallChannel;
        readonly rejectedCandidate: CodexRejectedCandidate | null;
      }
    | null
    | undefined;
  readonly startupReason?: string | undefined;
}

function outdatedUpgradeHintEn(
  channel: CodexEngineInstallChannel | undefined,
  minimumVersion: string,
): string {
  switch (channel) {
    case "homebrew":
      return 'Run "brew upgrade codex" on this Host and restart CodexHost.';
    case "npm":
      return `Run "npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest" (or update Codex in Settings -> Engines) and restart CodexHost.`;
    case "desktop":
      return "Update Codex Desktop on this Host and restart CodexHost.";
    default:
      return `Upgrade Codex CLI to >= ${minimumVersion} (for example "npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest") and restart CodexHost.`;
  }
}

/**
 * Produce a bounded, non-sensitive, actionable diagnostic message whenever official Native Codex
 * is unavailable on a Host. Always starts with `"Native Codex is unavailable"` so callers and
 * clients can match the prefix consistently.
 */
export function formatNativeCodexUnavailableDiagnostic(
  input: NativeCodexUnavailableDiagnosisInput = {},
): string {
  const { codexStatus, discovery, startupReason } = input;
  const minimumVersion = codexStatus?.minimumVersion ?? OFFICIAL_CODEX_MINIMUM_VERSION;

  const isOutdated =
    codexStatus?.status === "outdated" ||
    (discovery != null &&
      !discovery.executablePath &&
      discovery.rejectedCandidate?.reason === "outdated");

  if (isOutdated) {
    const version =
      codexStatus?.rejectedCandidate?.version ??
      codexStatus?.version ??
      discovery?.rejectedCandidate?.version ??
      discovery?.version ??
      "unknown";
    const channel = codexStatus?.installChannel ?? discovery?.installChannel;
    const prefix = channel === "desktop" ? `Codex ${version}` : `Codex CLI ${version}`;
    return `Native Codex is unavailable: ${prefix} is older than required >= ${minimumVersion}. ${outdatedUpgradeHintEn(channel, minimumVersion)}`;
  }

  if (
    codexStatus?.status === "authenticationRequired" ||
    (startupReason !== undefined && startupReason.includes("(not logged in)"))
  ) {
    return 'Native Codex is unavailable: Codex CLI is not signed in on this Host. Run "codex login" (or sign in via Settings -> Accounts) and retry.';
  }

  if (
    codexStatus?.status === "notInstalled" ||
    (discovery != null && !discovery.executablePath) ||
    startupReason === "no compatible Codex executable found"
  ) {
    return `Native Codex is unavailable: no compatible Codex CLI (>= ${minimumVersion}) was found on this Host. Install it with "npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest" (or install Codex Desktop) and restart CodexHost.`;
  }

  if (startupReason !== undefined && startupReason.includes("(invalid arguments)")) {
    return `Native Codex is unavailable: Codex CLI rejected startup arguments (likely older than required >= ${minimumVersion}). Upgrade Codex CLI and restart CodexHost.`;
  }

  if (startupReason === "app-server readiness timed out") {
    return "Native Codex is unavailable: official codex app-server timed out while starting. Check proxy/network or stuck disk mounts on this Host, then restart CodexHost.";
  }

  if (
    startupReason === "ENOENT" ||
    startupReason === "EACCES" ||
    startupReason === "EPERM" ||
    startupReason === "ENOEXEC"
  ) {
    return `Native Codex is unavailable: could not launch Codex executable (${startupReason}). Reinstall or update Codex CLI (>= ${minimumVersion}) and restart CodexHost.`;
  }

  if (
    startupReason === "shared Host uses a different Codex home" ||
    startupReason === "shared Host did not report its Codex home; update and restart it"
  ) {
    return `Native Codex is unavailable: ${startupReason}.`;
  }

  if (startupReason) {
    return `Native Codex is unavailable: official codex app-server failed to start (${startupReason}). Check the Host Runtime log or restart CodexHost.`;
  }

  return "Native Codex is unavailable";
}

export function detectUserErrorLocale(sampleTranslatedText: string): UserErrorLocale {
  return /[\u3400-\u9fff]/u.test(sampleTranslatedText) ? "zh" : "en";
}

const OUTDATED_CODEX_PATTERN =
  /^Native Codex is unavailable: Codex(?: CLI)? ([^\s]+) is older than required >= ([^\s]+)\.(?:\s|$)/u;
const NOT_INSTALLED_CODEX_PATTERN =
  /^Native Codex is unavailable: no compatible Codex CLI \(>= ([^)]+)\) was found on this Host\./u;
const NOT_SIGNED_IN_CODEX_PATTERN =
  /^Native Codex is unavailable: Codex CLI is not signed in on this Host\./u;
const INVALID_ARGS_CODEX_PATTERN =
  /^Native Codex is unavailable: Codex CLI rejected startup arguments \(likely older than required >= ([^)]+)\)\./u;
const TIMEOUT_CODEX_PATTERN =
  /^Native Codex is unavailable: official codex app-server timed out while starting\./u;
const LAUNCH_CODEX_PATTERN =
  /^Native Codex is unavailable: could not launch Codex executable \(([^)]+)\)\./u;
const STARTUP_FAILED_CODEX_PATTERN =
  /^Native Codex is unavailable: official codex app-server failed to start \(([^)]+)\)\./u;
const SHARED_HOME_MISMATCH_PATTERN = /^Native Codex is unavailable: (shared Host .+)\.$/u;
const MISSING_CWD_PATTERN = /^External Thread working directory is unavailable: (.+)$/u;

/**
 * Turn technical Host / External Harness / Remote Peer errors into user-friendly explanations
 * with concrete next steps, localized for Chinese (`zh`) or English (`en`) UI surfaces.
 */
export function formatUserActionableError(
  rawMessage: string,
  options: { readonly locale?: UserErrorLocale; readonly code?: string } = {},
): string {
  const message = rawMessage.trim();
  const locale: UserErrorLocale = options.locale ?? "en";
  const code = options.code;

  if (!message) {
    if (code === "remote/offline") {
      return locale === "zh"
        ? "远端主机当前离线或连接已断开。请检查目标主机上的 CodexHost 服务及网络连接后重试。"
        : "Remote host is offline or disconnected. Check the CodexHost service and network connection on that host, then retry.";
    }
    return rawMessage;
  }

  const outdated = OUTDATED_CODEX_PATTERN.exec(message);
  if (outdated) {
    const version = outdated[1] ?? "unknown";
    const minimum = outdated[2] ?? OFFICIAL_CODEX_MINIMUM_VERSION;
    if (locale === "zh") {
      if (message.includes("brew upgrade codex")) {
        return `目标主机 Codex CLI 版本过低（当前 ${version}，要求 >= ${minimum}）。请在该主机运行「brew upgrade codex」并重启 CodexHost。`;
      }
      if (message.includes("Update Codex Desktop")) {
        return `目标主机 Codex 版本过低（当前 ${version}，要求 >= ${minimum}）。请更新该主机的 Codex 桌面端并重启 CodexHost。`;
      }
      return `目标主机 Codex CLI 版本过低（当前 ${version}，要求 >= ${minimum}）。请在该主机运行「npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest」（或在设置 → 引擎中更新）并重启 CodexHost。`;
    }
    return message;
  }

  const notInstalled = NOT_INSTALLED_CODEX_PATTERN.exec(message);
  if (notInstalled) {
    const minimum = notInstalled[1] ?? OFFICIAL_CODEX_MINIMUM_VERSION;
    return locale === "zh"
      ? `目标主机未检测到兼容的 Codex CLI（要求 >= ${minimum}）。请在该主机运行「npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest」或安装 Codex 桌面端后重启 CodexHost。`
      : message;
  }

  if (NOT_SIGNED_IN_CODEX_PATTERN.test(message)) {
    return locale === "zh"
      ? "目标主机的 Codex CLI 尚未登录。请在该主机运行「codex login」（或在设置 → 账号中登录）后重试。"
      : message;
  }

  const invalidArgs = INVALID_ARGS_CODEX_PATTERN.exec(message);
  if (invalidArgs) {
    const minimum = invalidArgs[1] ?? OFFICIAL_CODEX_MINIMUM_VERSION;
    return locale === "zh"
      ? `目标主机 Codex CLI 拒绝了启动参数（通常是 CLI 版本过低，要求 >= ${minimum}）。请升级该主机的 Codex CLI 并重启 CodexHost。`
      : message;
  }

  if (TIMEOUT_CODEX_PATTERN.test(message)) {
    return locale === "zh"
      ? "目标主机的官方 Codex 启动超时。请检查该主机的代理/网络或卡死的共享盘挂载，然后重启 CodexHost。"
      : message;
  }

  const launch = LAUNCH_CODEX_PATTERN.exec(message);
  if (launch) {
    const reason = launch[1] ?? "error";
    return locale === "zh"
      ? `目标主机无法启动 Codex 可执行文件（${reason}）。请重新安装或升级 Codex CLI（>= ${OFFICIAL_CODEX_MINIMUM_VERSION}）并重启 CodexHost。`
      : message;
  }

  const sharedHome = SHARED_HOME_MISMATCH_PATTERN.exec(message);
  if (sharedHome) {
    const reason = sharedHome[1] ?? message;
    return locale === "zh"
      ? `目标主机共享 Codex 服务配置不一致（${reason}）。请更新并重启目标主机的 CodexHost 服务。`
      : message;
  }

  const startupFailed = STARTUP_FAILED_CODEX_PATTERN.exec(message);
  if (startupFailed) {
    const reason = startupFailed[1] ?? "error";
    return locale === "zh"
      ? `目标主机的官方 Codex 启动失败（${reason}）。请检查该主机的 Host Runtime 日志或重启 CodexHost。`
      : message;
  }

  if (
    message === "Native Codex is unavailable" ||
    message === "Native Codex is unavailable to this client" ||
    message === "Codex is unavailable"
  ) {
    return locale === "zh"
      ? `目标主机的原生 Codex 不可用（可能未安装、版本低于 ${OFFICIAL_CODEX_MINIMUM_VERSION}、未登录或进程启动失败）。请在该主机检查「codex --version」与登录状态，必要时运行「npm install -g ${OFFICIAL_CODEX_NPM_PACKAGE}@latest」并重启 CodexHost。`
      : `Native Codex is unavailable on the target Host (Codex CLI may be missing, older than ${OFFICIAL_CODEX_MINIMUM_VERSION}, signed out, or failed to start). Check "codex --version" and login status on that Host, update ${OFFICIAL_CODEX_NPM_PACKAGE} if needed, and restart CodexHost.`;
  }

  if (message === "External Native Session is unavailable") {
    return locale === "zh"
      ? "该外部会话的底层会话已失效或被清理（若为未发过消息的 0 轮空会话，请升级目标主机 CodexHost 到最新版，或在群聊中重置/重新添加该成员后先发一条消息）。"
      : "The underlying External Native Session is no longer available (if this was an unsent 0-turn session, update CodexHost on the target Host or reset/re-add the member and send a first message).";
  }

  if (message === "External Harness CLI is not installed. Install it and retry.") {
    return locale === "zh"
      ? "目标主机未安装对应的外部 Agent CLI。请在目标主机安装该 CLI（或在设置 → 插件中查看安装指引）后重试。"
      : message;
  }

  if (message === "External Harness requires authentication. Sign in to its CLI and retry.") {
    return locale === "zh"
      ? "目标主机的外部 Agent 尚未登录或凭据已过期。请在该主机重新登录对应 CLI（或在设置 → 账号中登录）后重试。"
      : message;
  }

  if (message === "External Harness requires configuration. Check its CLI settings and retry.") {
    return locale === "zh"
      ? "目标主机的外部 Agent 缺少必要配置。请在该主机检查对应 CLI 的 API Key / 模型等配置后重试。"
      : message;
  }

  if (message === "External Harness rate limit reached") {
    return locale === "zh"
      ? "外部 Agent 触发速率限制。请稍后重试，或切换其他模型/账号。"
      : "External Harness rate limit reached. Wait a moment and retry, or switch model/account.";
  }

  if (message === "External Harness quota exhausted") {
    return locale === "zh"
      ? "外部 Agent 额度已用尽。请切换其他账号或模型后重试。"
      : "External Harness quota exhausted. Switch account or model and retry.";
  }

  if (
    message.startsWith("External Native Session is busy.") ||
    message === "External Thread has an active operation"
  ) {
    return locale === "zh"
      ? "该外部会话当前正被其他客户端或任务占用。请先在另一端关闭或等待当前任务完成后重试。"
      : message;
  }

  if (message === "External Harness is unavailable") {
    return locale === "zh"
      ? "目标主机的外部 Agent 当前不可用。请在该主机检查对应 CLI 是否正常运行、版本兼容且已登录，必要时重启 CodexHost。"
      : "External Harness is unavailable on the target Host. Check that its CLI is installed, compatible, and signed in, or restart CodexHost.";
  }

  const missingCwd = MISSING_CWD_PATTERN.exec(message);
  if (missingCwd) {
    const cwd = missingCwd[1] ?? "";
    return locale === "zh"
      ? `目标主机上的工作目录不存在或无法访问（${cwd}）。请确认目录路径或重新挂载后重试。`
      : `Working directory is unavailable on the target Host (${cwd}). Verify the path or mount and retry.`;
  }

  if (
    code === "remote/offline" ||
    message === "Remote peer is offline." ||
    message === "Remote peer is not connected" ||
    message === "Remote peer is offline or unreachable"
  ) {
    return locale === "zh"
      ? "远端主机当前离线或连接已断开。请检查目标主机上的 CodexHost 服务与网络连接后重试。"
      : "Remote host is offline or disconnected. Check the CodexHost service and network connection on that host, then retry.";
  }

  if (code === "remote/auth-error" || message === "Remote peer rejected the access token") {
    return locale === "zh"
      ? "远端主机拒绝了访问令牌。请在「连接设备」中重新配对或刷新该主机的访问令牌。"
      : "Remote host rejected the access token. Re-pair or refresh the token in Connect Devices.";
  }

  return message;
}
