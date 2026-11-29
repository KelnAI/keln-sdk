// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
/**
 * Inference on api.keln.ai: chat completions, responses, embeddings, rerank, decisions, transcriptions, speech and
 * images, and the model list.
 *
 * Each call takes the request body its endpoint documents, and any other field of the body reaches the API unchanged.
 * Every call retries by the rules in retry.ts, and returns an `ApiPromise`: await it for the answer, or call
 * `withResponse()` for its headers too.
 */
import { ApiPromise, requestIdOf, type ApiResult } from './api-promise.js';
import type { Api, ApiCallOptions } from './api.js';
import type { Stream } from './streaming.js';
import { createForm, isUploadable, toDataUrl, type Uploadable } from './uploads.js';

/** Per call. */
export type InferenceCallOptions = {
  /** Aborting it ends the call with the signal's reason. */
  signal?: AbortSignal;
  /** Milliseconds the call may take in all, an upload's reading, retries and waits included. Default: no limit. */
  timeout?: number;
  /** Extra request headers. One the SDK also sends, in any letter case, replaces the SDK's. */
  headers?: Record<string, string>;
  /** Extra query parameters. */
  query?: Record<string, string>;
};

/** `_request_id`: the API's id for the request (`x-keln-request-id`). */
export type WithRequestId = { readonly _request_id?: string | undefined };

export type ChatMessage = { role: string; content?: unknown; [field: string]: unknown };

/**
 * How deeply the model thinks. With `none`, the model answers without thinking. The other values set how deeply it
 * thinks, and `xhigh` means the same as `max`. Without this field, a model that thinks uses its deepest setting.
 * `GET /v1/models` lists the levels each model supports in `reasoning.supported_efforts`.
 */
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * The mode the call runs in: `lite` or `standard`. `default` and `standard_only` mean `standard`. `auto`, or no
 * value, uses the mode set on the API key.
 */
export type ServiceTier = 'lite' | 'standard' | 'auto' | 'default' | 'standard_only';

/** Web search on a chat completion. `{}` turns it on with the defaults. */
export type ChatWebSearchOptions = {
  /** Searches per turn: at most 10, the default. */
  max_uses?: number;
  /**
   * Keep results to `allowed_domains`, remove `blocked_domains`, or both. They apply to the pages the model reads
   * too.
   */
  filters?: { allowed_domains?: string[]; blocked_domains?: string[] };
  /** `false`: the model searches but reads no pages. */
  fetch?: boolean;
  /** `true`: the sources the model used, in `message.web_search_sources`. */
  include_sources?: boolean;
  [field: string]: unknown;
};

/** Code execution on a chat completion, turned on by a `code_interpreter` or `shell` tool in `tools`. */
export type CodeExecutionOptions = {
  /** `true`: each run in `message.provider_specific_fields.keln_code_execution`, or in the deltas of a stream. */
  include_events?: boolean;
  /** Runs per response. Default 20, at most 30. */
  max_tool_calls?: number;
  /** Milliseconds a run may take before it is stopped. Default 120000, at most 300000. */
  timeout_ms?: number;
  /** Bytes of each run's output the model gets. Default 16384, at most 65536. */
  max_output_length?: number;
  [field: string]: unknown;
};

export type ChatCompletionCreateParams = {
  model: string;
  messages: ChatMessage[];
  stream?: boolean | null;
  reasoning_effort?: ReasoningEffort;
  service_tier?: ServiceTier;
  web_search_options?: ChatWebSearchOptions;
  code_execution?: CodeExecutionOptions;
  [field: string]: unknown;
};

export type Usage = {
  prompt_tokens: number;
  completion_tokens?: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number; [field: string]: unknown };
  completion_tokens_details?: { reasoning_tokens?: number; [field: string]: unknown };
  /** What the call billed, in USD, searches and code execution included. */
  cost?: number;
  /** Searches the model ran, on a call with web search. */
  web_search_requests?: number;
  /** Seconds of code execution billed, on a call that ran code. */
  code_execution_seconds?: number;
  [field: string]: unknown;
};

export type ChatCompletion = WithRequestId & {
  id: string;
  object: 'chat.completion';
  created?: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: string; content: string | null; reasoning_content?: string | null; tool_calls?: unknown[]; [field: string]: unknown };
    finish_reason: string | null;
    [field: string]: unknown;
  }>;
  usage?: Usage;
  /** The mode that served the call: `standard` or `lite`. */
  service_tier?: string;
  [field: string]: unknown;
};

