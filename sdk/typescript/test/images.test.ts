import { describe, expect, it } from 'vitest';
import { ConflictError, Keln, NotFoundError, PermissionDeniedError, RateLimitError, SandboxImage } from '../src/index.js';
import { errorBody } from './fake-keln.js';
import { collect, failure, useFake } from './helpers.js';

const ctx = useFake();

const SNAPSHOT = /^\/v1\/sandboxes\/sbx_[a-z0-9]{20}\/snapshot$/;
const IMAGE = /^\/v1\/images\/img_[a-z0-9]{20}$/;
const IMAGES = /^\/v1\/images$/;
const CREATE = /^\/v1\/sandboxes$/;

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('sandbox.snapshot and keln.sandboxImages.create', () => {
  it('saves the sandbox, waits until the image is ready, and carries the API’s fields as attributes', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox({ cpu: 2, memory_mb: 4096 });
    fakeSandbox.files.set('/home/user/app.py', utf8('print(1)\n'));
    const image = await sandbox.snapshot();
    const [post] = ctx.fake.requestsTo('POST', SNAPSHOT);
    expect(post!.path).toBe(`/v1/sandboxes/${sandbox.id}/snapshot`);
    expect(post!.body.toString()).toBe('{}');
    expect(post!.headers['idempotency-key']).toMatch(/^keln-sdk-ts-[0-9a-f-]{36}$/);
    const fake = ctx.fake.onlyImage();
    expect(image).toBeInstanceOf(SandboxImage);
    expect(image).toMatchObject({
      id: fake.id,
      object: 'image',
      state: 'ready',
      sandboxId: sandbox.id,
      template: 'base',
      cpu: 2,
      memoryMb: 4096,
      diskMb: 10240,
      sizeBytes: fake.sizeBytes,
      createdAt: fake.createdAt,
      readyAt: fake.readyAt,
      error: null,
      metadata: {},
    });
    expect(image.id).toMatch(/^img_[a-z0-9]{20}$/);
    expect(image.sizeBytes).toBeGreaterThan(0);
    expect(image.raw).toEqual(fake.toJson());
    expect(ctx.fake.requestsTo('GET', IMAGE)).toHaveLength(1);
    expect(fakeSandbox.state).toBe('running');
  });

  it('saves by the sandbox’s id, with metadata and a caller’s key', async () => {
    const { sandbox } = await ctx.sandbox();
    const image = await ctx.keln().sandboxImages.create(sandbox.id, { metadata: { team: 'x' }, idempotencyKey: 'my-key' });
    const [post] = ctx.fake.requestsTo('POST', SNAPSHOT);
    expect(post!.path).toBe(`/v1/sandboxes/${sandbox.id}/snapshot`);
    expect(JSON.parse(post!.body.toString())).toEqual({ metadata: { team: 'x' } });
    expect(post!.headers['idempotency-key']).toBe('my-key');
    expect(image).toMatchObject({ state: 'ready', sandboxId: sandbox.id, metadata: { team: 'x' } });
  });

  it('gives every save its own key', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.snapshot();
    await ctx.keln().sandboxImages.create(sandbox.id);
    const keys = ctx.fake.requestsTo('POST', SNAPSHOT).map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it('keeps waiting for as long as the save takes', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 40 };
    expect((await sandbox.snapshot()).state).toBe('ready');
    expect(ctx.fake.requestsTo('GET', IMAGE)).toHaveLength(40);
  }, 20_000);

  it('returns the image creating at once with wait: false', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 2 };
    const image = await sandbox.snapshot({ wait: false });
    expect(image).toMatchObject({ state: 'creating', sizeBytes: null, readyAt: null, error: null });
    expect(ctx.fake.requestsTo('GET', IMAGE)).toHaveLength(0);
    expect((await image.refresh()).state).toBe('creating');
    expect((await image.refresh()).state).toBe('ready');
  });

  it('polls through a status read the API refuses for now', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('GET', IMAGE, 503, errorBody(503, 'temporarily_unavailable', 'Retry.'));
    expect((await sandbox.snapshot()).state).toBe('ready');
    expect(ctx.fake.requestsTo('GET', IMAGE)).toHaveLength(2);
  });

  it('returns a failed image with its error, which is a result and not an exception', async () => {
    const { sandbox } = await ctx.sandbox();
    const error = { code: 'snapshot_failed', message: 'The image could not be saved. Try again.' };
    ctx.fake.nextImage = { polls: 2, to: { state: 'failed', error } };
    const image = await sandbox.snapshot();
    expect(image).toMatchObject({ state: 'failed', error, sizeBytes: null, readyAt: null });
    expect(ctx.fake.requestsTo('DELETE', IMAGE)).toHaveLength(0);
  });

  it('deletes the image when the wait fails: the caller never got it', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 5 };
    ctx.fake.inject('GET', IMAGE, 403, errorBody(403, 'account_suspended', 'Suspended.'));
    expect(await failure(sandbox.snapshot())).toMatchObject({ status: 403, code: 'account_suspended' });
    expect(ctx.fake.requestsTo('DELETE', IMAGE)).toHaveLength(1);
    expect(ctx.fake.images.size).toBe(0);
  });

  it('passes a state it does not know through, as a string, and an error code too', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 1, to: { state: 'replicating' } };
    expect((await sandbox.snapshot()).state).toBe('replicating');
    const error = { code: 'disk_unreadable', message: 'New.' };
    ctx.fake.nextImage = { polls: 1, to: { state: 'failed', error } };
    const { sandbox: other } = await ctx.sandbox();
    expect((await other.snapshot()).error).toEqual(error);
  });

  it('raises snapshot_in_progress while an image of the sandbox is creating, at once', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 100 };
    await sandbox.snapshot({ wait: false });
    const error = await failure(sandbox.snapshot());
    expect(error).toBeInstanceOf(ConflictError);
    expect(error).toMatchObject({ status: 409, code: 'snapshot_in_progress' });
    expect(ctx.fake.requestsTo('POST', SNAPSHOT)).toHaveLength(2);
  });

  it('raises sandbox_not_running for a paused sandbox', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.pause();
    expect(await failure(sandbox.snapshot())).toMatchObject({ status: 409, code: 'sandbox_not_running' });
    expect(ctx.fake.images.size).toBe(0);
  });

  it('raises image_limit when the workspace holds its images, after the retries any 429 gets', async () => {
    const { sandbox, fakeSandbox } = await ctx.sandbox();
    ctx.fake.imageLimit = 2;
    ctx.fake.addImage(fakeSandbox);
    ctx.fake.addImage(ctx.fake.addSandbox(), 'creating'); // another sandbox's: one of this one's would be in progress
    ctx.fake.addImage(fakeSandbox, 'failed'); // a failed image takes no room
    const error = await failure(ctx.keln({ maxRetries: 1 }).sandboxImages.create(sandbox.id));
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ status: 429, code: 'image_limit' });
    expect(ctx.fake.requestsTo('POST', SNAPSHOT)).toHaveLength(2);
  });

  it('raises images_not_enabled as the API answers it', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('POST', SNAPSHOT, 403, errorBody(403, 'images_not_enabled', 'Images are not enabled for this workspace.'));
    const error = await failure(sandbox.snapshot());
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error).toMatchObject({ status: 403, code: 'images_not_enabled', message: 'Images are not enabled for this workspace.' });
    expect(ctx.fake.requestsTo('POST', SNAPSHOT)).toHaveLength(1);
  });

  it('raises sandbox_not_found for a sandbox that does not exist', async () => {
    expect(await failure(ctx.keln().sandboxImages.create('sbx_nope'))).toMatchObject({ status: 404, code: 'sandbox_not_found' });
  });
});

