"""The installed keln-sdk, used as a customer would: python_smoke.py <version>. Run with -I from outside the repository,
so only the installed package is importable. No network: the calls go to a stand-in transport."""
import asyncio
import json
import sys

import httpx2

import keln

version = sys.argv[1]
assert keln.__version__ == version, (keln.__version__, version)
assert "site-packages" in keln.__file__, keln.__file__
for name in keln.__all__:
    assert getattr(keln, name) is not None, name

seen = []


def answer(request: httpx2.Request) -> httpx2.Response:
    seen.append(request)
    if request.url.path == "/v1/models":
        return httpx2.Response(200, json={"object": "list", "data": [{"id": "maker/model", "object": "model"}]},
                               headers={"x-keln-request-id": "req_smoke"})
    return httpx2.Response(404, json={"error": {"code": "not_found", "message": "no such path"}})


client = keln.Keln(api_key="sk-smoke-secret", transport=httpx2.MockTransport(answer))
assert "sk-smoke-secret" not in repr(client)
models = client.models.list()
assert [m["id"] for m in models] == ["maker/model"], models
raw = client.models.with_raw_response.list()
assert raw.status_code == 200 and raw.request_id == "req_smoke", (raw.status_code, raw.request_id)
assert seen[0].headers["user-agent"] == f"keln-sdk-python/{version}", seen[0].headers["user-agent"]
assert seen[0].headers["authorization"] == "Bearer sk-smoke-secret"
try:
    client.sandboxes.get("sbx_missing")
except keln.NotFoundError as e:
    assert e.status == 404 and e.code == "not_found", e
    assert "sk-smoke-secret" not in str(e) and "sk-smoke-secret" not in repr(e)
else:
    raise AssertionError("a 404 must raise NotFoundError")


async def main() -> None:
    async def answer_async(request: httpx2.Request) -> httpx2.Response:
        return answer(request)

    aclient = keln.AsyncKeln(api_key="sk-smoke-secret", transport=httpx2.MockTransport(answer_async))
    amodels = await aclient.models.list()
    assert [m["id"] for m in amodels] == ["maker/model"]


asyncio.run(main())
try:
    keln.Keln(api_key="")
except keln.KelnError:
    pass
else:
    raise AssertionError("no key must raise KelnError")
print(json.dumps({"keln": keln.__version__, "python": sys.version.split()[0], "calls": len(seen), "ok": True}))
