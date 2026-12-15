#!/usr/bin/env bash
set -euo pipefail

# CodexHost Linux headless installer / upgrader.
# Downloads the verified linux-x64 / linux-arm64 release archive exclusively from
# xuchangzhen/codex-host GitHub Releases, atomically replaces the installation
# directory (default ~/.local/share/codexhost), links ~/.local/bin/codexhost,
# and preserves all user data under ~/.codexhost.

OFFICIAL_REPO="xuchangzhen/codex-host"

REPO="${CODEXHOST_RELEASE_REPO:-$OFFICIAL_REPO}"
VERSION="${CODEXHOST_VERSION:-}"
INSTALL_DIR="${CODEXHOST_INSTALL_DIR:-${HOME}/.local/share/codexhost}"
BIN_DIR="${CODEXHOST_BIN_DIR:-${HOME}/.local/bin}"
RESTART_WEB=0

TMP_DIR=""
STAGED_DIR=""
BACKUP_DIR=""

die() {
  echo "codexhost install-linux: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
CodexHost Linux Headless Installer & Upgrader

Usage:
  curl -fsSL https://raw.githubusercontent.com/xuchangzhen/codex-host/custom/daily/scripts/install-linux.sh | bash
  bash install-linux.sh [options]

Options:
  --version <ver>       Install a specific version (e.g. 1.0.0 or v1.0.0)
  --install-dir <dir>   Target installation directory (default: ~/.local/share/codexhost)
  --bin-dir <dir>       Directory for the codexhost symlink (default: ~/.local/bin)
  --restart-web         Restart background headless web service after install (`codexhost web --background`)
  -h, --help            Show this help message
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || die "--version requires a value"
        VERSION="$2"
        shift 2
        ;;
      --install-dir)
        [[ $# -ge 2 ]] || die "--install-dir requires a value"
        INSTALL_DIR="$2"
        shift 2
        ;;
      --bin-dir)
        [[ $# -ge 2 ]] || die "--bin-dir requires a value"
        BIN_DIR="$2"
        shift 2
        ;;
      --restart-web)
        RESTART_WEB=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "unknown argument: $1"
        ;;
    esac
  done
}

is_valid_version() {
  local version="$1"
  local pattern='^[0-9A-Za-z._+-]+$'
  [[ -n "$version" && "$version" =~ $pattern && "$version" != *".."* ]]
}

is_valid_sha256() {
  local digest="$1"
  local pattern='^[0-9a-fA-F]{64}$'
  [[ "$digest" =~ $pattern ]]
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print tolower($1) }'
  else
    die "no SHA-256 utility found (need sha256sum or shasum)"
  fi
}

detect_arch() {
  local machine
  machine="$(uname -m)"
  case "$machine" in
    x86_64|amd64) echo "x64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) die "unsupported Linux architecture: $machine" ;;
  esac
}

extract_json_string_field() {
  local file="$1"
  local key="$2"
  awk -v target_key="$key" '
    BEGIN {
      in_str = 0; esc = 0; str_buf = ""; capture = 0
      depth = 0; arr_depth = 0
      expect_key = 0; expect_val = 0; cur_key = ""
    }
    {
      line = $0
      n = length(line)
      for (i = 1; i <= n; i++) {
        c = substr(line, i, 1)
        if (in_str) {
          if (esc) {
            if (capture) str_buf = str_buf c
            esc = 0
          } else if (c == "\\") {
            esc = 1
          } else if (c == "\"") {
            in_str = 0
            if (depth == 1 && arr_depth == 0) {
              if (expect_key) {
                cur_key = str_buf
                expect_key = 0
              } else if (expect_val) {
                if (cur_key == target_key) {
                  print str_buf
                  exit 0
                }
                expect_val = 0
              }
            }
            str_buf = ""
            capture = 0
          } else {
            if (capture) str_buf = str_buf c
          }
          continue
        }
        if (c == " " || c == "\t" || c == "\r") continue
        if (c == "\"") {
          in_str = 1; esc = 0; str_buf = ""
          capture = (depth == 1 && arr_depth == 0 && (expect_key || (expect_val && cur_key == target_key)))
        } else if (c == "{") {
          if (depth == 1 && arr_depth == 0 && expect_val) expect_val = 0
          depth++
          if (depth == 1 && arr_depth == 0) {
            expect_key = 1; expect_val = 0; cur_key = ""
          }
        } else if (c == "}") {
          if (depth > 0) depth--
          if (depth == 1 && arr_depth == 0) expect_val = 0
        } else if (c == "[") {
          if (depth == 1 && arr_depth == 0 && expect_val) expect_val = 0
          arr_depth++
        } else if (c == "]") {
          if (arr_depth > 0) arr_depth--
          if (depth == 1 && arr_depth == 0) expect_val = 0
        } else if (depth == 1 && arr_depth == 0) {
          if (c == ":") expect_val = 1
          else if (c == ",") { expect_key = 1; expect_val = 0; cur_key = "" }
          else if (expect_val) expect_val = 0
        }
      }
    }
  ' "$file"
}

