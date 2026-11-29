import { Api, type KelnOptions } from './api.js';
import { SandboxImages } from './images.js';
import { Audio, Chat, Decisions, Embeddings, Images, Models, Rerank, Responses } from './inference.js';
import { Sandboxes, Templates } from './sandbox.js';
import { Web } from './web.js';

/**
 * The Keln client. The key comes from `apiKey` or `KELN_API_KEY`; without one the constructor throws `KelnError`. The
 * sandbox address comes from `baseUrl`, `KELN_SANDBOX_URL`, or `https://sandbox.keln.ai`, and the address of inference
 * and `keln.web` from `apiUrl`, `KELN_API_URL`, or `https://api.keln.ai`. An address that is not an `http` or `https`
 * URL throws `KelnError` too.
 */
export class Keln {
  readonly sandboxes: Sandboxes;
  readonly templates: Templates;
  /** Images saved from sandboxes. `keln.images` is image generation. */
  readonly sandboxImages: SandboxImages;
  readonly web: Web;
  readonly chat: Chat;
  readonly responses: Responses;
  readonly embeddings: Embeddings;
  readonly rerank: Rerank;
  readonly decisions: Decisions;
  readonly audio: Audio;
  readonly images: Images;
  readonly models: Models;

  constructor(options: KelnOptions = {}) {
    const api = new Api(options);
    this.sandboxes = new Sandboxes(api);
    this.templates = new Templates(api);
    this.sandboxImages = new SandboxImages(api);
    this.web = new Web(api);
    this.chat = new Chat(api);
    this.responses = new Responses(api);
    this.embeddings = new Embeddings(api);
    this.rerank = new Rerank(api);
    this.decisions = new Decisions(api);
    this.audio = new Audio(api);
    this.images = new Images(api);
    this.models = new Models(api);
  }
}