export type ChatCompletionChunk = {
  id: string;
  object: 'chat.completion.chunk';
  model: string;
  choices: Array<{
    index: number;
    delta: { role?: string; content?: string | null; reasoning_content?: string | null; tool_calls?: unknown[]; [field: string]: unknown };
    finish_reason: string | null;
    [field: string]: unknown;
  }>;
  usage?: Usage | null;
  /** The mode that served the call, on the last chunk. */
  service_tier?: string;
  [field: string]: unknown;
};

export type ResponseCreateParams = {
  model: string;
  input?: string | unknown[];
  stream?: boolean | null;
  /** `effort` works as `reasoning_effort` does on a chat completion. */
  reasoning?: { effort?: ReasoningEffort; summary?: string | null; [field: string]: unknown };
  service_tier?: ServiceTier;
  [field: string]: unknown;
};

/** `usage` on a response. */
export type ResponseUsage = {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: { cached_tokens?: number; [field: string]: unknown };
  output_tokens_details?: { reasoning_tokens?: number; [field: string]: unknown };
  /** Searches the model ran, on a call with web search. */
  web_search_requests?: number;
  /** Seconds of code execution billed, on a call that ran code. */
  code_execution_seconds?: number;
  [field: string]: unknown;
};

export type Response = WithRequestId & {
  id: string;
  object: 'response';
  status: string;
  output: unknown[];
  usage?: ResponseUsage;
  /** The mode that served the call: `standard` or `lite`. */
  service_tier?: string;
  [field: string]: unknown;
};

/** One event of a streamed response: `type` is `response.created`, `response.output_text.delta`, `error`, .... */
export type ResponseStreamEvent = { type: string; [field: string]: unknown };

export type EmbeddingCreateParams = {
  model: string;
  input: string | string[];
  dimensions?: number;
  /** Unset: the SDK asks for base64 and hands back numbers. Set: the answer comes as sent. */
  encoding_format?: 'float' | 'base64';
  user?: string;
  [field: string]: unknown;
};

export type CreateEmbeddingResponse = WithRequestId & {
  object: 'list';
  model: string;
  data: Array<{ object: 'embedding'; index: number; embedding: number[] | string }>;
  usage: Usage;
  [field: string]: unknown;
};

export type RerankCreateParams = {
  model: string;
  query: string;
  documents: Array<string | { text: string }>;
  /** Only the best `top_n`. */
  top_n?: number;
  /** Attach each document's text to its result. */
  return_documents?: boolean;
  /** What "relevant" means for your task, on a model that takes an instruction. */
  instruction?: string;
  [field: string]: unknown;
};

export type RerankResponse = WithRequestId & {
  object: 'rerank';
  model: string;
  /** Best first. `index` is the document's place in `documents`. */
  results: Array<{ index: number; relevance_score: number; document?: { text: string } }>;
  usage: Usage;
  [field: string]: unknown;
};

export type DecisionCreateParams = {
  model: string;
  /** What the questions are about: text or JSON. */
  state: unknown;
  /** Each name to its question: `type` `noul`, `choice` or `score`, with its `instructions`. */
  questions: Record<string, { type: string; instructions: string; [field: string]: unknown }>;
  [field: string]: unknown;
};

export type DecisionResponse = WithRequestId & {
  model: string;
  /** Under the names `questions` used. */
  answers: Record<string, { [field: string]: unknown }>;
  usage?: Usage;
  [field: string]: unknown;
};

/** The answer formats of a transcription. `text`, `srt` and `vtt` come back as a string. */
export type AudioResponseFormat = 'json' | 'text' | 'srt' | 'verbose_json' | 'vtt' | 'diarized_json';

export type TranscriptionCreateParams = {
  /** The audio: a `File`, `Blob`, `Response` or async iterable of bytes (`fs.createReadStream(path)`); see `toFile`. */
  file: Uploadable;
  model: string;
  response_format?: AudioResponseFormat;
  language?: string;
  languages?: string[];
  /** Spelling hints for names and terms. */
  keywords?: string[];
  prompt?: string;
  temperature?: number;
  /** With `response_format: 'verbose_json'`. */
  timestamp_granularities?: Array<'word' | 'segment'>;
  chunking_strategy?: 'auto' | Record<string, unknown>;
  include?: string[];
  known_speaker_names?: string[];
  known_speaker_references?: string[];
  [field: string]: unknown;
};

