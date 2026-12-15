/**
 * POSIX remote shell command builders for managed SSH peers.
 *
 * Keeps remote `PATH` untouched for long-lived services and child agents by
 * locating a compatible Node.js binary (`>= 22.19.0`, excluding `23.x`) and
 * invoking Node-based `codexhost` entrypoints with that interpreter directly.
 */

export const SSH_MISSING_MARKER = "__CODEXHOST_SSH_MISSING__";
export const SSH_NPM_MISSING_MARKER = "__CODEXHOST_SSH_NPM_MISSING__";
export const SSH_NODE_UNSUPPORTED_MARKER = "__CODEXHOST_SSH_NODE_UNSUPPORTED__=";
export const SSH_INSTALL_VERSION_MARKER = "__CODEXHOST_SSH_INSTALLED_VERSION__=";
export const SSH_UPGRADE_RESTARTED_MARKER = "__CODEXHOST_SSH_UPGRADE_RESTARTED__";

export function posixShellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

export function parseMarkerValue(stdout: string, marker: string): string | undefined {
  for (const line of stdout.split(/\r?\n/u)) {
    const idx = line.indexOf(marker);
    if (idx >= 0) {
      const value = line.slice(idx + marker.length).trim();
      if (value) return value.slice(0, 128);
    }
  }
  return undefined;
}

/**
 * Shared POSIX `sh` helpers (written without single quotes so the whole script
 * wraps cleanly inside `sh -c '...'` across bash, zsh, dash, and fish login shells).
 *
 * Selection priority:
 * 1. `node` already on the user's current `PATH` (if compatible)
 * 2. User version-manager defaults (`nvm` default alias, `fnm` current/default,
 *    `volta`, `mise`/`asdf` shims) and standard user/Homebrew bin locations
 * 3. Highest compatible version across installed version-manager directories
 */
