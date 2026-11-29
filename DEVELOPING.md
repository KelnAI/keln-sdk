# Developing

The three packages build and test on their own. The MCP server uses the TypeScript SDK from its folder, so that SDK is
built first.

## Python SDK

You need Python 3.11 or newer.

```bash
cd sdk/python
python3 -m venv .venv
.venv/bin/pip install -e ".[test]"
.venv/bin/python -m pytest -q
```

The tests run against a fake of the API (`tests/fake_keln.py`). The async code in `src/keln/_async` is the source:
`python scripts/unasync.py` writes `src/keln/_sync` and the sync tests from it, and `--check` says whether they are up
to date.

## TypeScript SDK

You need Node 22 or newer.

```bash
cd sdk/typescript
npm ci
npm run typecheck
npm test
```

## MCP server

```bash
cd sdk/typescript && npm ci && npm run build
cd ../../mcp && npm ci && npm test
```

`npm test` builds the server and runs its tests against the SDK's fake of the API. `dist/bin.js` is the server: to try
a local build in an MCP client, give the client `node` and that file's full path as the command.

## A package as it is published

`release/check.sh python|typescript|mcp` builds a package the way it is published, checks what is in it, installs it
where nothing of this repository is importable, and runs it. `release/docker_matrix.sh` runs the same check on every
Python and Node version the packages support, in Docker.

## Releases

A tag starts a release: `sdk-python-v<version>`, `sdk-typescript-v<version>` or `mcp-v<version>`.
`.github/workflows/sdk-release.yml` runs the checks on every supported version and publishes once a maintainer
approves.