/** `usage` on a transcription: the audio's length and what it billed. */
export type TranscriptionUsage = { type: 'duration'; seconds: number; cost?: number; [field: string]: unknown };

export type Transcription = WithRequestId & { text: string; usage?: TranscriptionUsage; [field: string]: unknown };

export type TranscriptionVerbose = WithRequestId & {
  task?: string;
  language: string;
  duration: number;
  text: string;
  segments?: Array<{ id: number; start: number; end: number; text: string; speaker?: number; [field: string]: unknown }>;
  words?: Array<{ word: string; start: number; end: number; speaker?: number; [field: string]: unknown }>;
  usage?: TranscriptionUsage;
  [field: string]: unknown;
};

export type TranscriptionDiarized = WithRequestId & {
  task?: string;
  duration: number;
  text: string;
  segments: Array<{ type: 'transcript.text.segment'; id: string; start: number; end: number; text: string; speaker: string; [field: string]: unknown }>;
  usage?: TranscriptionUsage;
  [field: string]: unknown;
};

/** One turn of a conversation: a stretch of text in one voice, with its own style direction. */
export type SpeechTurn = { text: string; voice?: string; instructions?: string };

export type SpeechCreateParams = {
  model: string;
  /** The text, or a list of turns for a conversation (at most two voices). */
  input: string | SpeechTurn[];
  /** One of the model's own voices, which `GET /v1/models` lists as `supported_voices`. */
  voice?: string;
  /** How to say it: a style direction. */
  instructions?: string;
  response_format?: 'mp3' | 'opus' | 'flac' | 'wav' | 'pcm';
  speed?: number;
  stream_format?: 'audio';
  [field: string]: unknown;
};

/** What a speech answer billed, from its headers: text tokens in, audio tokens out, USD, and the audio's seconds. */
export type SpeechUsage = { prompt_tokens?: number; completion_tokens?: number; cost?: number; seconds?: number };

/** A speech answer: the audio and what it cost. `arrayBuffer()` gives the audio as an `ArrayBuffer`. */
export type SpeechAudio = WithRequestId & {
  readonly content: Uint8Array;
  readonly contentType: string | undefined;
  readonly usage: SpeechUsage;
  arrayBuffer(): Promise<ArrayBuffer>;
};

/**
 * An image an edit starts from: a file (a `File`, `Blob`, `Response` or stream; `toFile` makes one from bytes), a link
 * (an https link or a base64 data URL), or an `{ image_url }` object.
 */
export type ImageInput = Uploadable | string | { image_url: string | { url: string }; [field: string]: unknown };

/** The fields `keln.images.generate` and `keln.images.edit` share, Keln's `aspect_ratio` and `resolution` among them. */
type ImageRequestBase = {
  model: string;
  prompt: string;
  /** `auto`, `WIDTHxHEIGHT`, or a resolution such as `2K`. `GET /v1/models` lists a model's sizes in `supported_parameters`. */
  size?: string;
  /** Keln's: one of the model's aspect ratios, such as `16:9`. */
  aspect_ratio?: string;
  /** Keln's: one of the model's resolutions, such as `2K`. */
  resolution?: string;
  background?: 'transparent' | 'opaque' | 'auto';
  complexity?: 'low' | 'medium' | 'high';
  frame_count?: number;
  frame_duration_ms?: number;
  n?: number;
  output_compression?: number;
  partial_images?: number;
  response_format?: 'url' | 'b64_json';
  safety_identifier?: string;
  stream?: boolean | null;
  user?: string;
};

export type ImageGenerateParams = ImageRequestBase & {
  moderation?: 'low' | 'auto';
  output_format?: 'png' | 'jpeg' | 'webp' | 'gif' | 'svg';
  quality?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto' | 'standard' | 'hd';
  style?: 'vivid' | 'natural';
  svg?: Record<string, unknown>;
  [field: string]: unknown;
};

