#!/usr/bin/env bash
# The release check on every runtime the packages support, in containers: Python 3.11, 3.12 and 3.13, Node 22 and 24.
# The same matrix the release workflow runs, for a laptop: release/docker_matrix.sh [python|typescript|mcp]...
# Each run copies the folder above this one into the container (no node_modules, no builds), so the host tree is
# untouched. The copy holds that folder's contents, so it works whatever the folder is called.
set -euo pipefail
# macOS tar would add AppleDouble files (._name) for extended attributes; on Linux they become real files.
export COPYFILE_DISABLE=1
HERE=$(cd "$(dirname "$0")" && pwd)
SANDBOX=$(cd "$HERE/.." && pwd)
PACKAGES=("$@")
[ ${#PACKAGES[@]} -gt 0 ] || PACKAGES=(python typescript mcp)
status=0

run() {
  local image=$1 pkg=$2
  printf '\n######## %s on %s\n' "$pkg" "$image"
  if tar -C "$SANDBOX" --exclude=node_modules --exclude=dist --exclude=.venv --exclude=__pycache__ \
      --exclude='release/out' -cf - . |
    docker run --rm -i -e PKG="$pkg" "$image" bash -c '
      set -e
      mkdir -p /work && tar -xf - -C /work
      cd /work && bash release/check.sh "$PKG" --out /tmp/out 2>&1 | grep -v -e "^added" -e "^$" | tail -12
      exit "${PIPESTATUS[0]}"'; then
    printf 'PASS %s on %s\n' "$pkg" "$image"
  else
    printf 'FAIL %s on %s\n' "$pkg" "$image"
    status=1
  fi
}

for pkg in "${PACKAGES[@]}"; do
  case $pkg in
    python) for v in 3.11 3.12 3.13; do run "python:$v-slim" python; done ;;
    typescript|mcp) for v in 22 24; do run "node:$v-slim" "$pkg"; done ;;
    *) echo "unknown package: $pkg" >&2; exit 2 ;;
  esac
done
exit $status
