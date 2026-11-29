import { describe, expect, it } from 'vitest';
import { KelnError, Sandbox } from '../src/index.js';
import { errorBody } from './fake-keln.js';
import { collect, failure, useFake } from './helpers.js';

const ctx = useFake();

const SANDBOX = /^\/v1\/sandboxes\/sbx_[a-z0-9]{20}$/;
const CREATE = /^\/v1\/sandboxes$/;

describe('keln.sandboxes.create', () => {
  it('sends every create field, and carries the API’s fields as attributes', async () => {
    const sandbox = await ctx.keln().sandboxes.create({
      template: 'base',
      cpu: 2,
      memoryMb: 2048,
      timeoutS: 600,
      env: { A: '1' },
      metadata: { team: 'x' },
      network: { internet: false, allow: ['pypi.org'] },
    });
    expect(JSON.parse(ctx.fake.requestsTo('POST', CREATE)[0]!.body.toString())).toEqual({
      template: 'base',
      cpu: 2,
      memory_mb: 2048,
      timeout_s: 600,
      env: { A: '1' },
      metadata: { team: 'x' },
      network: { internet: false, allow: ['pypi.org'] },
    });
    const fake = ctx.fake.only();
    expect(sandbox).toBeInstanceOf(Sandbox);
    expect(sandbox).toMatchObject({
      id: fake.id,
      object: 'sandbox',
      state: 'running',
      template: 'base',
      cpu: 2,
      memoryMb: 2048,
      diskMb: 10240,
      createdAt: fake.createdAt,
      startedAt: fake.createdAt,
      expiresAt: fake.createdAt + 600,
      endedAt: null,
      pausedAt: null,
      endReason: null,
      metadata: { team: 'x' },
      network: { internet: false, allow: ['pypi.org'], deny: [] },
      ports: [],
      portToken: null,
    });
  });

  it('sends an empty object when no field is set, leaving every default to the API', async () => {
    await ctx.keln().sandboxes.create();
    expect(ctx.fake.requestsTo('POST', CREATE)[0]!.body.toString()).toBe('{}');
  });

  it('waits out a 202, polling until the sandbox runs', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 3 };
    const sandbox = await ctx.keln().sandboxes.create();
    expect(sandbox.state).toBe('running');
    expect(ctx.fake.requestsTo('GET', SANDBOX)).toHaveLength(3);
  });

  it('keeps waiting for as long as the start takes', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 40 };
    expect((await ctx.keln().sandboxes.create()).state).toBe('running');
    expect(ctx.fake.requestsTo('GET', SANDBOX)).toHaveLength(40);
  }, 20_000);

  it('returns a 202 at once with wait: false', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 2 };
    const sandbox = await ctx.keln().sandboxes.create({ wait: false });
    expect(sandbox.state).toBe('starting');
    expect(ctx.fake.requestsTo('GET', SANDBOX)).toHaveLength(0);
    expect((await sandbox.refresh()).state).toBe('starting');
    expect((await sandbox.refresh()).state).toBe('running');
  });

  it('polls through a status read the API refuses for now', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 1 };
    ctx.fake.inject('GET', SANDBOX, 503, errorBody(503, 'temporarily_unavailable', 'Retry.'));
    expect((await ctx.keln().sandboxes.create()).state).toBe('running');
  });

  it('throws when the start fails, naming the reason', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 1, to: { state: 'stopped', endReason: 'failed' } };
    const error = await failure(ctx.keln().sandboxes.create());
    expect(error).toBeInstanceOf(KelnError);
    expect(error).toMatchObject({ code: 'sandbox_not_running' });
    expect((error as Error).message).toContain('end_reason failed');
    expect(ctx.fake.requestsTo('DELETE', SANDBOX)).toHaveLength(0);
  });

  it('stops the sandbox when the wait fails: the caller never got it', async () => {
    ctx.fake.nextCreate = { state: 'starting', polls: 5 };
    ctx.fake.inject('GET', SANDBOX, 403, errorBody(403, 'account_suspended', 'Suspended.'));
    expect(await failure(ctx.keln().sandboxes.create())).toMatchObject({ code: 'account_suspended' });
    expect(ctx.fake.requestsTo('DELETE', SANDBOX)).toHaveLength(1);
    expect(ctx.fake.only().state).toBe('stopped');
  });

  it('passes a state it does not know through, as a string', async () => {
    const keln = ctx.keln();
    ctx.fake.nextCreate = { state: 'starting', polls: 1, to: { state: 'warming' } };
    expect((await keln.sandboxes.create()).state).toBe('warming');
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.state = 'hibernating';
    expect((await sandbox.refresh()).state).toBe('hibernating');
  });
});

