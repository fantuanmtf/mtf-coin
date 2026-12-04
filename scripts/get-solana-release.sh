#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="${SOLANA_VERSION:-v1.18.26}"
ARCH="${SOLANA_ARCH:-x86_64-unknown-linux-gnu}"
BASE_URL="${SOLANA_RELEASE_BASE_URL:-https://github.com/solana-labs/solana/releases/download}"
DEST="$ROOT/.local/solana-release"
TARBALL="$ROOT/.local/solana-release.tar.bz2"

mkdir -p "$ROOT/.local"

if [[ -x "$DEST/bin/solana-test-validator" ]]; then
  echo "Already installed: $($DEST/bin/solana-test-validator --version)"
  exit 0
fi

URL="$BASE_URL/$VERSION/solana-release-$ARCH.tar.bz2"
echo "Downloading $URL"
curl -L --fail --retry 3 --retry-delay 2 --max-time 900 -o "$TARBALL" "$URL"

echo "Extracting..."
rm -rf "$DEST"
tar -xjf "$TARBALL" -C "$ROOT/.local"
"$DEST/bin/solana-test-validator" --version
echo "Installed to $DEST"