extract_manifest_asset_sha256() {
  local file="$1"
  local asset_name="$2"
  awk -v target_name="$asset_name" '
    BEGIN {
      in_str = 0; esc = 0; str_buf = ""; capture = 0
      depth = 0; arr_depth = 0
      expect_key = 0; expect_val = 0; cur_key = ""
      in_assets = 0
      a_expect_key = 0; a_expect_val = 0; a_key = ""
      obj_name = ""; obj_sha = ""
    }
    {
      line = $0
      n = length(line)
      for (i = 1; i <= n; i++) {
        c = substr(line, i, 1)
        if (in_str) {
          if (esc) {
            if (capture) str_buf = str_buf c
            esc = 0
          } else if (c == "\\") {
            esc = 1
          } else if (c == "\"") {
            in_str = 0
            if (depth == 1 && arr_depth == 0) {
              if (expect_key) { cur_key = str_buf; expect_key = 0 }
              else if (expect_val) expect_val = 0
            } else if (in_assets && depth == 2 && arr_depth == 1) {
              if (a_expect_key) { a_key = str_buf; a_expect_key = 0 }
              else if (a_expect_val) {
                if (a_key == "name") obj_name = str_buf
                else if (a_key == "sha256") obj_sha = str_buf
                a_expect_val = 0
              }
            }
            str_buf = ""; capture = 0
          } else {
            if (capture) str_buf = str_buf c
          }
          continue
        }
        if (c == " " || c == "\t" || c == "\r") continue
        if (c == "\"") {
          in_str = 1; esc = 0; str_buf = ""
          capture = (depth == 1 && arr_depth == 0 && expect_key) || \
                    (in_assets && depth == 2 && arr_depth == 1 && \
                     (a_expect_key || (a_expect_val && (a_key == "name" || a_key == "sha256"))))
        } else if (c == "{") {
          if (depth == 1 && arr_depth == 0 && expect_val) expect_val = 0
          else if (in_assets && depth == 2 && arr_depth == 1 && a_expect_val) a_expect_val = 0
          depth++
          if (depth == 1 && arr_depth == 0) { expect_key = 1; expect_val = 0; cur_key = "" }
          else if (in_assets && depth == 2 && arr_depth == 1) {
            a_expect_key = 1; a_expect_val = 0; a_key = ""; obj_name = ""; obj_sha = ""
          }
        } else if (c == "}") {
          if (in_assets && depth == 2 && arr_depth == 1) {
            if (obj_name == target_name && obj_sha != "") {
              print tolower(obj_sha)
              exit 0
            }
            obj_name = ""; obj_sha = ""; a_expect_key = 0; a_expect_val = 0; a_key = ""
          }
          if (depth > 0) depth--
          if (depth == 1 && arr_depth == 0) expect_val = 0
          else if (in_assets && depth == 2 && arr_depth == 1) a_expect_val = 0
        } else if (c == "[") {
          if (depth == 1 && arr_depth == 0 && expect_val) {
            if (cur_key == "assets") in_assets = 1
            expect_val = 0
          } else if (in_assets && depth == 2 && arr_depth == 1 && a_expect_val) a_expect_val = 0
          arr_depth++
        } else if (c == "]") {
          if (in_assets && depth == 1 && arr_depth == 1) in_assets = 0
          if (arr_depth > 0) arr_depth--
          if (depth == 1 && arr_depth == 0) expect_val = 0
          else if (in_assets && depth == 2 && arr_depth == 1) a_expect_val = 0
        } else if (depth == 1 && arr_depth == 0) {
          if (c == ":") expect_val = 1
          else if (c == ",") { expect_key = 1; expect_val = 0; cur_key = "" }
          else if (expect_val) expect_val = 0
        } else if (in_assets && depth == 2 && arr_depth == 1) {
          if (c == ":") a_expect_val = 1
          else if (c == ",") { a_expect_key = 1; a_expect_val = 0; a_key = "" }
          else if (a_expect_val) a_expect_val = 0
        }
      }
    }
  ' "$file"
}