describe('a sandbox', () => {
  it('holds the object as the API sent it, so a new field is reachable', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.extraFields = { region: 'us-east-1' };
    await sandbox.refresh();
    expect(sandbox.raw.region).toBe('us-east-1');
    expect(sandbox.raw.memory_mb).toBe(1024);
  });

  it('refresh updates the object in place', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    fakeSandbox.metadata = { changed: 'yes' };
    expect(await sandbox.refresh()).toBe(sandbox);
    expect(sandbox.metadata).toEqual({ changed: 'yes' });
  });

  it('update replaces the network and the ports', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.update({ network: { internet: false, deny: ['1.1.1.1'] }, ports: [{ port: 3000 }, { port: 8080, public: true }] });
    expect(JSON.parse(ctx.fake.requestsTo('PATCH', SANDBOX)[0]!.body.toString())).toEqual({
      network: { internet: false, deny: ['1.1.1.1'] },
      ports: [{ port: 3000 }, { port: 8080, public: true }],
    });
    expect(sandbox.network).toEqual({ internet: false, allow: [], deny: ['1.1.1.1'] });
    expect(sandbox.ports.map((p) => [p.port, p.public])).toEqual([
      [3000, false],
      [8080, true],
    ]);
    expect(sandbox.ports[0]?.url).toBe(`https://3000-${sandbox.id.slice(4)}.preview.test`);
    expect(sandbox.portToken).toMatch(/^ptok_/);
  });

  it('update with one of the two sends only that one', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.update({ ports: [] });
    expect(JSON.parse(ctx.fake.requestsTo('PATCH', SANDBOX)[0]!.body.toString())).toEqual({ ports: [] });
  });

  it('setTimeout moves the expiry', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    await sandbox.setTimeout(1000);
    expect(JSON.parse(ctx.fake.requestsTo('POST', /\/timeout$/)[0]!.body.toString())).toEqual({ timeout_s: 1000 });
    expect(sandbox.expiresAt).toBe(fakeSandbox.expiresAt);
    expect(sandbox.expiresAt).toBeGreaterThanOrEqual(fakeSandbox.createdAt + 1000);
  });

  it('pause, and a call to a paused sandbox raises sandbox_paused', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.pause();
    expect(sandbox.state).toBe('paused');
    expect(sandbox.pausedAt).toBeTypeOf('number');
    expect(await failure(sandbox.commands.run('pwd'))).toMatchObject({ status: 409, code: 'sandbox_paused' });
    await sandbox.pause(); // a paused sandbox answers unchanged
    expect(sandbox.state).toBe('paused');
  });

  it('resume runs it again, and sends timeout_s only when given', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.pause();
    await sandbox.resume();
    expect(sandbox.state).toBe('running');
    await sandbox.pause();
    await sandbox.resume({ timeoutS: 900 });
    const [first, second] = ctx.fake.requestsTo('POST', /\/resume$/);
    expect(first!.body.toString()).toBe('');
    expect(JSON.parse(second!.body.toString())).toEqual({ timeout_s: 900 });
    expect(sandbox.pausedAt).toBeNull();
  });

  it('resume waits for running, as a create does', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.pause();
    ctx.fake.requests.length = 0;
    ctx.fake.nextResume = { state: 'starting', polls: 3 };
    await sandbox.resume();
    expect(sandbox.state).toBe('running');
    expect(ctx.fake.requestsTo('GET', SANDBOX)).toHaveLength(3);
  });

  it('resume throws when the sandbox falls back to paused or stops, and leaves it alone', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.pause();
    ctx.fake.nextResume = { state: 'starting', polls: 1, to: { state: 'paused' } };
    expect(await failure(sandbox.resume())).toMatchObject({ code: 'sandbox_not_running' });
    expect(sandbox.state).toBe('paused');
    expect(ctx.fake.requestsTo('DELETE', SANDBOX)).toHaveLength(0);
  });

  it('delete stops it, and stopping a stopped sandbox is a no-op', async () => {
    const { sandbox } = await ctx.sandbox();
    expect(await sandbox.delete()).toBe(sandbox);
    expect(sandbox).toMatchObject({ state: 'stopped', endReason: 'deleted' });
    expect(sandbox.endedAt).toBeTypeOf('number');
    await sandbox.delete();
    expect(sandbox.state).toBe('stopped');
    expect(ctx.fake.requestsTo('DELETE', SANDBOX)).toHaveLength(2);
    expect((await ctx.keln().sandboxes.get(sandbox.id)).state).toBe('stopped');
  });

  it('await using deletes it on exit', async () => {
    const keln = ctx.keln();
    {
      await using sandbox = await keln.sandboxes.create();
      expect(sandbox.state).toBe('running');
    }
    expect(ctx.fake.only().state).toBe('stopped');
  });
});