const REMOTE_NODE_HELPERS = [
  "_ch_max_seen_score=0",
  '_ch_max_seen_ver=""',
  "_ch_has_compat_node=0",
  '_ch_nvm=${NVM_DIR:-"$HOME/.nvm"}',
  "_ch_check_node() {",
  '  [ -n "$1" ] && [ -x "$1" ] || return 1',
  '  _ch_raw=$("$1" -v 2>/dev/null | head -n 1)',
  "  _ch_ver=${_ch_raw#v}",
  '  case "$_ch_ver" in *.*) ;; *) return 1 ;; esac',
  "  _ch_maj=${_ch_ver%%.*}",
  "  _ch_rest=${_ch_ver#*.}",
  "  _ch_min=${_ch_rest%%.*}",
  '  case "$_ch_rest" in *.*) _ch_pat=${_ch_rest#*.} ;; *) _ch_pat=0 ;; esac',
  "  _ch_pat=${_ch_pat%%-*}",
  "  _ch_pat=${_ch_pat%%+*}",
  '  case "$_ch_maj" in ""|*[!0-9]*) return 1 ;; esac',
  '  case "$_ch_min" in ""|*[!0-9]*) return 1 ;; esac',
  '  case "$_ch_pat" in ""|*[!0-9]*) _ch_pat=0 ;; esac',
  "  _ch_score=$((_ch_maj * 1000000 + _ch_min * 1000 + _ch_pat))",
  '  if [ "$_ch_score" -gt "$_ch_max_seen_score" ]; then',
  "    _ch_max_seen_score=$_ch_score",
  '    _ch_max_seen_ver="$_ch_maj.$_ch_min.$_ch_pat"',
  "  fi",
  '  if [ "$_ch_maj" -ge 24 ] || { [ "$_ch_maj" -eq 22 ] && [ "$_ch_min" -ge 19 ]; }; then',
  "    _ch_has_compat_node=1",
  "    return 0",
  "  fi",
  "  return 1",
  "}",
  "_ch_npm_for_node() {",
  '  _ch_ndir=$(dirname "$1")',
  '  if [ -x "$_ch_ndir/npm" ]; then',
  '    _ch_npm="$_ch_ndir/npm"',
  "    return 0",
  "  fi",
  '  if [ "$2" = "1" ]; then',
  "    _ch_npm=$(command -v npm 2>/dev/null || true)",
  '    if [ -n "$_ch_npm" ] && [ -x "$_ch_npm" ]; then',
  "      return 0",
  "    fi",
  "  fi",
  '  _ch_npm=""',
  "  return 1",
  "}",
  "_ch_select_node() {",
  '  _ch_node=""',
  '  _ch_npm=""',
  "  _ch_cur=$(command -v node 2>/dev/null || true)",
  '  if [ -n "$_ch_cur" ] && _ch_check_node "$_ch_cur"; then',
  '    if [ "$1" != "1" ] || _ch_npm_for_node "$_ch_cur" 1; then',
  '      _ch_node="$_ch_cur"',
  "      return 0",
  "    fi",
  "  fi",
  '  if [ -r "$_ch_nvm/alias/default" ]; then',
  '    _ch_def=$(head -n 1 "$_ch_nvm/alias/default" 2>/dev/null | tr -d " \\t\\r\\n")',
  "    _ch_hops=0",
  '    while [ -n "$_ch_def" ] && [ "$_ch_hops" -lt 4 ] && [ -r "$_ch_nvm/alias/$_ch_def" ]; do',
  '      _ch_def=$(head -n 1 "$_ch_nvm/alias/$_ch_def" 2>/dev/null | tr -d " \\t\\r\\n")',
  "      _ch_hops=$((_ch_hops + 1))",
  "    done",
  '    case "$_ch_def" in',
  "      [0-9]*|v[0-9]*)",
  '        _ch_pref="v${_ch_def#v}"',
  '        _ch_best=""',
  "        _ch_best_score=0",
  '        _ch_best_npm=""',
  '        for _ch_c in "$_ch_nvm/versions/node/$_ch_pref"/bin/node "$_ch_nvm/versions/node/$_ch_pref".*/bin/node; do',
  '          if _ch_check_node "$_ch_c"; then',
  '            if [ "$1" != "1" ] || _ch_npm_for_node "$_ch_c" 0; then',
  '              if [ "$_ch_score" -gt "$_ch_best_score" ]; then',
  '                _ch_best="$_ch_c"',
  "                _ch_best_score=$_ch_score",
  '                _ch_best_npm="$_ch_npm"',
  "              fi",
  "            fi",
  "          fi",
  "        done",
  '        if [ -n "$_ch_best" ]; then',
  '          _ch_node="$_ch_best"',
  '          _ch_npm="$_ch_best_npm"',
  "          return 0",
  "        fi",
  "        ;;",
  "    esac",
  "  fi",
  "  for _ch_c in \\",
  '    "$HOME/.fnm/current/bin/node" \\',
  '    "$HOME/.fnm/aliases/default/bin/node" \\',
  '    "$HOME/.local/share/fnm/aliases/default/bin/node" \\',
  '    "$HOME/Library/Application Support/fnm/aliases/default/bin/node" \\',
  '    "$HOME/.volta/bin/node" \\',
  '    "$HOME/.local/share/mise/shims/node" \\',
  '    "$HOME/.asdf/shims/node" \\',
  '    "$HOME/.local/bin/node" \\',
  '    "$HOME/.npm-global/bin/node"; do',
  '    if _ch_check_node "$_ch_c"; then',
  '      if [ "$1" != "1" ] || _ch_npm_for_node "$_ch_c" 0; then',
  '        _ch_node="$_ch_c"',
  "        return 0",
  "      fi",
  "    fi",
  "  done",
  '  _ch_best=""',
  "  _ch_best_score=0",
  '  _ch_best_npm=""',
  "  for _ch_c in \\",
  '    "$_ch_nvm"/versions/node/*/bin/node \\',
  '    "$HOME"/.fnm/node-versions/*/installation/bin/node \\',
  '    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \\',
  '    "$HOME/Library/Application Support/fnm"/node-versions/*/installation/bin/node \\',
  '    "$HOME"/.local/share/mise/installs/node/*/bin/node \\',
  '    "$HOME"/.asdf/installs/nodejs/*/bin/node \\',
  '    "$HOME"/.local/toolchains/node-*/bin/node; do',
  '    if _ch_check_node "$_ch_c"; then',
  '      if [ "$1" != "1" ] || _ch_npm_for_node "$_ch_c" 0; then',
  '        if [ "$_ch_score" -gt "$_ch_best_score" ]; then',
  '          _ch_best="$_ch_c"',
  "          _ch_best_score=$_ch_score",
  '          _ch_best_npm="$_ch_npm"',
  "        fi",
  "      fi",
  "    fi",
  "  done",
  '  if [ -n "$_ch_best" ]; then',
  '    _ch_node="$_ch_best"',
  '    _ch_npm="$_ch_best_npm"',
  "    return 0",
  "  fi",
  "  for _ch_c in \\",
  '    "/opt/homebrew/bin/node" \\',
  '    "/usr/local/bin/node" \\',
  '    "/opt/homebrew/opt/node@24/bin/node" \\',
  '    "/opt/homebrew/opt/node@22/bin/node" \\',
  '    "/usr/local/opt/node@24/bin/node" \\',
  '    "/usr/local/opt/node@22/bin/node"; do',
  '    if _ch_check_node "$_ch_c"; then',
  '      if [ "$1" != "1" ] || _ch_npm_for_node "$_ch_c" 0; then',
  '        _ch_node="$_ch_c"',
  "        return 0",
  "      fi",
  "    fi",
  "  done",
  '  _ch_best=""',
  "  _ch_best_score=0",
  '  _ch_best_npm=""',
  '  for _ch_c in "/usr/local/n/versions/node"/*/bin/node; do',
  '    if _ch_check_node "$_ch_c"; then',
  '      if [ "$1" != "1" ] || _ch_npm_for_node "$_ch_c" 0; then',
  '        if [ "$_ch_score" -gt "$_ch_best_score" ]; then',
  '          _ch_best="$_ch_c"',
  "          _ch_best_score=$_ch_score",
  '          _ch_best_npm="$_ch_npm"',
  "        fi",
  "      fi",
  "    fi",
  "  done",
  '  if [ -n "$_ch_best" ]; then',
  '    _ch_node="$_ch_best"',
  '    _ch_npm="$_ch_best_npm"',
  "    return 0",
  "  fi",
  "  return 1",
  "}",
  "_ch_is_node_script() {",
  '  _ch_hdr=$(dd if="$1" bs=128 count=1 2>/dev/null | tr -d "\\000" | head -n 1)',
  '  case "$_ch_hdr" in',
  '    "#!"*node*) return 0 ;;',
  "    *) return 1 ;;",
  "  esac",
  "}",
].join("\n");

