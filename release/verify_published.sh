#!/usr/bin/env bash
# After a release: install the package from the public registry in a clean container and
# run it, as a customer would.
#
#   release/verify_published.sh python|typescript|mcp <version> [--from DIR]
#
# --from DIR installs the artifacts in DIR instead of the registry (to try this script before a release). With
# KELN_API_KEY in the environment, the Python and TypeScript runs also list the models on the production API, a free
# call: the key goes to the container's environment only and is never printed.
set -euo pipefail
PKG=${1:?usage: verify_published.sh python|typescript|mcp <version> [--from DIR]}
VERSION=${2:?usage: verify_published.sh python|typescript|mcp <version> [--from DIR]}
FROM=
[ "${3:-}" = --from ] && FROM=$(cd "${4:?--from needs a directory}" && pwd)
HERE=$(cd "$(dirname "$0")" && pwd)
mounts=(-v "$HERE/smoke:/smoke:ro")
[ -n "$FROM" ] && mounts+=(-v "$FROM:/from:ro")
live=()
[ -n "${KELN_API_KEY:-}" ] && live=(-e KELN_API_KEY)

case $PKG in
  python)
    src="keln-sdk==$VERSION"; [ -n "$FROM" ] && src="/from/keln_sdk-$VERSION-py3-none-any.whl"
    docker run --rm "${mounts[@]}" ${live[@]+"${live[@]}"} -e SRC="$src" -e VERSION="$VERSION" python:3.13-slim bash -c '
      set -e
      export PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore
      python -m pip install -q --no-cache-dir "$SRC"
      cd /tmp && python -I /smoke/python_smoke.py "$VERSION"
      if [ -n "${KELN_API_KEY:-}" ]; then
        python -I -c "import keln; ids = [m[\"id\"] for m in keln.Keln().models.list()]; print(\"production: %d models\" % len(ids)); assert ids"
      fi'
    ;;
  typescript)
    src="@keln.ai/sdk@$VERSION"; [ -n "$FROM" ] && src="/from/keln.ai-sdk-$VERSION.tgz"
    docker run --rm "${mounts[@]}" ${live[@]+"${live[@]}"} -e SRC="$src" -e VERSION="$VERSION" node:24-slim bash -c '
      set -e
      mkdir /app && cd /app && npm init -y > /dev/null && npm pkg set type=module
      npm install --no-audit --no-fund --loglevel=error "$SRC" typescript@6.0.3 @types/node@22.19.19
      cp /smoke/typescript_smoke.mjs /smoke/typescript_types.ts .
      node typescript_smoke.mjs "$VERSION"
      npx tsc --noEmit --strict --target es2022 --module nodenext --moduleResolution nodenext --types node typescript_types.ts
      echo "types: ok"
      if [ -n "${KELN_API_KEY:-}" ]; then
        node --input-type=module -e "import { Keln } from \"@keln.ai/sdk\"; const l = await new Keln({}).models.list(); console.log(\"production: \" + l.data.length + \" models\"); if (!l.data.length) process.exit(1);"
      fi'
    ;;
  mcp)
    src="@keln.ai/mcp@$VERSION"
    [ -n "$FROM" ] && src="$(cd "$FROM" && ls keln.ai-sdk-*.tgz | head -1 | sed 's|^|/from/|') /from/keln.ai-mcp-$VERSION.tgz"
    docker run --rm "${mounts[@]}" -e SRC="$src" -e VERSION="$VERSION" node:24-slim bash -c '
      set -e
      mkdir /app && cd /app && npm init -y > /dev/null
      npm install --no-audit --no-fund --loglevel=error $SRC
      node /smoke/mcp_smoke.mjs /app/node_modules/.bin/keln-mcp "$VERSION"'
    ;;
  *) echo "unknown package: $PKG" >&2; exit 2 ;;
esac
echo "$PKG $VERSION: verified"
