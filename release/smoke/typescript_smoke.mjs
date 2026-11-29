// The installed @keln.ai/sdk, used as a customer would: node typescript_smoke.mjs <version>, from a project that installed
// the tarball. No network: the calls go to a stand-in fetch.
import * as sdk from '@keln.ai/sdk';

const { Keln, KelnError, NotFoundError, VERSION } = sdk;
const version = process.argv[2];
const check = (ok, what) => {
  if (!ok) {
    console.error(`FAIL: ${what}`);
    process.exit(1);
  }
};

check(VERSION === version, `VERSION ${VERSION} is the package's ${version}`);
const seen = [];
const fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  seen.push({ url, headers: new Headers(init?.headers) });
  if (url.pathname === '/v1/models') {
    return new Response(JSON.stringify({ object: 'list', data: [{ id: 'maker/model', object: 'model' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-keln-request-id': 'req_smoke' },
    });
  }
  return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no such path' } }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
};

const keln = new Keln({ apiKey: 'sk-smoke-secret', fetch });
check(!String(keln).includes('sk-smoke-secret') && !JSON.stringify(keln).includes('sk-smoke-secret'), 'the key stays out of the client');
const models = await keln.models.list();
check(models.data.length === 1 && models.data[0].id === 'maker/model', 'models.list answers the list');
const ids = [];
for await (const model of keln.models.list()) ids.push(model.id);
check(ids.join() === 'maker/model', 'models.list iterates');
const { data, response, request_id } = await keln.models.list().withResponse();
check(data.data.length === 1 && response.status === 200 && request_id === 'req_smoke', 'withResponse gives the headers');
check(seen[0].headers.get('user-agent') === `keln-sdk-typescript/${version}`, 'user-agent names the version');
check(seen[0].headers.get('authorization') === 'Bearer sk-smoke-secret', 'the key goes in authorization');
try {
  await keln.sandboxes.get('sbx_missing');
  check(false, 'a 404 throws');
} catch (e) {
  check(e instanceof NotFoundError && e instanceof KelnError && e.status === 404 && e.code === 'not_found', '404 is NotFoundError');
  check(!String(e).includes('sk-smoke-secret') && !JSON.stringify(e).includes('sk-smoke-secret'), 'the key stays out of errors');
}
let noKey = false;
const saved = process.env.KELN_API_KEY;
delete process.env.KELN_API_KEY;
try {
  new Keln({});
} catch (e) {
  noKey = e instanceof KelnError;
}
if (saved !== undefined) process.env.KELN_API_KEY = saved;
check(noKey, 'no key throws KelnError');
console.log(JSON.stringify({ sdk: VERSION, node: process.version, calls: seen.length, exports: Object.keys(sdk).length, ok: true }));
