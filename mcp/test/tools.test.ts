/** One test per tool: the tools against the SDK's fake of the API. */
import type { KelnOptions } from '@keln.ai/sdk';
import { describe, expect, it } from 'vitest';
import { eventually, useServer } from './helpers.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A stand-in for api.keln.ai: the web tools don't go to the sandbox address. */
function webApi(answers: Response[]): { options: KelnOptions; seen: { url: string; body: unknown; userAgent: string | null }[] } {
  const seen: { url: string; body: unknown; userAgent: string | null }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), body: JSON.parse(String(init?.body)), userAgent: headers.get('user-agent') });
    return answers.shift() as Response;
  };
  return { options: { apiUrl: 'https://api.test', fetch }, seen };
}

describe('web tools', () => {
  const server = useServer();
  const SEARCH = { id: 'req_1', object: 'web.search', query: 'q', results: [{ url: 'https://a.com', title: 'A', content: 'x' }], usage: { searches: 1, cost: 0.01 } };
  const FETCH = { id: 'req_2', object: 'web.fetch', results: [], failed: ['https://a.com'], usage: { fetches: 0, cost: 0 } };
  const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

  it('web_search sends every field and answers as the API does', async () => {
    const { options, seen } = webApi([ok(SEARCH)]);
    const call = await server.connect(options);
    const found = await call('web_search', { query: 'q', max_results: 3, allowed_domains: ['a.com'], blocked_domains: ['b.com'], max_age_hours: 24 });
    expect(found.isError).toBe(false);
    expect(found.json).toEqual(SEARCH);
    expect(seen[0]?.url).toBe('https://api.test/v1/web/search');
    expect(seen[0]?.body).toEqual({ query: 'q', max_results: 3, allowed_domains: ['a.com'], blocked_domains: ['b.com'], max_age_hours: 24 });
    expect(seen[0]?.userAgent).toContain('keln-mcp/');
  });

  it('web_search needs only a query', async () => {
    const { options, seen } = webApi([ok(SEARCH)]);
    await (await server.connect(options))('web_search', { query: 'q' });
    expect(seen[0]?.body).toEqual({ query: 'q' });
  });

  it('web_fetch sends every field and shows what failed', async () => {
    const { options, seen } = webApi([ok(FETCH)]);
    const read = await (await server.connect(options))('web_fetch', { urls: ['https://a.com'], query: 'pricing', max_chars: 1000 });
    expect(read.json).toMatchObject({ failed: ['https://a.com'], usage: { fetches: 0, cost: 0 } });
    expect(seen[0]?.url).toBe('https://api.test/v1/web/fetch');
    expect(seen[0]?.body).toEqual({ urls: ['https://a.com'], query: 'pricing', max_chars: 1000 });
  });

  it('a refusal comes back as its code and message', async () => {
    const body = { error: { message: 'allowed_domains must be a list of hostnames', code: 'invalid_request' } };
    const { options } = webApi([new Response(JSON.stringify(body), { status: 400 })]);
    const refused = await (await server.connect(options))('web_search', { query: 'q' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe('invalid_request: allowed_domains must be a list of hostnames');
  });

  it('web_fetch states the range max_chars takes', async () => {
    const { tools } = await server.client.listTools();
    const schema = tools.find((t) => t.name === 'web_fetch')?.inputSchema.properties as Record<string, { description?: string; minimum?: number }>;
    expect(schema.max_chars?.description).toBe('Characters to keep of each page, 500 to 100,000. Default 100,000.');
    expect(schema.max_chars?.minimum).toBe(500);
  });

  it('both tools are marked read-only', async () => {
    const { tools } = await server.client.listTools();
    for (const name of ['web_search', 'web_fetch']) {
      expect(tools.find((t) => t.name === name)?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    }
  });
});

describe('tools', () => {
  const server = useServer();

  it('create_sandbox sends every field, waits for the sandbox and answers as the API does', async () => {
    const { fake, call } = server;
    fake.nextCreate = { state: 'starting', polls: 1 };
    const created = await call('create_sandbox', {
      template: 'base',
      cpu: 2,
      memory_mb: 2048,
      timeout_s: 600,
      metadata: { team: 'a' },
      network: { internet: false, allow: ['pypi.org'], deny: ['example.com'] },
      env: { A: '1' },
    });
    expect(created.isError).toBe(false);
    expect(created.json).toMatchObject({ state: 'running', object: 'sandbox', cpu: 2, memory_mb: 2048, metadata: { team: 'a' } });
    expect(created.json.id).toMatch(/^sbx_/);
    const [request] = fake.requestsTo('POST', /^\/v1\/sandboxes$/);
    expect(JSON.parse(request?.body.toString() ?? '')).toEqual({
      template: 'base',
      cpu: 2,
      memory_mb: 2048,
      timeout_s: 600,
      metadata: { team: 'a' },
      network: { internet: false, allow: ['pypi.org'], deny: ['example.com'] },
      env: { A: '1' },
    });
    expect(request?.headers['idempotency-key']).toBeTruthy();
  });

  it('create_sandbox needs no arguments', async () => {
    const created = await server.call('create_sandbox');
    expect(created.json).toMatchObject({ state: 'running', template: 'base' });
    expect(server.fake.only().expiresAt - server.fake.only().createdAt).toBe(300);
  });

  it('list_sandboxes reads every page and filters by state and metadata', async () => {
    const { fake, call } = server;
    const tagged = Array.from({ length: 25 }, () => fake.addSandbox({ metadata: { team: 'a' } }));
    const paused = fake.addSandbox({ metadata: { team: 'b' } }, 'paused');
    fake.addSandbox({}, 'stopped');

    const all = await call('list_sandboxes');
    expect(all.json).toHaveLength(26); // the API's page is 20; stopped ones are left out
    const byLabel = await call('list_sandboxes', { metadata: { team: 'a' } });
    expect(byLabel.json.map((s: { id: string }) => s.id).sort()).toEqual(tagged.map((s) => s.id).sort());
    const byState = await call('list_sandboxes', { state: ['paused', 'stopped'], metadata: { team: 'b' } });
    expect(byState.json.map((s: { id: string }) => s.id)).toEqual([paused.id]);
  });

  it('get_sandbox reads a sandbox, a stopped one too', async () => {
    const { fake, call } = server;
    const stopped = fake.addSandbox({}, 'stopped');
    stopped.endReason = 'timeout';
    expect((await call('get_sandbox', { sandbox_id: stopped.id })).json).toMatchObject({
      id: stopped.id,
      state: 'stopped',
      end_reason: 'timeout',
    });
  });

  it('delete_sandbox stops the sandbox', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    expect((await call('delete_sandbox', { sandbox_id: id })).json).toMatchObject({ state: 'stopped', end_reason: 'deleted' });
    expect(fake.only().state).toBe('stopped');
    expect((await call('delete_sandbox', { sandbox_id: id })).isError).toBe(false);
  });

  it('set_sandbox_timeout moves the expiry', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const { json } = await call('set_sandbox_timeout', { sandbox_id: id, timeout_s: 1200 });
    expect(json.expires_at).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 1190);
  });

  it('pause_sandbox and resume_sandbox pause and run a sandbox, and repeat harmlessly', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    expect((await call('pause_sandbox', { sandbox_id: id })).json.state).toBe('paused');
    expect((await call('pause_sandbox', { sandbox_id: id })).json.state).toBe('paused');
    const resumed = await call('resume_sandbox', { sandbox_id: id, timeout_s: 900 });
    expect(resumed.json.state).toBe('running');
    expect(JSON.parse(fake.requestsTo('POST', /\/resume$/)[0]?.body.toString() ?? '')).toEqual({ timeout_s: 900 });
    expect((await call('resume_sandbox', { sandbox_id: id })).json.state).toBe('running');
  });

  it('create_sandbox starts from an image, with its files and size', async () => {
    const { fake, call } = server;
    const source = fake.addSandbox({ cpu: 2, memory_mb: 4096 });
    source.files.set('/home/user/app.py', utf8('print(1)\n'));
    const image = fake.addImage(source);
    const created = await call('create_sandbox', { image: image.id });
    expect(created.isError).toBe(false);
    expect(created.json).toMatchObject({ state: 'running', image: image.id, cpu: 2, memory_mb: 4096 });
    expect(JSON.parse(fake.requestsTo('POST', /^\/v1\/sandboxes$/)[0]?.body.toString() ?? '')).toEqual({ image: image.id });
    expect(fake.sandboxes.get(created.json.id)?.files.get('/home/user/app.py')).toEqual(utf8('print(1)\n'));
  });

  it('snapshot_sandbox saves a sandbox, waits until the image is ready and answers as the API does', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    fake.nextImage = { polls: 2 };
    const saved = await call('snapshot_sandbox', { sandbox_id: id, metadata: { app: 'a' } });
    expect(saved.isError).toBe(false);
    expect(saved.json).toEqual(fake.onlyImage().toJson());
    expect(saved.json).toMatchObject({ object: 'image', state: 'ready', sandbox_id: id, metadata: { app: 'a' } });
    const [post] = fake.requestsTo('POST', /\/snapshot$/);
    expect(JSON.parse(post?.body.toString() ?? '')).toEqual({ metadata: { app: 'a' } });
    expect(post?.headers['idempotency-key']).toBeTruthy();
  });

  it('snapshot_sandbox returns a failed image as a result, and a refusal as its code', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    fake.nextImage = { polls: 1, to: { state: 'failed', error: { code: 'snapshot_failed', message: 'Try again.' } } };
    const failed = await call('snapshot_sandbox', { sandbox_id: sandbox.id });
    expect(failed.isError).toBe(false);
    expect(failed.json).toMatchObject({ state: 'failed', error: { code: 'snapshot_failed', message: 'Try again.' } });
    sandbox.state = 'paused';
    const refused = await call('snapshot_sandbox', { sandbox_id: sandbox.id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^sandbox_not_running: /);
  });

  it('list_images reads every page, newest first, and filters by state', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const ready = Array.from({ length: 25 }, () => fake.addImage(sandbox));
    const failed = fake.addImage(sandbox, 'failed');
    const all = await call('list_images');
    expect(all.isError).toBe(false);
    expect(all.json.map((i: { id: string }) => i.id)).toEqual([failed.id, ...ready.map((i) => i.id).reverse()]); // pages of 20
    const byState = await call('list_images', { state: ['failed'] });
    expect(byState.json.map((i: { id: string }) => i.id)).toEqual([failed.id]);
    expect(fake.requestsTo('GET', /^\/v1\/images$/).at(-1)?.query.get('state')).toBe('failed');
  });

  it('delete_image deletes an image, and a second delete says it is gone', async () => {
    const { fake, call } = server;
    const image = fake.addImage(fake.addSandbox());
    expect((await call('delete_image', { image_id: image.id })).json).toMatchObject({ id: image.id, state: 'deleted' });
    expect(fake.images.size).toBe(0);
    const again = await call('delete_image', { image_id: image.id });
    expect(again.isError).toBe(true);
    expect(again.text).toBe('image_not_found: No such image.');
  });

  it('run_command passes its options and returns the result', async () => {
    const { fake, call } = server;
    fake.programs.set('show', async (ctx) => {
      ctx.stdout(`${ctx.cwd} ${ctx.user} ${ctx.env.A}\n`);
      ctx.stderr('warned\n');
      return 0;
    });
    const { id } = fake.addSandbox();
    const { json } = await call('run_command', {
      sandbox_id: id,
      command: 'show',
      cwd: '/tmp',
      env: { A: '1' },
      user: 'root',
      timeout_s: 30,
    });
    expect(json).toEqual({
      command_id: expect.stringMatching(/^cmd_/),
      exit_code: 0,
      signal: null,
      oom_killed: false,
      stdout: '/tmp root 1\n',
      stderr: 'warned\n',
    });
    expect(fake.commandBodies()[0]).toEqual({ command: 'show', cwd: '/tmp', env: { A: '1' }, user: 'root', timeout_s: 30 });
  });

  it('run_command with background true returns the command id at once', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const { json } = await call('run_command', { sandbox_id: id, command: 'sleep infinity', background: true });
    expect(json).toEqual({ command_id: expect.stringMatching(/^cmd_/), state: 'running' });
    expect(fake.commandBodies()[0]).toMatchObject({ background: true });
  });

  it('command_output returns the whole output of an exited command, without waiting', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const started = await call('run_command', { sandbox_id: id, command: 'echo hi', background: true });
    const command_id = started.json.command_id;
    await eventually(() => [...fake.only().commands.values()].every((c) => c.exited));

    const before = Date.now();
    const { json } = await call('command_output', { sandbox_id: id, command_id });
    expect(Date.now() - before).toBeLessThan(900);
    expect(json).toEqual({ command_id, state: 'exited', exit_code: 0, signal: null, oom_killed: false, stdout: 'hi\n', stderr: '' });
  });

  it('send_stdin writes, then closes stdin when asked', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const started = await call('run_command', { sandbox_id: id, command: 'cat', background: true, stdin: true });
    const command_id = started.json.command_id;
    expect((await call('send_stdin', { sandbox_id: id, command_id, data: 'one\n' })).json).toEqual({
      command_id,
      written: 4,
      closed: false,
    });
    expect((await call('send_stdin', { sandbox_id: id, command_id, data: 'two\n', close: true })).json.closed).toBe(true);
    const { json } = await call('command_output', { sandbox_id: id, command_id, wait_s: 5 });
    expect(json).toMatchObject({ state: 'exited', exit_code: 0, stdout: 'one\ntwo\n' });
  });

  it('send_stdin can close stdin without writing', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const started = await call('run_command', { sandbox_id: id, command: 'cat', background: true, stdin: true });
    await call('send_stdin', { sandbox_id: id, command_id: started.json.command_id, close: true });
    expect(fake.requestsTo('POST', /\/stdin$/)).toEqual([]);
    expect(fake.requestsTo('POST', /\/stdin\/close$/)).toHaveLength(1);
  });

  it('kill_command kills a command, and a killed one stays that way', async () => {
    const { fake, call } = server;
    const { id } = fake.addSandbox();
    const started = await call('run_command', { sandbox_id: id, command: 'sleep infinity', background: true });
    const command_id = started.json.command_id;
    expect((await call('kill_command', { sandbox_id: id, command_id })).json.id).toBe(command_id);
    const { json } = await call('command_output', { sandbox_id: id, command_id, wait_s: 5 });
    expect(json).toMatchObject({ state: 'exited', exit_code: null, signal: 9 });
    expect((await call('kill_command', { sandbox_id: id, command_id })).isError).toBe(false);
  });

  it('read_file returns a text file as it is', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const text = '\uFEFFhéllo "quoted"\n{not json}\n';
    sandbox.files.set('/tmp/note.txt', utf8(text));
    const read = await call('read_file', { sandbox_id: sandbox.id, path: '/tmp/note.txt' });
    expect(read.isError).toBe(false);
    expect(read.text).toBe(text);
  });

  it('read_file returns base64 when asked, and refuses to mangle a binary file as text', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const bytes = new Uint8Array([0xff, 0x00, 0xfe, 0x41]);
    sandbox.files.set('/tmp/blob', bytes);
    const read = await call('read_file', { sandbox_id: sandbox.id, path: '/tmp/blob', encoding: 'base64' });
    expect(read.text).toBe(Buffer.from(bytes).toString('base64'));
    const refused = await call('read_file', { sandbox_id: sandbox.id, path: '/tmp/blob' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toBe('not_utf8: /tmp/blob is not UTF-8 text. Read it with encoding base64.');
  });

  it('write_file writes text and base64', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const written = await call('write_file', { sandbox_id: sandbox.id, path: '/tmp/a.txt', content: 'héllo\n' });
    expect(written.json).toEqual({ object: 'file', path: '/tmp/a.txt', size: 7 });
    expect(sandbox.files.get('/tmp/a.txt')).toEqual(utf8('héllo\n'));

    const bytes = new Uint8Array([0xff, 0x00, 0xfe, 0x41]);
    const content = Buffer.from(bytes).toString('base64');
    await call('write_file', { sandbox_id: sandbox.id, path: '/tmp/b.bin', content, encoding: 'base64' });
    expect(sandbox.files.get('/tmp/b.bin')).toEqual(bytes);
  });

  it('write_file reads base64 with line breaks, as the base64 tool prints it', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const bytes = new Uint8Array(200).map((_, i) => i);
    const content = `${Buffer.from(bytes).toString('base64').replace(/(.{76})/g, '$1\n')}\n`;
    const written = await call('write_file', { sandbox_id: sandbox.id, path: '/tmp/wrapped', content, encoding: 'base64' });
    expect(written.isError).toBe(false);
    expect(sandbox.files.get('/tmp/wrapped')).toEqual(bytes);
  });

  it('write_file refuses base64 it cannot read, so a damaged file is never written', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const refused = await call('write_file', { sandbox_id: sandbox.id, path: '/tmp/b', content: 'not base64!', encoding: 'base64' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('content is not valid base64.');
    expect(sandbox.files.has('/tmp/b')).toBe(false);
  });

  it('list_files lists a directory', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    sandbox.files.set('/home/user/a.txt', utf8('abc'));
    sandbox.addDirs('/home/user/src');
    const { json } = await call('list_files', { sandbox_id: sandbox.id, path: '/home/user' });
    expect(json).toEqual(
      expect.arrayContaining([
        { name: 'src', path: '/home/user/src', type: 'dir', size: null, modified_at: null },
        { name: 'a.txt', path: '/home/user/a.txt', type: 'file', size: 3, modified_at: 1 },
      ]),
    );
  });

  it('open_port opens a private port by default and returns its url and the token', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const { json } = await call('open_port', { sandbox_id: sandbox.id, port: 3000 });
    expect(json).toEqual({
      port: 3000,
      public: false,
      url: `https://3000-${sandbox.id.slice(4)}.preview.test`,
      port_token: sandbox.portToken,
    });
    expect(sandbox.portToken).toBeTruthy();
  });

  it('open_port leaves the token out of a public port', async () => {
    const { fake, call } = server;
    const sandbox = fake.addSandbox();
    const { json } = await call('open_port', { sandbox_id: sandbox.id, port: 3000, public: true });
    expect(json).toEqual({ port: 3000, public: true, url: `https://3000-${sandbox.id.slice(4)}.preview.test` });
  });
});