describe('retries and idempotency of a save', () => {
  it('tries a save again with the same key, and one image is saved', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.inject('POST', SNAPSHOT, 503, errorBody(503, 'temporarily_unavailable', 'Again.'));
    ctx.fake.inject('POST', SNAPSHOT, 409, errorBody(409, 'idempotency_key_in_use', 'Still saving.'));
    await sandbox.snapshot();
    const posts = ctx.fake.requestsTo('POST', SNAPSHOT);
    expect(posts).toHaveLength(3);
    expect(new Set(posts.map((r) => r.headers['idempotency-key'])).size).toBe(1);
    expect(ctx.fake.images.size).toBe(1);
  });

  it('retries a save whose answer was lost with the same key, so one image is saved', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.loseSnapshotResponses = 1;
    const image = await sandbox.snapshot();
    const posts = ctx.fake.requestsTo('POST', SNAPSHOT);
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers['idempotency-key']).toBe(posts[1]!.headers['idempotency-key']);
    expect(image.id).toBe(ctx.fake.onlyImage().id);
  });

  it('raises 409 idempotency_key_reused at once', async () => {
    const { sandbox } = await ctx.sandbox();
    await sandbox.snapshot({ idempotencyKey: 'once', metadata: { n: '1' } });
    const error = await failure(sandbox.snapshot({ idempotencyKey: 'once', metadata: { n: '2' } }));
    expect(error).toMatchObject({ status: 409, code: 'idempotency_key_reused' });
    expect(ctx.fake.requestsTo('POST', SNAPSHOT)).toHaveLength(2);
  });
});