export type ImageEditParams = ImageRequestBase & {
  /** One image or several. Files alone go as multipart; with a link, the edit goes as JSON. */
  image: ImageInput | ImageInput[];
  input_fidelity?: 'high' | 'low';
  markup?: Uploadable;
  mask?: Uploadable;
  output_format?: 'png' | 'jpeg' | 'webp' | 'gif';
  quality?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto' | 'standard';
  [field: string]: unknown;
};

/** `usage` on an image answer: tokens in and out, and what the call billed. */
export type ImageUsage = {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  /** The prompt's tokens, and the tokens of the pictures sent. */
  input_tokens_details?: { text_tokens: number; image_tokens: number; [field: string]: unknown };
  /** The picture's tokens, and the model's thinking and any words it wrote beside the picture. */
  output_tokens_details?: { image_tokens: number; text_tokens: number; [field: string]: unknown };
  /** What the call billed, in USD. */
  cost?: number;
  [field: string]: unknown;
};

/** An image answer: the picture as base64 in `data[0].b64_json`, its size, format and usage. */
export type ImagesResponse = WithRequestId & {
  created: number;
  data: Array<{ b64_json: string; media_type?: string; [field: string]: unknown }>;
  size?: string;
  output_format?: string;
  background?: string;
  usage?: ImageUsage;
  [field: string]: unknown;
};

/** The one event of a streamed image answer: `image_generation.completed`, or `image_edit.completed` on an edit. */
export type ImageStreamEvent = {
  type: 'image_generation.completed' | 'image_edit.completed' | (string & {});
  b64_json: string;
  media_type?: string;
  created_at?: number;
  size?: string;
  output_format?: string;
  usage?: ImageUsage;
  [field: string]: unknown;
};

/** One model of `GET /v1/models`. */
export type Model = {
  /** The id a request names in `model`. */
  id: string;
  object: 'model';
  owned_by: string;
  /** A constant. It is not a date: `added` is. */
  created: number;
  /** Unix seconds: the date the catalog lists the model under. */
  added?: number;
  /** The context window in tokens, prompt and output together. Absent on transcription, speech and image models. */
  context_length?: number;
  /** What the model takes: `['text']`, `['text', 'image']`, or `['audio']` for a transcription model. */
  input_modalities: string[];
  /**
   * What the model returns, and so the call that serves it: `text` (chat completions and responses), `embeddings`,
   * `rerank`, `decisions`, `transcription`, `speech` or `image`.
   */
  output_modalities: string[];
  /** On a model that thinks: whether thinking can be switched off, the levels it grades, and the one it runs by default. */
  reasoning?: { mandatory: boolean; supported_efforts?: string[]; default_effort?: string; [field: string]: unknown };
  /**
   * USD per unit, as strings. On a chat model, per token: `prompt`, `completion`, `input_cache_read`. A transcription
   * model's `prompt` is per second of audio; a speech model's `completion` per audio token; an image model adds
   * `image_output`, per image token out.
   */
  pricing: { prompt: string; completion: string; input_cache_read?: string; image_output?: string; [field: string]: unknown };
  /** On a speech model: the names its `voice` takes. */
  supported_voices?: string[];
  /** On an image model: what a request may ask of it, each field with its values. */
  supported_parameters?: Record<string, unknown>;
  /** Live speed: `tps_p50` output tokens per second, `ttft_p50_ms` milliseconds to the first token, as of `as_of`. */
  performance?: { tps_p50: number; ttft_p50_ms?: number; as_of: number; [field: string]: unknown };
  [field: string]: unknown;
};

/** `GET /v1/models`: every model a request can name. */
export type ModelList = WithRequestId & { object: 'list'; data: Model[]; [field: string]: unknown };

/** `keln.models.list()`: await it for the list, or loop over it with `for await` for each model. */
export class ModelListPromise extends ApiPromise<ModelList> implements AsyncIterable<Model> {
  async *[Symbol.asyncIterator](): AsyncIterator<Model> {
    const list = await this;
    yield* list.data;
  }
}

/** A header as a number, absent when it is missing or not one. */
function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** `make` started now, its answer as an `ApiPromise`: for a call that has work to do before it sends. */
function later<T>(make: () => Promise<ApiResult<T>>): ApiPromise<T> {
  return new ApiPromise(make());
}

