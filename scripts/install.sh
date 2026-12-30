#!/bin/sh
# Install the Bento CLI from a GitHub release. It brings its own Node.js and Postgres.
# curl -fsSL https://usebento.ai/install.sh | sh
# Pin a release: sh install.sh v1.2.3
set -eu

# Stamped by package-cli.mjs so a release's installer always selects that release.
RELEASE_VERSION=""
REPO="${BENTO_GITHUB_REPO:-collective-sw/bento}"
VERSION="${1:-${BENTO_VERSION:-$RELEASE_VERSION}}"

err() { echo "error: $*" >&2; exit 1; }
for command in curl tar; do
  command -v "$command" >/dev/null 2>&1 || err "$command is required"
done
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c 1-64
}
# The first string value of a key in a JSON file or stream.
json_string() { grep -o "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/'; }

OS="$(uname -s)"
ARCH="$(uname -m)"
# A shell under Rosetta calls an Apple Silicon Mac x86_64.
if [ "$OS" = Darwin ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then ARCH=arm64; fi
case "$OS-$ARCH" in
  Darwin-arm64) PLATFORM=darwin-arm64 ;;
  Darwin-x86_64) PLATFORM=darwin-x64 ;;
  Linux-aarch64|Linux-arm64) PLATFORM=linux-arm64 ;;
  Linux-x86_64|Linux-amd64) PLATFORM=linux-x64 ;;
  *) err "Unsupported platform: $OS $ARCH. Use macOS or Linux (x64 or arm64)." ;;
esac
if [ "$OS" = Linux ] && ls /lib/ld-musl-* >/dev/null 2>&1; then
  err "This release requires glibc Linux. Alpine/musl is not supported."
fi

if [ -z "$VERSION" ]; then
  # Check the download separately. POSIX sh does not provide pipefail.
  RELEASE_METADATA="$(curl --fail --silent --show-error --location --retry 3 \
    "https://api.github.com/repos/$REPO/releases/latest")" \
    || err "Could not resolve the latest release for $REPO. Specify a version explicitly."
  VERSION="$(printf '%s' "$RELEASE_METADATA" | json_string tag_name)"
  [ -n "$VERSION" ] || err "Could not resolve the latest release for $REPO. Specify a version explicitly."
fi
case "$VERSION" in *[!0-9A-Za-z.-]*) VERSION_OK="" ;; *) VERSION_OK=1 ;; esac
[ -n "$VERSION_OK" ] && printf '%s\n' "$VERSION" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$' \
  || err "Invalid version. Use a tag such as v1.2.3 or v1.2.3-rc.1."

if [ "${BENTO_UPDATE:-}" = 1 ] && [ -f "${BENTO_INSTALL_DIR:-}/package.json" ]; then
  CURRENT_VERSION="$(json_string version < "$BENTO_INSTALL_DIR/package.json")"
  if [ "$CURRENT_VERSION" = "${VERSION#v}" ]; then
    echo "Bento $CURRENT_VERSION is already up to date."
    exit 0
  fi
fi

ASSET="bento-cli-$VERSION-$PLATFORM.tar.gz"
RELEASE_URL="https://github.com/$REPO/releases/download/$VERSION"
TMP="$(mktemp -d)"
STAGING=""
BACKUP=""
LINK_STAGING=""
cleanup() {
  rm -rf "$TMP"
  if [ -n "$STAGING" ]; then rm -rf "$STAGING"; fi
  if [ -n "$LINK_STAGING" ]; then rm -f "$LINK_STAGING"; fi
  if [ -n "$BACKUP" ] && [ -d "$BACKUP" ]; then
    if [ ! -e "$INSTALL_ROOT" ]; then mv "$BACKUP" "$INSTALL_ROOT"; else rm -rf "$BACKUP"; fi
  fi
}
trap cleanup 0

echo "Downloading Bento $VERSION for $PLATFORM"
# stdin is a pipe for curl | sh, so detect the terminal on curl's stderr.
# Keep redirected output and CI logs free of animated progress frames.
if [ -t 2 ] && [ "${TERM:-dumb}" != dumb ]; then
  curl --fail --progress-bar --show-error --location --retry 3 "$RELEASE_URL/$ASSET" -o "$TMP/$ASSET"
else
  curl --fail --silent --show-error --location --retry 3 "$RELEASE_URL/$ASSET" -o "$TMP/$ASSET"
fi
curl --fail --silent --show-error --location --retry 3 "$RELEASE_URL/SHA256SUMS" -o "$TMP/SHA256SUMS"
echo "Verifying download..."
EXPECTED="$(awk -v name="$ASSET" '$2 == name { print $1; exit }' "$TMP/SHA256SUMS")"
if [ "${#EXPECTED}" -ne 64 ] || [ "$EXPECTED" != "$(sha256 "$TMP/$ASSET")" ]; then
  err "Release checksum verification failed. The existing installation was not changed."
fi

if [ -n "${BENTO_INSTALL_DIR:-}" ]; then
  INSTALL_ROOT="$BENTO_INSTALL_DIR"
  BIN_DIR="${BENTO_BIN_DIR:-${HOME}/.local/bin}"
elif [ -w /usr/local/lib ] && [ -w /usr/local/bin ]; then
  INSTALL_ROOT="/usr/local/lib/bento"
  BIN_DIR="${BENTO_BIN_DIR:-/usr/local/bin}"
else
  INSTALL_ROOT="${HOME}/.local/lib/bento"
  BIN_DIR="${BENTO_BIN_DIR:-${HOME}/.local/bin}"