describe('an image', () => {
  it('refresh updates the object in place, and raw keeps a field newer than the SDK', async () => {
    const { sandbox } = await ctx.sandbox();
    const image = await sandbox.snapshot();
    const fake = ctx.fake.onlyImage();
    fake.metadata.changed = 'yes';
    fake.extraFields = { region: 'us-east-1' };
    expect(await image.refresh()).toBe(image);
    expect(image.metadata).toEqual({ changed: 'yes' });
    expect(image.raw.region).toBe('us-east-1');
  });

  it('wait polls a creating image until it leaves creating, and answers a settled one at once', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 3 };
    const image = await sandbox.snapshot({ wait: false });
    expect(await image.wait()).toBe(image);
    expect(image.state).toBe('ready');
    expect(ctx.fake.requestsTo('GET', IMAGE)).toHaveLength(3);
    await image.wait();
    expect(ctx.fake.requestsTo('GET', IMAGE)).toHaveLength(3);
  });

  it('wait returns a failed image as it is', async () => {
    const { sandbox } = await ctx.sandbox();
    ctx.fake.nextImage = { polls: 1, to: { state: 'failed', error: { code: 'sandbox_stopped', message: 'The sandbox stopped.' } } };
    const image = await sandbox.snapshot({ wait: false });
    expect((await image.wait()).error).toEqual({ code: 'sandbox_stopped', message: 'The sandbox stopped.' });
  });

  it('delete deletes it, and after that it is image_not_found', async () => {
    const { sandbox } = await ctx.sandbox();
    const image = await sandbox.snapshot();
    expect(await image.delete()).toBe(image);
    expect(image.state).toBe('deleted');
    expect(ctx.fake.images.size).toBe(0);
    const again = await failure(image.delete());
    expect(again).toBeInstanceOf(NotFoundError);
    expect(again).toMatchObject({ status: 404, code: 'image_not_found' });
    expect(await failure(image.refresh())).toMatchObject({ status: 404, code: 'image_not_found' });
  });

  it('a delete is tried again after a 503', async () => {
    const { sandbox } = await ctx.sandbox();
    const image = await sandbox.snapshot();
    ctx.fake.inject('DELETE', IMAGE, 503, errorBody(503, 'temporarily_unavailable', 'Again.'));
    expect((await image.delete()).state).toBe('deleted');
    expect(ctx.fake.requestsTo('DELETE', IMAGE)).toHaveLength(2);
  });
});