function wrapPosixSh(script: string, args: readonly string[] = []): string {
  if (args.length === 0) {
    return `sh -c ${posixShellQuote(script)}`;
  }
  return `sh -c ${posixShellQuote(script)} _ ${args.map(posixShellQuote).join(" ")}`;
}

export function buildRemoteHandshakeCommand(remoteDataDir?: string): string {
  const script = [
    REMOTE_NODE_HELPERS,
    "_ch_select_node 0 || true",
    '_ch_bin=""',
    'if [ -n "$_ch_node" ]; then',
    '  _ch_ndir=$(dirname "$_ch_node")',
    '  if [ -x "$_ch_ndir/codexhost" ]; then',
    '    _ch_bin="$_ch_ndir/codexhost"',
    '  elif [ -x "$_ch_ndir/npm" ]; then',
    '    _ch_prefix=$(PATH="$_ch_ndir:$PATH" "$_ch_ndir/npm" prefix -g 2>/dev/null || true)',
    '    if [ -n "$_ch_prefix" ] && [ -x "$_ch_prefix/bin/codexhost" ]; then',
    '      _ch_bin="$_ch_prefix/bin/codexhost"',
    "    fi",
    "  fi",
    "fi",
    'if [ -z "$_ch_bin" ]; then',
    "  _ch_bin=$(command -v codexhost 2>/dev/null || true)",
    "fi",
    'if [ -z "$_ch_bin" ]; then',
    "  for _ch_b in \\",
    '    "$HOME/.local/bin/codexhost" \\',
    '    "/Applications/codexhost.app/Contents/MacOS/codexhost" \\',
    '    "$HOME/Applications/codexhost.app/Contents/MacOS/codexhost" \\',
    '    "$HOME/.npm-global/bin/codexhost" \\',
    '    "/usr/local/bin/codexhost" \\',
    '    "/opt/homebrew/bin/codexhost" \\',
    '    "$HOME/.volta/bin/codexhost" \\',
    '    "$HOME/.local/share/mise/shims/codexhost" \\',
    '    "$HOME/.asdf/shims/codexhost" \\',
    '    "$HOME/.fnm/current/bin/codexhost" \\',
    '    "$HOME/.fnm/aliases/default/bin/codexhost" \\',
    '    "$HOME/.local/share/fnm/aliases/default/bin/codexhost" \\',
    '    "$HOME/Library/Application Support/fnm/aliases/default/bin/codexhost"; do',
    '    if [ -x "$_ch_b" ]; then',
    '      _ch_bin="$_ch_b"',
    "      break",
    "    fi",
    "  done",
    "fi",
    'if [ -z "$_ch_bin" ]; then',
    '  _ch_best_b=""',
    '  _ch_best_b_node=""',
    "  _ch_best_b_score=0",
    '  _ch_fallback_b=""',
    "  for _ch_b in \\",
    '    "$_ch_nvm"/versions/node/*/bin/codexhost \\',
    '    "$HOME"/.fnm/node-versions/*/installation/bin/codexhost \\',
    '    "$HOME"/.local/share/fnm/node-versions/*/installation/bin/codexhost \\',
    '    "$HOME/Library/Application Support/fnm"/node-versions/*/installation/bin/codexhost \\',
    '    "$HOME"/.local/share/mise/installs/node/*/bin/codexhost \\',
    '    "$HOME"/.asdf/installs/nodejs/*/bin/codexhost \\',
    '    "/usr/local/n/versions/node"/*/bin/codexhost; do',
    '    if [ -x "$_ch_b" ]; then',
    '      _ch_bdir=$(dirname "$_ch_b")',
    '      if _ch_check_node "$_ch_bdir/node"; then',
    '        if [ "$_ch_score" -gt "$_ch_best_b_score" ]; then',
    '          _ch_best_b="$_ch_b"',
    '          _ch_best_b_node="$_ch_bdir/node"',
    "          _ch_best_b_score=$_ch_score",
    "        fi",
    '      elif [ -z "$_ch_fallback_b" ]; then',
    '        _ch_fallback_b="$_ch_b"',
    "      fi",
    "    fi",
    "  done",
    '  if [ -n "$_ch_best_b" ]; then',
    '    _ch_bin="$_ch_best_b"',
    '    _ch_node="$_ch_best_b_node"',
    '  elif [ -n "$_ch_fallback_b" ]; then',
    '    _ch_bin="$_ch_fallback_b"',
    "  fi",
    "fi",
    'if [ -z "$_ch_bin" ] && command -v npm >/dev/null 2>&1; then',
    "  _ch_prefix=$(npm prefix -g 2>/dev/null || true)",
    '  if [ -n "$_ch_prefix" ] && [ -x "$_ch_prefix/bin/codexhost" ]; then',
    '    _ch_bin="$_ch_prefix/bin/codexhost"',
    "  fi",
    "fi",
    'if [ -z "$_ch_bin" ]; then',
    `  printf "${SSH_MISSING_MARKER}\\n"`,
    "  exit 127",
    "fi",
    'if _ch_is_node_script "$_ch_bin"; then',
    '  if [ -n "$_ch_node" ]; then',
    '    if [ -n "${1:-}" ]; then',
    '      exec "$_ch_node" "$_ch_bin" web ssh-handshake --json --data "$1"',
    "    else",
    '      exec "$_ch_node" "$_ch_bin" web ssh-handshake --json',
    "    fi",
    '  elif [ -n "$_ch_max_seen_ver" ]; then',
    `    printf "${SSH_NODE_UNSUPPORTED_MARKER}%s\\n" "$_ch_max_seen_ver"`,
    "    exit 1",
    "  fi",
    "fi",
    'if [ -n "${1:-}" ]; then',
    '  exec "$_ch_bin" web ssh-handshake --json --data "$1"',
    "else",
    '  exec "$_ch_bin" web ssh-handshake --json',
    "fi",
  ].join("\n");

  return remoteDataDir ? wrapPosixSh(script, [remoteDataDir]) : wrapPosixSh(script);
}