fi
# Resolve relative overrides before creating the installed command's symlink.
mkdir -p "$(dirname "$INSTALL_ROOT")" "$BIN_DIR"
INSTALL_ROOT="$(cd "$(dirname "$INSTALL_ROOT")" && pwd)/$(basename "$INSTALL_ROOT")"
BIN_DIR="$(cd "$BIN_DIR" && pwd)"
case "$INSTALL_ROOT" in
  /|*/.|*/..|/usr|/usr/local|/usr/local/lib|"$HOME"|"$BIN_DIR") err "Choose a dedicated directory for BENTO_INSTALL_DIR." ;;
esac
[ ! -L "$INSTALL_ROOT" ] || err "BENTO_INSTALL_DIR must be a directory, not a symlink."
[ ! -e "$INSTALL_ROOT" ] || [ -d "$INSTALL_ROOT" ] || err "BENTO_INSTALL_DIR is not a directory."
if [ -d "$INSTALL_ROOT" ] && [ -n "$(ls -A "$INSTALL_ROOT")" ]; then
  # Installs before the terminal board was removed were named @bento/tui.
  NAME="$(json_string name 2>/dev/null < "$INSTALL_ROOT/package.json" || true)"
  [ "$NAME" = "@bento/cli" ] || [ "$NAME" = "@bento/tui" ] \
    || err "BENTO_INSTALL_DIR contains files from another application. Choose a dedicated directory."
fi
[ -w "$(dirname "$INSTALL_ROOT")" ] && [ -w "$BIN_DIR" ] \
  || err "Install paths are not writable. Set BENTO_INSTALL_DIR and BENTO_BIN_DIR to user-owned directories."
[ ! -d "$BIN_DIR/bento" ] || err "$BIN_DIR/bento is a directory. Choose another BENTO_BIN_DIR."

STAGING="$(mktemp -d "$(dirname "$INSTALL_ROOT")/.bento-install.XXXXXX")"
# Extract onto the destination filesystem once. Copying the unpacked dependency
# tree from TMP used to duplicate every file before the atomic rename.
echo "Extracting Bento..."
# mktemp makes it private, and an install by root is for every account.
chmod 755 "$STAGING"
tar -xzf "$TMP/$ASSET" -C "$STAGING" --strip-components=1
[ -f "$STAGING/dist/cli.js" ] && [ -x "$STAGING/bento" ] || err "The release archive is missing the CLI."
[ -x "$STAGING/bin/node" ] || command -v node >/dev/null 2>&1 \
  || err "Bento $VERSION does not include Node.js. Install a newer release, or install Node.js 22.19 or newer first."
echo "Checking installation..."
INSTALLED_VERSION="$("$STAGING/bento" --version)" || err "The downloaded CLI could not start."
[ "$INSTALLED_VERSION" = "$VERSION" ] || err "The downloaded CLI reports the wrong version: $INSTALLED_VERSION"
printf '{"version":1,"binDir":"%s"}\n' "$(printf '%s' "$BIN_DIR" | sed 's/[\\"]/\\&/g')" > "$STAGING/.bento-install.json"
LINK_STAGING="$BIN_DIR/.bento-link-$(basename "$STAGING")"
ln -s "$INSTALL_ROOT/bento" "$LINK_STAGING"
if [ -d "$INSTALL_ROOT" ]; then
  BACKUP="$STAGING.previous"
  mv "$INSTALL_ROOT" "$BACKUP"
fi
mv "$STAGING" "$INSTALL_ROOT"
STAGING=""
mv -f "$LINK_STAGING" "$BIN_DIR/bento"
LINK_STAGING=""

# Root, or sudo that asks for no password: this never prompts.
as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi </dev/null >/dev/null 2>&1
}
# Bento works in git checkouts, and a new server often has no git.
if [ "$OS" = Linux ] && ! command -v git >/dev/null 2>&1; then
  if as_root true; then
    echo "Installing git..."
    if command -v apt-get >/dev/null 2>&1; then
      as_root apt-get update || true
      as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y git || true
    elif command -v dnf >/dev/null 2>&1; then as_root dnf install -y git || true
    elif command -v yum >/dev/null 2>&1; then as_root yum install -y git || true
    fi
  fi
  command -v git >/dev/null 2>&1 || echo "Bento works in git checkouts. Install git before you start it."
fi
# A command the shell cannot find is no use to the next step, so link it where it looks.
if [ "$BIN_DIR" = "$HOME/.local/bin" ] && [ -z "${BENTO_BIN_DIR:-}" ] && [ ! -e /usr/local/bin/bento ]; then
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *:/usr/local/bin:*) if as_root ln -s "$BIN_DIR/bento" /usr/local/bin/bento; then LINKED=1; fi ;;
  esac
fi

echo "Installed Bento $VERSION"
echo "  files: $INSTALL_ROOT"
echo "  command: $BIN_DIR/bento"
case ":$PATH:" in
  *":$BIN_DIR:"*) echo "Run: bento --help" ;;
  *)
    if [ -n "${LINKED:-}" ]; then echo "Run: bento --help"; else
      echo "Your shell does not find bento yet. Run this, and add it to your shell profile:"
      echo "  export PATH=\"$BIN_DIR:\$PATH\""
    fi ;;
esac
if [ "${BENTO_UPDATE:-}" = 1 ]; then
  echo "Restart Bento to use the new version."
  echo "For local agents, rebuild the sandbox image:"
  echo "  docker build -t bento-sandbox:dev \"$INSTALL_ROOT/sandbox\""
fi
