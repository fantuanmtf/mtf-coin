#!/usr/bin/env bash
# Build a reproducible source archive from the current git HEAD.
#
# The archive intentionally contains only tracked files. It never includes
# node_modules, .env, keypairs, deployment state, logs, or local validator data.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "package: not inside a git work tree" >&2
  exit 1
fi

if [[ "${ALLOW_DIRTY:-0}" != "1" ]] && [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
  echo "package: working tree is dirty; commit or stash changes first" >&2
  echo "package: set ALLOW_DIRTY=1 only when you intentionally want HEAD, not the working tree" >&2
  exit 1
fi

VERSION="$(node -p "require('./package.json').version")"
NAME="$(node -p "require('./package.json').name")"
ARCHIVE_NAME="${NAME}-${VERSION}-source.tar.xz"
OUT_DIR="$ROOT/dist"
mkdir -p "$OUT_DIR"

git archive --format=tar --prefix="${NAME}-${VERSION}/" HEAD \
  | xz -9 > "$OUT_DIR/$ARCHIVE_NAME"

(
  cd "$OUT_DIR"
  sha256sum "$ARCHIVE_NAME" > "$ARCHIVE_NAME.sha256"
)

echo "Wrote $OUT_DIR/$ARCHIVE_NAME"
echo "Wrote $OUT_DIR/$ARCHIVE_NAME.sha256"
echo "Contents are tracked files only; secrets and local state are excluded."