const SELF_HOSTED_LINUX_INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-linux.sh";
const SELF_HOSTED_MACOS_INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-macos.sh";

const SELF_HOSTED_SSH_INSTALL_SNIPPET = [
  '_ch_ver="${1:-}"',
  'if [ "$_ch_ver" = "latest" ]; then _ch_ver=""; fi',
  '_ch_os=$(uname -s 2>/dev/null || echo "")',
  "command -v curl >/dev/null 2>&1 || { echo 'curl is required on the remote host to install CodexHost' >&2; exit 127; }",
  "command -v bash >/dev/null 2>&1 || { echo 'bash is required on the remote host to install CodexHost' >&2; exit 127; }",
  'case "$_ch_os" in',
  "  Linux)",
  '    if [ -n "$_ch_ver" ]; then',
  `      curl -fsSL "${SELF_HOSTED_LINUX_INSTALL_SCRIPT_URL}" | bash -s -- --version "$_ch_ver" || exit $?`,
  "    else",
  `      curl -fsSL "${SELF_HOSTED_LINUX_INSTALL_SCRIPT_URL}" | bash || exit $?`,
  "    fi",
  '    _ch_bin=""',
  '    if [ -x "$HOME/.local/bin/codexhost" ]; then',
  '      _ch_bin="$HOME/.local/bin/codexhost"',
  "    else",
  "      _ch_bin=$(command -v codexhost 2>/dev/null || true)",
  "    fi",
  "    ;;",
  "  Darwin)",
  '    if [ -n "$_ch_ver" ]; then',
  `      CODEXHOST_VERSION="$_ch_ver" bash -c 'curl -fsSL "${SELF_HOSTED_MACOS_INSTALL_SCRIPT_URL}" | bash' || exit $?`,
  "    else",
  `      curl -fsSL "${SELF_HOSTED_MACOS_INSTALL_SCRIPT_URL}" | bash || exit $?`,
  "    fi",
  '    _ch_bin=""',
  '    if [ -n "${CODEXHOST_INSTALL_DIR:-}" ] && [ -x "${CODEXHOST_INSTALL_DIR}/codexhost.app/Contents/MacOS/codexhost" ]; then',
  '      _ch_bin="${CODEXHOST_INSTALL_DIR}/codexhost.app/Contents/MacOS/codexhost"',
  "    fi",
  '    if [ -z "$_ch_bin" ]; then',
  '      for _ch_c in "/Applications/codexhost.app/Contents/MacOS/codexhost" "$HOME/Applications/codexhost.app/Contents/MacOS/codexhost" "$HOME/.local/bin/codexhost"; do',
  '        if [ -x "$_ch_c" ]; then',
  '          _ch_bin="$_ch_c"',
  "          break",
  "        fi",
  "      done",
  "    fi",
  '    if [ -z "$_ch_bin" ]; then',
  "      _ch_bin=$(command -v codexhost 2>/dev/null || true)",
  "    fi",
  "    ;;",
  "  *)",
  '    echo "Unsupported remote OS for SSH install: $_ch_os" >&2',
  "    exit 1",
  "    ;;",
  "esac",
  'if [ -z "$_ch_bin" ]; then',
  "  exit 1",
  "fi",
].join("\n");