describe('keln.sandboxImages.get, list and delete', () => {
  it('gets an image by id, and raises image_not_found', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    const fake = ctx.fake.addImage(fakeSandbox);
    const image = await ctx.keln().sandboxImages.get(fake.id);
    expect(image).toBeInstanceOf(SandboxImage);
    expect(image).toMatchObject({ id: fake.id, state: 'ready', sandboxId: fakeSandbox.id });
    const missing = await failure(ctx.keln().sandboxImages.get('img_nope'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing).toMatchObject({ status: 404, code: 'image_not_found' });
  });

  it('iterates every page, newest first', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    const made = Array.from({ length: 7 }, () => ctx.fake.addImage(fakeSandbox).id);
    const seen = await collect(ctx.keln().sandboxImages.list({ limit: 3 }));
    expect(seen.map((i) => i.id)).toEqual([...made].reverse());
    expect(seen[0]).toBeInstanceOf(SandboxImage);
    const pages = ctx.fake.requestsTo('GET', IMAGES);
    expect(pages.map((r) => [r.query.get('limit'), r.query.get('after')])).toEqual([
      ['3', null],
      ['3', '3'],
      ['3', '6'],
    ]);
  });

  it('lists creating, ready and failed images by default, and filters by state', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    const ready = ctx.fake.addImage(fakeSandbox);
    const creating = ctx.fake.addImage(fakeSandbox, 'creating');
    const failed = ctx.fake.addImage(fakeSandbox, 'failed');
    const keln = ctx.keln();
    expect((await collect(keln.sandboxImages.list())).map((i) => i.id)).toEqual([failed.id, creating.id, ready.id]);
    expect(ctx.fake.requestsTo('GET', IMAGES)[0]!.query.has('state')).toBe(false);
    const both = await collect(keln.sandboxImages.list({ state: ['ready', 'failed'] }));
    expect(both.map((i) => i.id)).toEqual([failed.id, ready.id]);
    expect(ctx.fake.requestsTo('GET', IMAGES)[1]!.query.get('state')).toBe('ready,failed');
  });

  it('takes one state as a string', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    const creating = ctx.fake.addImage(fakeSandbox, 'creating');
    ctx.fake.addImage(fakeSandbox);
    expect((await collect(ctx.keln().sandboxImages.list({ state: 'creating' }))).map((i) => i.id)).toEqual([creating.id]);
  });

  it('reads no further than asked', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    for (let i = 0; i < 5; i++) ctx.fake.addImage(fakeSandbox);
    for await (const image of ctx.keln().sandboxImages.list({ limit: 2 })) {
      expect(image.state).toBe('ready');
      break;
    }
    expect(ctx.fake.requestsTo('GET', IMAGES)).toHaveLength(1);
  });

  it('stops on a page that says there is more but gives no cursor', async () => {
    const page = { object: 'list', data: [], has_more: true, next_cursor: null };
    ctx.fake.inject('GET', IMAGES, 200, JSON.stringify(page));
    expect(await collect(ctx.keln().sandboxImages.list())).toEqual([]);
    expect(ctx.fake.requestsTo('GET', IMAGES)).toHaveLength(1);
  });

  it('deletes an image by id, answering it deleted', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    const fake = ctx.fake.addImage(fakeSandbox);
    const deleted = await ctx.keln().sandboxImages.delete(fake.id);
    expect(deleted).toBeInstanceOf(SandboxImage);
    expect(deleted).toMatchObject({ id: fake.id, state: 'deleted' });
    expect(ctx.fake.images.size).toBe(0);
    expect(await failure(ctx.keln().sandboxImages.delete(fake.id))).toMatchObject({ status: 404, code: 'image_not_found' });
  });
});

describe('a sandbox started from an image', () => {
  it('starts with the image’s files and size, and names the image', async () => {
    const { sandbox } = await ctx.sandbox({ cpu: 2, memory_mb: 4096 });
    await sandbox.files.write('/home/user/app.py', 'print(1)\n');
    const image = await sandbox.snapshot();
    ctx.fake.requests.length = 0;
    const started = await ctx.keln().sandboxes.create({ image: image.id });
    expect(JSON.parse(ctx.fake.requestsTo('POST', CREATE)[0]!.body.toString())).toEqual({ image: image.id });
    expect(started).toMatchObject({ image: image.id, template: 'base', cpu: 2, memoryMb: 4096 });
    expect(started.raw.image).toBe(image.id);
    expect(await started.files.readText('/home/user/app.py')).toBe('print(1)\n');
  });

  it('takes cpu and memoryMb over the image’s size', async () => {
    const { sandbox } = await ctx.sandbox({ cpu: 2, memory_mb: 4096 });
    const image = await sandbox.snapshot();
    const started = await ctx.keln().sandboxes.create({ image: image.id, cpu: 4, memoryMb: 8192 });
    expect(started).toMatchObject({ image: image.id, cpu: 4, memoryMb: 8192 });
  });

  it('raises image_not_ready for an image still creating, and image_not_found for one that is gone', async () => {
    const { fakeSandbox } = await ctx.sandbox();
    const creating = ctx.fake.addImage(fakeSandbox, 'creating');
    const keln = ctx.keln();
    const notReady = await failure(keln.sandboxes.create({ image: creating.id }));
    expect(notReady).toBeInstanceOf(ConflictError);
    expect(notReady).toMatchObject({ status: 409, code: 'image_not_ready', param: 'image' });
    const gone = await failure(keln.sandboxes.create({ image: 'img_nope' }));
    expect(gone).toMatchObject({ status: 404, code: 'image_not_found', param: 'image' });
  });

  it('a sandbox from a template has image null, and so has one whose answer leaves the field out', async () => {
    const { sandbox } = await ctx.sandbox();
    expect(sandbox.image).toBeNull();
    const answer = { ...sandbox.raw };
    delete answer.image;
    const keln = new Keln({ apiKey: 'k', maxRetries: 0, fetch: async () => new Response(JSON.stringify(answer), { status: 200 }) });
    expect((await keln.sandboxes.get(sandbox.id)).image).toBeNull();
  });
});