describe('keln.sandboxes.get and list', () => {
  it('gets a sandbox by id, and raises sandbox_not_found', async () => {
    const fake = ctx.fake.addSandbox();
    expect((await ctx.keln().sandboxes.get(fake.id)).id).toBe(fake.id);
    expect(await failure(ctx.keln().sandboxes.get('sbx_nope'))).toMatchObject({ status: 404, code: 'sandbox_not_found' });
  });

  it('iterates every page, newest first', async () => {
    const made = Array.from({ length: 7 }, () => ctx.fake.addSandbox().id);
    const seen = await collect(ctx.keln().sandboxes.list({ limit: 3 }));
    expect(seen.map((s) => s.id)).toEqual([...made].reverse());
    expect(seen[0]).toBeInstanceOf(Sandbox);
    const pages = ctx.fake.requestsTo('GET', CREATE);
    expect(pages.map((r) => [r.query.get('limit'), r.query.get('after')])).toEqual([
      ['3', null],
      ['3', '3'],
      ['3', '6'],
    ]);
  });

  it('stops at the end of a list that fits one page', async () => {
    ctx.fake.addSandbox();
    expect(await collect(ctx.keln().sandboxes.list())).toHaveLength(1);
    expect(ctx.fake.requestsTo('GET', CREATE)).toHaveLength(1);
  });

  it('reads no further than asked', async () => {
    for (let i = 0; i < 5; i++) ctx.fake.addSandbox();
    for await (const sandbox of ctx.keln().sandboxes.list({ limit: 2 })) {
      expect(sandbox.state).toBe('running');
      break;
    }
    expect(ctx.fake.requestsTo('GET', CREATE)).toHaveLength(1);
  });

  it('filters by metadata and state', async () => {
    const wanted = ctx.fake.addSandbox({ metadata: { team: 'a', tier: 'x' } });
    ctx.fake.addSandbox({ metadata: { team: 'b' } });
    ctx.fake.addSandbox({ metadata: { team: 'a', tier: 'x' } }, 'stopped');
    const seen = await collect(ctx.keln().sandboxes.list({ metadata: { team: 'a', tier: 'x' }, state: ['running', 'paused'] }));
    expect(seen.map((s) => s.id)).toEqual([wanted.id]);
    const query = ctx.fake.requestsTo('GET', CREATE)[0]!.query;
    expect(query.get('metadata[team]')).toBe('a');
    expect(query.get('state')).toBe('running,paused');
  });

  it('takes one state as a string', async () => {
    const stopped = ctx.fake.addSandbox({}, 'stopped');
    ctx.fake.addSandbox();
    expect((await collect(ctx.keln().sandboxes.list({ state: 'stopped' }))).map((s) => s.id)).toEqual([stopped.id]);
  });

  it('stops on a page that says there is more but gives no cursor', async () => {
    const page = { object: 'list', data: [], has_more: true, next_cursor: null };
    ctx.fake.inject('GET', CREATE, 200, JSON.stringify(page));
    expect(await collect(ctx.keln().sandboxes.list())).toEqual([]);
    expect(ctx.fake.requestsTo('GET', CREATE)).toHaveLength(1);
  });
});