export function buildRemoteInstallCommand(version?: string): string {
  const targetVersion = version && version !== "latest" ? version : "";
  const script = [
    SELF_HOSTED_SSH_INSTALL_SNIPPET,
    '"$_ch_bin" web ssh-handshake --help >/dev/null || exit $?',
    '_ch_ver_out=$("$_ch_bin" --version) || exit $?',
    '_ch_ver_line=$(printf "%s\\n" "$_ch_ver_out" | head -n 1)',
    `printf "${SSH_INSTALL_VERSION_MARKER}%s\\n" "$_ch_ver_line"`,
  ].join("\n");

  return wrapPosixSh(script, [targetVersion]);
}

/**
 * Upgrade CodexHost on an SSH-managed remote host from our verified self-hosted GitHub Releases
 * (`xuchangzhen/codex-host`) and restart its background Web + Host services via
 * `codexhost web --background`.
 */
export function buildRemoteUpgradeCommand(version?: string, remoteDataDir?: string): string {
  const targetVersion = version && version !== "latest" ? version : "";
  const script = [
    SELF_HOSTED_SSH_INSTALL_SNIPPET,
    '_ch_data="${2:-}"',
    'if [ -n "$_ch_data" ]; then',
    '  case "$_ch_data" in',
    "    /*) ;;",
    '    *) mkdir -p -- "$_ch_data" && _ch_data=$(CDPATH= cd -- "$_ch_data" && pwd) || exit $? ;;',
    "  esac",
    "fi",
    '_ch_ver_out=$("$_ch_bin" --version) || exit $?',
    'if [ -n "$_ch_data" ]; then',
    '  "$_ch_bin" web --background --data "$_ch_data" || exit $?',
    "else",
    '  "$_ch_bin" web --background || exit $?',
    "fi",
    '_ch_ver_line=$(printf "%s\\n" "$_ch_ver_out" | head -n 1)',
    `printf "${SSH_INSTALL_VERSION_MARKER}%s\\n" "$_ch_ver_line"`,
    `printf "${SSH_UPGRADE_RESTARTED_MARKER}\\n"`,
  ].join("\n");

  return remoteDataDir
    ? wrapPosixSh(script, [targetVersion, remoteDataDir])
    : wrapPosixSh(script, [targetVersion]);
}
