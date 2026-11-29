#!/usr/bin/env bash
# The release check for one package: build it the way it will be published, look at what is inside, install it
# where nothing of this repository is importable, and run it.
#
#   release/check.sh python|typescript|mcp [--release] [--out DIR]
#
# Without --release (any day): the publishing guards may still be in, and are reported. With --release (the release
# workflow, on a tag): the guards must be gone, and the tag in RELEASE_TAG must name this package at its version.
# The artifacts land in --out (default: release/out), ready for the publish step to upload as they are.
# Runs on Linux and macOS with the python3 / node on PATH: the workflow runs it once per version in its matrix.
set -euo pipefail
export PIP_DISABLE_PIP_VERSION_CHECK=1
export COPYFILE_DISABLE=1  # macOS tar: no AppleDouble (._name) files in the copies it makes

PKG=${1:?usage: check.sh python|typescript|mcp [--release] [--out DIR]}
shift
RELEASE=0
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$HERE/out
while [ $# -gt 0 ]; do
  case $1 in
    --release) RELEASE=1 ;;
    --out) OUT=$2; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
SANDBOX=$(cd "$HERE/.." && pwd)
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

say() { printf '== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# scan_text DIR: no text file under DIR has an em-dash.
scan_text() {
  local hits
  hits=$(grep -rIn $'\xe2\x80\x94' "$1" || true)
  [ -z "$hits" ] || { printf '%s\n' "$hits" | head -20 >&2; fail "em-dashes in the package"; }
}

# only_listed FILE_LIST PATTERN...: every entry of the archive listing matches one of the patterns (extended regex).
only_listed() {
  local list=$1; shift
  local pattern
  pattern=$(printf '%s|' "$@"); pattern="^(${pattern%|})$"
  local extra
  extra=$(grep -vE "$pattern" "$list" || true)
  [ -z "$extra" ] || { printf '%s\n' "$extra" >&2; fail "files the package should not carry"; }
}

# run_tests DIR COMMAND...: a test suite's summary when it passes, and its whole output when it fails.
run_tests() {
  local dir=$1; shift
  if (cd "$dir" && "$@") > "$WORK/tests.log" 2>&1; then
    grep -a -E 'Test Files|Tests |passed' "$WORK/tests.log" | tail -2
  else
    cat "$WORK/tests.log" >&2
    fail "the tests failed in $dir"
  fi
}

# tag_matches NAME VERSION: on a release, RELEASE_TAG is <NAME>-v<VERSION>.
tag_matches() {
  [ "$RELEASE" = 1 ] || return 0
  [ "${RELEASE_TAG:-}" = "$1-v$2" ] || fail "RELEASE_TAG '${RELEASE_TAG:-}' is not $1-v$2"
}

# changelog_has VERSION FILE: the first "## " heading of FILE names VERSION. On a release it also carries the date,
# as "## VERSION (YYYY-MM-DD)".
changelog_has() {
  local heading first rest
  heading=$(grep -m1 '^## ' "$2" || true)
  first=$(printf '%s\n' "$heading" | awk '{print $2}')
  [ "$first" = "$1" ] || fail "$2 starts at '$first', the package is at $1"
  [ "$RELEASE" = 1 ] || return 0
  rest=${heading#"## $1"}
  printf '%s\n' "$rest" | grep -Eq '^ \([0-9]{4}-[0-9]{2}-[0-9]{2}\)$' \
    || fail "$2: the entry for $1 has no date. Head it '## $1 (YYYY-MM-DD)'"
}

check_python() {
  local dir=$SANDBOX/sdk/python
  local version
  version=$(sed -n 's/^__version__ = "\(.*\)"$/\1/p' "$dir/src/keln/_version.py")
  say "keln-sdk $version ($(python3 --version))"
  tag_matches sdk-python "$version"
  changelog_has "$version" "$dir/CHANGELOG.md"
  if grep -q 'Private :: Do Not Upload' "$dir/pyproject.toml"; then
    [ "$RELEASE" = 0 ] || fail "pyproject.toml still has the Private :: Do Not Upload classifier"
    say "guard: Private :: Do Not Upload is in (PyPI would refuse the upload)"
  fi

  python3 -m venv "$WORK/build-venv"
  # Exact versions, each out at least two weeks: the release job builds what it publishes with these.
"$WORK/build-venv/bin/python" -m pip install -q "build==1.6.1" "twine==7.0.0"
  rm -f "$OUT"/keln_sdk-*
  # Build from a copy: the source tree stays as it is (no build/ or egg-info left behind).
  mkdir -p "$WORK/src"
  (cd "$dir" && tar --exclude=.venv --exclude=dist --exclude=build --exclude=__pycache__ -cf - .) | tar -xf - -C "$WORK/src"
  "$WORK/build-venv/bin/python" -m build -q --sdist --wheel --outdir "$OUT" "$WORK/src" > "$WORK/build.log" 2>&1 ||
    { tail -20 "$WORK/build.log" >&2; fail "build"; }
  "$WORK/build-venv/bin/python" -m twine check --strict "$OUT"/keln_sdk-"$version"* > "$WORK/twine.log" 2>&1 ||
    { cat "$WORK/twine.log" >&2; fail "twine check (the README must render on PyPI)"; }
  local wheel=$OUT/keln_sdk-$version-py3-none-any.whl sdist=$OUT/keln_sdk-$version.tar.gz
  [ -f "$wheel" ] && [ -f "$sdist" ] || fail "expected $wheel and $sdist"

  say "contents"
  python3 -c 'import sys, zipfile; print("\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))' "$wheel" > "$WORK/wheel.txt"
  only_listed "$WORK/wheel.txt" 'keln/.*\.py' 'keln/py\.typed' "keln_sdk-$version\.dist-info/(METADATA|WHEEL|RECORD|licenses/LICENSE|licenses/NOTICE)"
  grep -q '^keln/py\.typed$' "$WORK/wheel.txt" || fail "the wheel has no py.typed"
  grep -q 'licenses/NOTICE$' "$WORK/wheel.txt" || fail "the wheel has no NOTICE"
  tar -tzf "$sdist" > "$WORK/sdist.txt"
  only_listed "$WORK/sdist.txt" "keln_sdk-$version/(src/keln/.*\.py|src/keln/py\.typed|README\.md|CHANGELOG\.md|LICENSE|NOTICE|pyproject\.toml|PKG-INFO|\.gitignore)"
  mkdir -p "$WORK/wheel" "$WORK/sdist"
  python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$wheel" "$WORK/wheel"
  tar -xzf "$sdist" -C "$WORK/sdist"
  scan_text "$WORK/wheel"
  scan_text "$WORK/sdist"
  echo "wheel $(wc -l < "$WORK/wheel.txt" | tr -d ' ') files, sdist $(wc -l < "$WORK/sdist.txt" | tr -d ' ') files, both clean"

  for artifact in "$wheel" "$sdist"; do
    say "install $(basename "$artifact") and run it"
    rm -rf "$WORK/venv"
    python3 -m venv "$WORK/venv"
    "$WORK/venv/bin/python" -m pip install -q "$artifact"
    (cd "$WORK" && "$WORK/venv/bin/python" -I "$HERE/smoke/python_smoke.py" "$version")
  done
  say "the unit tests against the installed wheel"
  rm -rf "$WORK/venv"
  python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/python" -m pip install -q "$wheel" "pytest==9.2.0" "pytest-asyncio==1.4.1" "pytest-timeout==2.4.0" \
    "pyyaml==6.0.3"
  # From the package folder, src/ is not importable (src layout), so `import keln` finds the installed wheel.
  run_tests "$dir" "$WORK/venv/bin/python" -m pytest -q -p no:cacheprovider --deselect tests/test_unasync.py
  (cd "$dir" && "$WORK/venv/bin/python" -c 'import keln, sys; sys.exit(0 if "site-packages" in keln.__file__ else 1)') ||
    fail "the tests imported keln from the source tree, not the wheel"
}

ts_build() {
  local dir=$1
  (cd "$dir" && npm ci --no-audit --no-fund --loglevel=error && npm run -s typecheck && npm run -s build)
}

check_typescript() {
  local dir=$SANDBOX/sdk/typescript
  local version
  version=$(node -p 'require(process.argv[1]).version' "$dir/package.json")
  say "@keln.ai/sdk $version (node $(node --version), npm $(npm --version))"
  tag_matches sdk-typescript "$version"
  changelog_has "$version" "$dir/CHANGELOG.md"
  if [ "$(node -p 'require(process.argv[1]).private === true' "$dir/package.json")" = true ]; then
    [ "$RELEASE" = 0 ] || fail 'package.json still has "private": true'
    say 'guard: "private": true is in (npm would refuse the publish)'
  fi
  ts_build "$dir"
  run_tests "$dir" npm test --silent
  rm -f "$OUT"/keln.ai-sdk-*.tgz
  (cd "$dir" && npm pack --silent --pack-destination "$OUT" > /dev/null)
  local tgz=$OUT/keln.ai-sdk-$version.tgz
  [ -f "$tgz" ] || fail "expected $tgz"
  say "contents"
  tar -tzf "$tgz" > "$WORK/tgz.txt"
  only_listed "$WORK/tgz.txt" 'package/(package\.json|README\.md|CHANGELOG\.md|LICENSE|NOTICE)' 'package/dist/[a-z-]+\.(js|js\.map|d\.ts)' 'package/src/[a-z-]+\.ts'
  mkdir -p "$WORK/tgz"; tar -xzf "$tgz" -C "$WORK/tgz"
  scan_text "$WORK/tgz"
  echo "$(wc -l < "$WORK/tgz.txt" | tr -d ' ') files, clean"
  ts_consumer "$tgz" "$version"
}

# ts_consumer TARBALL VERSION: a new project installs the tarball, runs it, and type-checks against its types.
ts_consumer() {
  say "install $(basename "$1") into a new project and run it"
  local app=$WORK/app
  rm -rf "$app"; mkdir -p "$app"
  (cd "$app" && npm init -y > /dev/null && npm pkg set type=module &&
    npm install --no-audit --no-fund --loglevel=error "$1" typescript@6.0.3 @types/node@22.19.19)
  cp "$HERE/smoke/typescript_smoke.mjs" "$HERE/smoke/typescript_types.ts" "$app/"
  (cd "$app" && node typescript_smoke.mjs "$2")
  for resolution in nodenext bundler; do
    local module=nodenext
    [ "$resolution" = bundler ] && module=esnext
    (cd "$app" && npx tsc --noEmit --strict --skipLibCheck false --target es2022 --module "$module" \
      --moduleResolution "$resolution" --types node typescript_types.ts) || fail "types with moduleResolution $resolution"
    echo "types: moduleResolution $resolution ok"
  done
}

check_mcp() {
  local dir=$SANDBOX/mcp sdk=$SANDBOX/sdk/typescript
  local version sdk_version
  version=$(node -p 'require(process.argv[1]).version' "$dir/package.json")
  sdk_version=$(node -p 'require(process.argv[1]).version' "$sdk/package.json")
  say "@keln.ai/mcp $version on @keln.ai/sdk $sdk_version (node $(node --version))"
  tag_matches mcp "$version"
  changelog_has "$version" "$dir/CHANGELOG.md"
  if [ "$(node -p 'require(process.argv[1]).private === true' "$dir/package.json")" = true ]; then
    [ "$RELEASE" = 0 ] || fail 'package.json still has "private": true'
    say 'guard: "private": true is in (npm would refuse the publish)'
  fi
  ts_build "$sdk"
  ts_build "$dir"
  run_tests "$dir" npx vitest run
  # The folder links the SDK (file:../sdk/typescript); the package depends on the published SDK instead, and on no
  # package its published files don't import.
  rm -f "$OUT"/keln.ai-mcp-*.tgz "$OUT"/keln.ai-sdk-*.tgz
  (cd "$sdk" && npm pack --silent --pack-destination "$OUT" > /dev/null)
  local stage=$WORK/mcp-stage
  mkdir -p "$stage"
  (cd "$dir" && node -e '
    const fs = require("fs"), path = require("path");
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const stage = process.argv[1], sdkVersion = process.argv[2];
    for (const f of pkg.files) { fs.mkdirSync(path.dirname(path.join(stage, f)), { recursive: true }); fs.copyFileSync(f, path.join(stage, f)); }
    pkg.dependencies["@keln.ai/sdk"] = "^" + sdkVersion;
    const imported = new Set();
    for (const f of pkg.files.filter((f) => f.endsWith(".js"))) {
      for (const [, spec] of fs.readFileSync(f, "utf8").matchAll(/\bfrom\s+["\x27]([^"\x27.][^"\x27]*)["\x27]/g)) {
        imported.add(spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/"));
      }
    }
    for (const name of Object.keys(pkg.dependencies)) {
      if (!imported.has(name)) { console.log("not packed, no published file imports it:", name); delete pkg.dependencies[name]; }
    }
    fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  ' "$stage" "$sdk_version")
  (cd "$stage" && npm pack --silent --ignore-scripts --pack-destination "$OUT" > /dev/null)
  local tgz=$OUT/keln.ai-mcp-$version.tgz sdk_tgz=$OUT/keln.ai-sdk-$sdk_version.tgz
  [ -f "$tgz" ] || fail "expected $tgz"
  say "contents"
  tar -tzf "$tgz" > "$WORK/tgz.txt"
  only_listed "$WORK/tgz.txt" 'package/(package\.json|README\.md|CHANGELOG\.md|LICENSE)' 'package/dist/(bin|server)\.js(\.map)?' 'package/src/(bin|server)\.ts'
  mkdir -p "$WORK/tgz"; tar -xzf "$tgz" -C "$WORK/tgz"
  scan_text "$WORK/tgz"
  node -e '
    const pkg = require(process.argv[1]);
    if (pkg.dependencies["@keln.ai/sdk"] !== "^" + process.argv[2]) { console.error("dependency:", pkg.dependencies["@keln.ai/sdk"]); process.exit(1); }
  ' "$WORK/tgz/package/package.json" "$sdk_version" || fail "the package must depend on @keln.ai/sdk ^$sdk_version"
  # The package depends on exactly the packages its JavaScript imports, node builtins aside.
  node -e '
    const fs = require("fs"), path = require("path"), { builtinModules } = require("module");
    const root = process.argv[1], pkg = require(path.join(root, "package.json")), used = new Set();
    for (const f of pkg.files.filter((f) => f.endsWith(".js"))) {
      for (const [, spec] of fs.readFileSync(path.join(root, f), "utf8").matchAll(/\bfrom\s+["\x27]([^"\x27.][^"\x27]*)["\x27]/g)) {
        if (!spec.startsWith("node:") && !builtinModules.includes(spec)) used.add(spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/"));
      }
    }
    const listed = Object.keys(pkg.dependencies).sort().join(" "), imported = [...used].sort().join(" ");
    if (listed !== imported) { console.error("dependencies:", listed, "| imported:", imported); process.exit(1); }
  ' "$WORK/tgz/package" || fail "the package must depend on exactly what its files import"
  echo "$(wc -l < "$WORK/tgz.txt" | tr -d ' ') files, clean, depends on @keln.ai/sdk ^$sdk_version and only on what it imports"
  say "install both tarballs into a new project and run keln-mcp over stdio"
  local app=$WORK/app
  rm -rf "$app"; mkdir -p "$app"
  (cd "$app" && npm init -y > /dev/null && npm install --no-audit --no-fund --loglevel=error "$sdk_tgz" "$tgz")
  node "$HERE/smoke/mcp_smoke.mjs" "$app/node_modules/.bin/keln-mcp" "$version"
}

case $PKG in
  python) check_python ;;
  typescript) check_typescript ;;
  mcp) check_mcp ;;
  *) fail "unknown package: $PKG" ;;
esac
say "$PKG: release check passed; artifacts in $OUT"
ls -1 "$OUT"