function callOptions(operation: string, json: unknown, options: InferenceCallOptions): ApiCallOptions {
  return {
    operation,
    json,
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.timeout !== undefined && { timeout: options.timeout }),
    ...(options.headers !== undefined && { headers: options.headers }),
    ...(options.query !== undefined && { query: options.query }),
  };
}

/** Little-endian 32-bit floats from base64: an embedding asked for as base64, handed back as numbers. */
export function toFloat32Array(base64Str: string): number[] {
  const buf = Buffer.from(base64Str, 'base64');
  if (buf.length % Float32Array.BYTES_PER_ELEMENT !== 0) {
    throw new RangeError('Invalid base64-encoded float32 array: byte length must be a multiple of 4');
  }
  return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.length / Float32Array.BYTES_PER_ELEMENT));
}

/** `keln.chat.completions`. */
export class Completions {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * A chat completion, `POST /v1/chat/completions`, with Keln's `reasoning_effort`, `service_tier`,
   * `web_search_options` and `code_execution`. With `stream: true`, a `Stream` of chunks: one that ends early with
   * Keln's `stream_interrupted` chunk throws `KelnApiError` with that `code`.
   */
  create(body: ChatCompletionCreateParams & { stream: true }, options?: InferenceCallOptions): ApiPromise<Stream<ChatCompletionChunk>>;
  create(body: ChatCompletionCreateParams & { stream?: false | null }, options?: InferenceCallOptions): ApiPromise<ChatCompletion>;
  create(body: ChatCompletionCreateParams, options?: InferenceCallOptions): ApiPromise<ChatCompletion | Stream<ChatCompletionChunk>>;
  create(body: ChatCompletionCreateParams, options: InferenceCallOptions = {}): ApiPromise<ChatCompletion> | ApiPromise<Stream<ChatCompletionChunk>> {
    const sent = callOptions('chat completion', body, options);
    if (body.stream === true) return new ApiPromise(this.#api.apiStream<ChatCompletionChunk>('/v1/chat/completions', sent));
    return new ApiPromise(this.#api.apiJson<ChatCompletion>('/v1/chat/completions', sent));
  }
}

/** `keln.chat`. */
export class Chat {
  readonly completions: Completions;

  constructor(api: Api) {
    this.completions = new Completions(api);
  }
}

/** `keln.responses`. */
export class Responses {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * A response, `POST /v1/responses`, with Keln's `service_tier`. With `stream: true`, a `Stream` of its events. A
   * failure after the stream started arrives as an `error` event and `response.failed`, which pass through to be read.
   */
  create(body: ResponseCreateParams & { stream: true }, options?: InferenceCallOptions): ApiPromise<Stream<ResponseStreamEvent>>;
  create(body: ResponseCreateParams & { stream?: false | null }, options?: InferenceCallOptions): ApiPromise<Response>;
  create(body: ResponseCreateParams, options?: InferenceCallOptions): ApiPromise<Response | Stream<ResponseStreamEvent>>;
  create(body: ResponseCreateParams, options: InferenceCallOptions = {}): ApiPromise<Response> | ApiPromise<Stream<ResponseStreamEvent>> {
    const sent = callOptions('response', body, options);
    if (body.stream === true) return new ApiPromise(this.#api.apiStream<ResponseStreamEvent>('/v1/responses', sent));
    return new ApiPromise(this.#api.apiJson<Response>('/v1/responses', sent));
  }
}

/** `keln.embeddings`. */
export class Embeddings {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * Embeddings, `POST /v1/embeddings`. Without `encoding_format` the SDK asks for base64, a quarter of the bytes, and
   * hands back numbers; with one, the answer comes as the API sent it.
   */
  create(body: EmbeddingCreateParams, options: InferenceCallOptions = {}): ApiPromise<CreateEmbeddingResponse> {
    return later(async () => {
      const asked = body.encoding_format !== undefined;
      const sent = asked ? body : { ...body, encoding_format: 'base64' as const };
      const result = await this.#api.apiJson<CreateEmbeddingResponse>('/v1/embeddings', callOptions('embeddings', sent, options));
      if (!asked) {
        for (const item of result.data.data ?? []) {
          if (typeof item.embedding === 'string') item.embedding = toFloat32Array(item.embedding);
        }
      }
      return result;
    });
  }
}

/** `keln.rerank`. */
export class Rerank {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** Documents ranked against `query`, `POST /v1/rerank`. */
  create(body: RerankCreateParams, options: InferenceCallOptions = {}): ApiPromise<RerankResponse> {
    return new ApiPromise(this.#api.apiJson<RerankResponse>('/v1/rerank', callOptions('rerank', body, options)));
  }
}

/** `keln.decisions`. */
export class Decisions {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /** Typed answers about one `state`, `POST /v1/decisions`. */
  create(body: DecisionCreateParams, options: InferenceCallOptions = {}): ApiPromise<DecisionResponse> {
    return new ApiPromise(this.#api.apiJson<DecisionResponse>('/v1/decisions', callOptions('decision', body, options)));
  }
}

/** `keln.audio.transcriptions`. */
export class Transcriptions {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * Audio to text, `POST /v1/audio/transcriptions`, sent multipart, arrays as repeated `name[]` fields. `text`, `srt`
   * and `vtt` answers come back as a string, every other format as an object with `text` and `usage` (`seconds`,
   * `cost`). `diarize: true` in the body puts speakers on a `verbose_json` answer, and `keyterms` adds spelling hints
   * as `keywords` does. The call's `signal` and `timeout` cover reading the file into memory too.
   */
  create(body: TranscriptionCreateParams & { response_format: 'text' | 'srt' | 'vtt' }, options?: InferenceCallOptions): ApiPromise<string>;
  create(body: TranscriptionCreateParams & { response_format: 'verbose_json' }, options?: InferenceCallOptions): ApiPromise<TranscriptionVerbose>;
  create(body: TranscriptionCreateParams & { response_format: 'diarized_json' }, options?: InferenceCallOptions): ApiPromise<TranscriptionDiarized>;
  create(body: TranscriptionCreateParams & { response_format?: 'json' }, options?: InferenceCallOptions): ApiPromise<Transcription>;
  create(
    body: TranscriptionCreateParams,
    options: InferenceCallOptions = {},
  ): ApiPromise<string | Transcription | TranscriptionVerbose | TranscriptionDiarized> {
    const call: ApiCallOptions = { ...callOptions('transcription', undefined, options), startedAt: Date.now() };
    return later<string | Transcription>(async () => {
      const sent = { ...call, form: await this.#api.before(call, (signal) => createForm(body, signal)) };
      const format = body.response_format;
      if (format === 'text' || format === 'srt' || format === 'vtt') {
        return await this.#api.apiText('/v1/audio/transcriptions', sent);
      }
      return await this.#api.apiJson<Transcription>('/v1/audio/transcriptions', sent);
    });
  }
}

/** `keln.audio.speech`. */
export class Speech {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * Text to audio, `POST /v1/audio/speech`. `input` is the text, or a list of turns for a conversation. The answer is
   * the audio (MP3 unless `response_format` says otherwise) with its usage and cost, read from the answer's headers.
   */
  create(body: SpeechCreateParams, options: InferenceCallOptions = {}): ApiPromise<SpeechAudio> {
    return later(async () => {
      const { data: content, response } = await this.#api.apiBytes('/v1/audio/speech', callOptions('speech', body, options));
      const headers = response.headers;
      const usage: SpeechUsage = {};
      for (const [key, header] of [
        ['prompt_tokens', 'x-keln-usage-prompt-tokens'],
        ['completion_tokens', 'x-keln-usage-completion-tokens'],
        ['cost', 'x-keln-usage-cost'],
        ['seconds', 'x-keln-audio-seconds'],
      ] as const) {
        const value = headerNumber(headers, header);
        if (value !== undefined) usage[key] = value;
      }
      const audio: SpeechAudio = {
        content,
        contentType: headers.get('content-type') ?? undefined,
        usage,
        arrayBuffer: async () => content.slice().buffer,
      };
      Object.defineProperty(audio, '_request_id', { value: requestIdOf(headers), enumerable: false, writable: false });
      return { data: audio, response };
    });
  }
}

/** `keln.audio`. */
export class Audio {
  readonly transcriptions: Transcriptions;
  readonly speech: Speech;

  constructor(api: Api) {
    this.transcriptions = new Transcriptions(api);
    this.speech = new Speech(api);
  }
}

/** One image in the JSON form of an edit: a file as a base64 data URL, a link or `{ image_url }` as it is. */
async function jsonImage(value: ImageInput, signal: AbortSignal | undefined): Promise<unknown> {
  return isUploadable(value) ? await toDataUrl(value, signal) : value;
}

/** `keln.images`. */
export class Images {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * A picture from a prompt, `POST /v1/images/generations`, with Keln's `aspect_ratio` and `resolution` beside
   * `size`. The picture is `data[0].b64_json`, base64, beside its `media_type`, the answer's `size` and
   * `output_format`, and `usage` (tokens and `cost`). With `stream: true`, a `Stream` of one `image_generation.completed`
   * event with the same fields. A request the model's filter blocks throws `BadRequestError` with the code
   * `moderation_blocked`.
   */
  generate(body: ImageGenerateParams & { stream: true }, options?: InferenceCallOptions): ApiPromise<Stream<ImageStreamEvent>>;
  generate(body: ImageGenerateParams & { stream?: false | null }, options?: InferenceCallOptions): ApiPromise<ImagesResponse>;
  generate(body: ImageGenerateParams, options?: InferenceCallOptions): ApiPromise<ImagesResponse | Stream<ImageStreamEvent>>;
  generate(body: ImageGenerateParams, options: InferenceCallOptions = {}): ApiPromise<ImagesResponse> | ApiPromise<Stream<ImageStreamEvent>> {
    const sent = callOptions('image generation', body, options);
    if (body.stream === true) return new ApiPromise(this.#api.apiStream<ImageStreamEvent>('/v1/images/generations', sent));
    return new ApiPromise(this.#api.apiJson<ImagesResponse>('/v1/images/generations', sent));
  }

  /**
   * Pictures changed by a prompt, `POST /v1/images/edits`, with the same answer as `generate`. `image` is one image or
   * several: files (`File`, `Blob`, `Response` or a stream) go multipart, one as `image` and several as repeated
   * `image[]`. With a link (an https link or a data URL) among them, the edit goes as JSON in `images`, each file as a
   * data URL. Without a `size`, `aspect_ratio` or `resolution` the model follows the shape of the picture. With
   * `stream: true`, a `Stream` of one `image_edit.completed` event. The call's `signal` and `timeout` cover reading the
   * files into memory too.
   */
  edit(body: ImageEditParams & { stream: true }, options?: InferenceCallOptions): ApiPromise<Stream<ImageStreamEvent>>;
  edit(body: ImageEditParams & { stream?: false | null }, options?: InferenceCallOptions): ApiPromise<ImagesResponse>;
  edit(body: ImageEditParams, options?: InferenceCallOptions): ApiPromise<ImagesResponse | Stream<ImageStreamEvent>>;
  edit(body: ImageEditParams, options: InferenceCallOptions = {}): ApiPromise<ImagesResponse | Stream<ImageStreamEvent>> {
    const call: ApiCallOptions = { ...callOptions('image edit', undefined, options), startedAt: Date.now() };
    return later<ImagesResponse | Stream<ImageStreamEvent>>(async () => {
      const { image, mask, markup, ...fields } = body;
      const images = Array.isArray(image) ? image : [image];
      const sent = await this.#api.before(call, async (signal): Promise<ApiCallOptions> => {
        if ([...images, mask, markup].every((f) => f === undefined || isUploadable(f))) {
          return { ...call, form: await createForm(body, signal) };
        }
        const json: Record<string, unknown> = { images: await Promise.all(images.map((i) => jsonImage(i, signal))), ...fields };
        if (markup !== undefined) json.markup = await jsonImage(markup, signal);
        if (mask !== undefined) json.mask = await jsonImage(mask, signal);
        return { ...call, json };
      });
      if (body.stream === true) return await this.#api.apiStream<ImageStreamEvent>('/v1/images/edits', sent);
      return await this.#api.apiJson<ImagesResponse>('/v1/images/edits', sent);
    });
  }
}

/** `keln.models`. */
export class Models {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  /**
   * Every model a request can name, `GET /v1/models`: its context window, prices, what it takes and returns, and for
   * some models their voices, sizes or thinking levels. Await it for the list, or loop over it with `for await`.
   */
  list(options: InferenceCallOptions = {}): ModelListPromise {
    return new ModelListPromise(this.#api.apiJson<ModelList>('/v1/models', { ...callOptions('model list', undefined, options), method: 'GET' }));
  }
}