fetch_metadata() {
  local url="$1"
  local dest="$2"
  rm -f "$dest"
  curl -fsSL --connect-timeout 6 --max-time 15 "$url" -o "$dest" 2>/dev/null
}

resolve_version() {
  if [[ -n "$VERSION" ]]; then
    local explicit="${VERSION#v}"
    if ! is_valid_version "$explicit"; then
      die "invalid version: ${VERSION}"
    fi
    echo "$explicit"
    return
  fi

  local tmp_meta
  tmp_meta="$(mktemp "${TMPDIR:-/tmp}/codexhost-linux-meta.XXXXXX")"
  local tag="" version=""
  if fetch_metadata "https://api.github.com/repos/${REPO}/releases/latest" "$tmp_meta"; then
    tag="$(extract_json_string_field "$tmp_meta" "tag_name")"
    version="${tag#v}"
    if is_valid_version "$version"; then
      rm -f "$tmp_meta"
      echo "$version"
      return
    fi
  fi
  rm -f "$tmp_meta"
  die "could not determine latest release version from https://api.github.com/repos/${REPO}/releases/latest"
}

resolve_expected_sha256() {
  local tag="$1"
  local archive_name="$2"
  local work_dir="$3"
  local manifest_file="${work_dir}/release-manifest.json"
  local sums_file="${work_dir}/SHA256SUMS.txt"
  local sha="" manifest_tag=""

  if fetch_metadata "https://github.com/${REPO}/releases/download/${tag}/release-manifest.json" "$manifest_file"; then
    manifest_tag="$(extract_json_string_field "$manifest_file" "tagName")"
    if [[ -z "$manifest_tag" || "$manifest_tag" == "$tag" ]]; then
      sha="$(extract_manifest_asset_sha256 "$manifest_file" "$archive_name")"
      if is_valid_sha256 "$sha"; then
        printf '%s\n' "$sha" | tr '[:upper:]' '[:lower:]'
        return 0
      fi
    fi
  fi

  if fetch_metadata "https://github.com/${REPO}/releases/download/${tag}/SHA256SUMS.txt" "$sums_file"; then
    sha="$(awk -v file="$archive_name" '$2 == file || $2 == "*" file { print tolower($1); exit }' "$sums_file")"
    if is_valid_sha256 "$sha"; then
      echo "$sha"
      return 0
    fi
  fi

  return 1
}

download_and_verify_archive() {
  local tag="$1"
  local archive_name="$2"
  local archive_path="$3"
  local expected_sha="${4:-}"
  local url="https://github.com/${REPO}/releases/download/${tag}/${archive_name}"
  local actual_sha=""

  if ! is_valid_sha256 "$expected_sha"; then
    die "refusing to install ${archive_name}: missing or invalid SHA-256 checksum for ${REPO} release ${tag}"
  fi

  rm -f "$archive_path"
  if ! curl -fL --connect-timeout 10 --progress-bar "$url" -o "$archive_path"; then
    rm -f "$archive_path"
    die "failed to download ${url}"
  fi

  actual_sha="$(sha256_file "$archive_path")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    rm -f "$archive_path"
    die "SHA-256 mismatch for ${archive_name} (expected ${expected_sha}, got ${actual_sha})"
  fi
  echo "==> Verified SHA-256 checksum."
}

