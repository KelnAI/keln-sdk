// A customer's code against the installed @keln.ai/sdk's types: tsc --noEmit --strict must accept it, with
// moduleResolution nodenext and bundler. Never run.
import {
  Keln,
  KelnApiError,
  NotFoundError,
  type KelnOptions,
  type Sandbox,
  VERSION,
} from '@keln.ai/sdk';

const options: KelnOptions = { apiKey: 'k', maxRetries: 2 };
const keln = new Keln(options);
const version: string = VERSION;

export async function customer(signal: AbortSignal): Promise<string> {
  const list = await keln.models.list();
  const first: string | undefined = list.data[0]?.id;
  const { response, request_id } = await keln.models.list().withResponse();
  const status: number = response.status;
  const chat = await keln.chat.completions.create({ model: 'maker/model', messages: [{ role: 'user', content: 'hi' }] });
  const stream = await keln.chat.completions.create({
    model: 'maker/model',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  for await (const chunk of stream) void chunk;
  const sandbox: Sandbox = await keln.sandboxes.create({ timeoutS: 600, signal });
  const result = await sandbox.commands.run('echo hi');
  const code: number | null = result.exitCode;
  await sandbox.delete();
  try {
    await keln.sandboxes.get('sbx_missing');
  } catch (e) {
    if (e instanceof NotFoundError) return e.code ?? '';
    if (e instanceof KelnApiError) return String(e.status);
  }
  return `${version} ${first} ${status} ${request_id} ${JSON.stringify(chat).length} ${code}`;
}
