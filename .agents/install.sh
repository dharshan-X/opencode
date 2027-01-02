#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$REPO_ROOT"

# Ensure non-interactive bash shells (via BASH_ENV) apply exported PATH entries.
if [ -f "$HOME/.bashrc" ]; then
  sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
fi

# Default to $HOME/.bun when BUN_INSTALL is unset or points to a non-writable system prefix (e.g. /usr/local/bun).
BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
if [ -d "$BUN_INSTALL/bin" ]; then
  [ -w "$BUN_INSTALL/bin" ] || BUN_INSTALL="$HOME/.bun"
elif [ -d "$BUN_INSTALL" ]; then
  [ -w "$BUN_INSTALL" ] || BUN_INSTALL="$HOME/.bun"
else
  BUN_PARENT="$BUN_INSTALL"
  while [ ! -e "$BUN_PARENT" ] && [ "$BUN_PARENT" != "/" ]; do
    BUN_PARENT="$(dirname "$BUN_PARENT")"
  done
  [ -w "$BUN_PARENT" ] || BUN_INSTALL="$HOME/.bun"
fi
export BUN_INSTALL
export PATH="$BUN_INSTALL/bin:$PATH"

if [ -f "$HOME/.bashrc" ]; then
  if [ "$BUN_INSTALL" = "$HOME/.bun" ]; then
    grep -qxF 'export BUN_INSTALL="$HOME/.bun"' "$HOME/.bashrc" || echo 'export BUN_INSTALL="$HOME/.bun"' >> "$HOME/.bashrc"
  else
    printf -v BUN_INSTALL_EXPORT 'export BUN_INSTALL=%q' "$BUN_INSTALL"
    grep -qxF "$BUN_INSTALL_EXPORT" "$HOME/.bashrc" || echo "$BUN_INSTALL_EXPORT" >> "$HOME/.bashrc"
  fi
  grep -qxF 'export PATH="$BUN_INSTALL/bin:$PATH"' "$HOME/.bashrc" || echo 'export PATH="$BUN_INSTALL/bin:$PATH"' >> "$HOME/.bashrc"
fi

# Install the Bun version pinned in package.json (packageManager).
BUN_VER="$(node -p "require('./package.json').packageManager.split('@')[1]")"
CURRENT_BUN=""
if command -v bun >/dev/null 2>&1; then
  CURRENT_BUN="$(bun --version 2>/dev/null || true)"
fi
if [ "$CURRENT_BUN" != "$BUN_VER" ]; then
  UNAME_S="$(uname -s)"
  UNAME_M="$(uname -m)"
  if [ "$UNAME_S" != "Linux" ]; then
    echo "install.sh: expected Bun $BUN_VER (found ${CURRENT_BUN:-none}); automatic download is Linux-only" >&2
    exit 1
  fi
  case "$UNAME_M" in
    x86_64)
      if grep -q avx2 /proc/cpuinfo 2>/dev/null; then
        BUN_DIR="bun-linux-x64"
      else
        BUN_DIR="bun-linux-x64-baseline"
      fi
      ;;
    aarch64|arm64)
      BUN_DIR="bun-linux-aarch64"
      ;;
    *)
      echo "install.sh: unsupported Linux architecture: $UNAME_M" >&2
      exit 1
      ;;
  esac
  BUN_ASSET="${BUN_DIR}.zip"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VER}/${BUN_ASSET}" -o "$TMP_DIR/${BUN_ASSET}"
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VER}/SHASUMS256.txt" -o "$TMP_DIR/SHASUMS256.txt"
  (cd "$TMP_DIR" && grep "  ${BUN_ASSET}$" SHASUMS256.txt | sha256sum -c -)
  unzip -oq "$TMP_DIR/${BUN_ASSET}" -d "$TMP_DIR"
  mkdir -p "$BUN_INSTALL/bin"
  install -m 755 "$TMP_DIR/${BUN_DIR}/bun" "$BUN_INSTALL/bin/bun"
  ln -sfn "$BUN_INSTALL/bin/bun" "$BUN_INSTALL/bin/bunx"
fi

# Install Linux native build dependencies required by desktop and native modules.
if command -v apt-get >/dev/null 2>&1; then
  APT_PACKAGES=(
    clang
    lld
    cmake
    pkg-config
    nasm
    binutils
    zstd
    jq
    libfontconfig1-dev
    libxkbcommon-dev
    libwayland-dev
    libx11-dev
    libxcb1-dev
    libdbus-1-dev
    libudev-dev
    libssl-dev
  )
  MISSING_PACKAGES=()
  for pkg in "${APT_PACKAGES[@]}"; do
    if ! dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
      MISSING_PACKAGES+=("$pkg")
    fi
  done
  if [ "${#MISSING_PACKAGES[@]}" -gt 0 ]; then
    if [ "$(id -u)" -eq 0 ]; then
      DEBIAN_FRONTEND=noninteractive apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${MISSING_PACKAGES[@]}"
    else
      sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
      sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${MISSING_PACKAGES[@]}"
    fi
  fi
fi

# Ensure setuptools is available for node-gyp native builds on Python 3.12+.
if ! python3 -c "import setuptools" >/dev/null 2>&1; then
  python3 -m pip install --no-input -q setuptools
fi

# Install the pinned Rust toolchain shared by packages/cli-rs, packages/ai-rs, and packages/desktop.
if ! command -v rustup >/dev/null 2>&1; then
  echo "install.sh: rustup not found; please install rustup before running setup" >&2
  exit 1
fi
RUST_VER="$(sed -n 's/^channel = "\(.*\)"/\1/p' packages/cli-rs/rust-toolchain.toml)"
if ! rustup toolchain list | grep -q "^${RUST_VER}-"; then
  rustup toolchain install "$RUST_VER" --profile minimal --component rustfmt --component clippy --component rust-src
else
  INSTALLED_COMPONENTS="$(rustup component list --toolchain "$RUST_VER" --installed)"
  for comp in rustfmt clippy rust-src; do
    if ! printf '%s\n' "$INSTALLED_COMPONENTS" | grep -qE "^${comp}(-|$)"; then
      rustup component add "$comp" --toolchain "$RUST_VER"
    fi
  done
fi
if ! rustup target list --toolchain "$RUST_VER" --installed | grep -qx "wasm32-unknown-unknown"; then
  rustup target add wasm32-unknown-unknown --toolchain "$RUST_VER"
fi

# Install workspace JS/TS dependencies.
bun install --frozen-lockfile
