// Portions adapted from openai-node (Apache-2.0, Copyright 2026 OpenAI) and changed by Keln. See NOTICE.
/** api.keln.ai: how every inference and web call retries, and the platform headers every request carries. */
import { VERSION } from './util.js';

export const DEFAULT_API_MAX_RETRIES = 2;

/** Whether a non-2xx answer is tried again: 408, 409, 429 and every 5xx, unless `x-should-retry` says otherwise. */
export function shouldRetry(status: number, headers: Headers | undefined): boolean {
  // `x-should-retry: true` or `false` from the API decides over the status.
  const said = headers?.get('x-should-retry');
  if (said === 'true') return true;
  if (said === 'false') return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/**
 * Milliseconds before the next try: what `retry-after-ms` or `retry-after` (seconds or a date) asks, when that is
 * between 0 and 60 seconds, else 0.5 s doubling to 8 s, less up to 25%. `retriesTaken` is 0 before the first retry.
 */
export function retryDelayMs(retriesTaken: number, headers: Headers | undefined): number {
  let asked: number | undefined;
  // Milliseconds first, then `retry-after` as seconds or as a date.
  const millis = headers?.get('retry-after-ms');
  if (millis) {
    const value = parseFloat(millis);
    if (!Number.isNaN(value)) asked = value;
  }
  const after = headers?.get('retry-after');
  if (after && asked === undefined) {
    const seconds = parseFloat(after);
    asked = Number.isNaN(seconds) ? Date.parse(after) - Date.now() : seconds * 1000;
  }
  if (asked === undefined || !Number.isFinite(asked) || asked < 0 || asked > 60 * 1000) return defaultRetryDelayMs(retriesTaken);
  return asked;
}

/** 0.5 s doubling to 8 s, less a random part of up to 25%. */
function defaultRetryDelayMs(retriesTaken: number): number {
  const seconds = Math.min(0.5 * Math.pow(2, retriesTaken), 8);
  return seconds * (1 - Math.random() * 0.25) * 1000;
}

const normalizeArch = (arch: string): string => {
  if (arch === 'x32') return 'x32';
  if (arch === 'x86_64' || arch === 'x64') return 'x64';
  if (arch === 'arm') return 'arm';
  if (arch === 'aarch64' || arch === 'arm64') return 'arm64';
  if (arch) return `other:${arch}`;
  return 'unknown';
};

const normalizePlatform = (platform: string): string => {
  platform = platform.toLowerCase();
  if (platform.includes('ios')) return 'iOS';
  if (platform === 'android') return 'Android';
  if (platform === 'darwin') return 'MacOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'freebsd') return 'FreeBSD';
  if (platform === 'openbsd') return 'OpenBSD';
  if (platform === 'linux') return 'Linux';
  if (platform) return `Other:${platform}`;
  return 'Unknown';
};

let platformHeadersCache: Record<string, string> | undefined;

/** What every request says about the SDK and where it runs. */
export function platformHeaders(): Record<string, string> {
  return (platformHeadersCache ??= {
    'x-keln-lang': 'js',
    'x-keln-package-version': VERSION,
    'x-keln-os': normalizePlatform(process.platform ?? 'unknown'),
    'x-keln-arch': normalizeArch(process.arch ?? 'unknown'),
    'x-keln-runtime': 'node',
    'x-keln-runtime-version': process.version ?? 'unknown',
  });
}