cleanup() {
  if [[ -n "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
  if [[ -n "$STAGED_DIR" ]]; then
    rm -rf "$STAGED_DIR"
  fi
}

main() {
  parse_args "$@"

  if [[ "$(uname -s)" != "Linux" ]]; then
    die "this installer is for Linux only"
  fi

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/codexhost-linux-install.XXXXXX")"
  trap cleanup EXIT

  local arch resolved_version tag archive_name archive_path expected_sha install_parent extracted_root
  arch="$(detect_arch)"
  resolved_version="$(resolve_version)"
  tag="v${resolved_version}"
  archive_name="codexhost-${resolved_version}-linux-${arch}.tar.gz"
  archive_path="${TMP_DIR}/${archive_name}"

  echo "==> Downloading CodexHost ${tag} (linux-${arch}) from ${REPO}..."
  if ! expected_sha="$(resolve_expected_sha256 "$tag" "$archive_name" "$TMP_DIR")" || ! is_valid_sha256 "$expected_sha"; then
    die "could not retrieve verified SHA-256 checksum for ${archive_name} from ${REPO} release ${tag}"
  fi
  download_and_verify_archive "$tag" "$archive_name" "$archive_path" "$expected_sha"

  install_parent="$(dirname "$INSTALL_DIR")"
  mkdir -p "$install_parent" "$BIN_DIR"
  STAGED_DIR="${install_parent}/.codexhost-install-$$"
  BACKUP_DIR="${install_parent}/.codexhost-backup-$$"
  rm -rf "$STAGED_DIR"
  mkdir -p "$STAGED_DIR"

  echo "==> Extracting to ${INSTALL_DIR}..."
  tar --extract --gzip --no-same-owner --file "$archive_path" --directory "$STAGED_DIR"

  extracted_root="${STAGED_DIR}/codexhost-${resolved_version}-linux-${arch}"
  if [[ ! -d "$extracted_root" ]]; then
    extracted_root="$(find "$STAGED_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  fi
  if [[ -z "$extracted_root" || ! -x "${extracted_root}/bin/codexhost" || ! -f "${extracted_root}/app/codexhost-distribution.json" ]]; then
    die "invalid Linux release archive layout inside ${archive_name}"
  fi

  if [[ -e "$INSTALL_DIR" ]]; then
    rm -rf "$BACKUP_DIR"
    mv "$INSTALL_DIR" "$BACKUP_DIR"
  fi
  if ! mv "$extracted_root" "$INSTALL_DIR"; then
    if [[ -e "$BACKUP_DIR" ]]; then
      mv "$BACKUP_DIR" "$INSTALL_DIR" || true
    fi
    die "failed to activate installation at ${INSTALL_DIR}"
  fi
  rm -rf "$BACKUP_DIR" "$STAGED_DIR"
  STAGED_DIR=""

  ln -sfn "${INSTALL_DIR}/bin/codexhost" "${BIN_DIR}/codexhost"

  echo ""
  echo "CodexHost ${tag} installed to ${INSTALL_DIR}"
  echo "Launcher symlink: ${BIN_DIR}/codexhost"
  echo "User data in ~/.codexhost was preserved."

  if [[ "$RESTART_WEB" == "1" ]]; then
    echo "==> Restarting headless Web + Host service..."
    "${BIN_DIR}/codexhost" web --background
  else
    echo "To start or restart the headless service when ready, run:"
    echo "  ${BIN_DIR}/codexhost web --background"
  fi
}

if [[ "${BASH_SOURCE[0]:-}" == "$0" || -z "${BASH_SOURCE[0]:-}" ]]; then
  main "$@"
fi
