/**
 * HTTP requests with retries, timeouts and cancellation.
 */

/** Options that every function that makes requests accepts. */
export interface RequestOptions {
  /** Cancels the requests. The call then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/** A server answered with an error status, after any retries. */
export class OvertureHttpError extends Error {
  override readonly name = 'OvertureHttpError';
  /** HTTP status code, such as 404 */
  readonly status: number;
  /** The URL that was requested */
  readonly url: string;

  constructor(url: string, status: number, statusText: string) {
    super(`HTTP ${status}${statusText && ` ${statusText}`} from ${url}`);
    this.status = status;
    this.url = url;
  }
}

const MAX_RETRIES = 3;
const FIRST_RETRY_MS = 250;
/** Give up instead of waiting when a server asks for a longer pause than this. */
const MAX_RETRY_AFTER_MS = 30_000;
/**
 * An attempt that fails after longer than this is not retried. Large reads have no
 * timeout, because in browsers they can wait a long time for a free connection. But a
 * connection that hangs until the browser or Node gives up should not do so four times.
 */
const MAX_RETRIED_ATTEMPT_MS = 60_000;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

interface FetchOptions extends RequestOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  /** Limit for one attempt, including its body, for small files. It is not retried. */
  timeoutMs?: number;
}

/**
 * Request a URL and read its body with `read`. Network failures, including those while
 * the body is read, and the statuses 429, 500, 502, 503 and 504 are retried.
 */
export async function request<T>(
  url: string,
  read: (response: Response) => Promise<T> | T,
  { signal, timeoutMs, ...init }: FetchOptions = {}
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
    const signals = [signal, timeout].filter((s) => s !== undefined);

    let retryAfterMs: number | undefined;
    try {
      const response = await fetch(url, {
        ...init,
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      });
      if (response.ok) {
        return await read(response);
      }
      retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'));
      await response.body?.cancel();
      throw new OvertureHttpError(url, response.status, response.statusText);
    } catch (error) {
      signal?.throwIfAborted();
      if (timeout?.aborted) {
        throw new Error(`Request timed out after ${timeoutMs}ms: ${url}`, { cause: error });
      }
      // fetch rejects with a TypeError when the network fails.
      const temporary =
        error instanceof OvertureHttpError
          ? RETRY_STATUSES.has(error.status)
          : error instanceof TypeError;
      const tooLong =
        Date.now() - startedAt > MAX_RETRIED_ATTEMPT_MS || (retryAfterMs ?? 0) > MAX_RETRY_AFTER_MS;
      if (!temporary || tooLong || attempt >= MAX_RETRIES) {
        throw error;
      }
      // Wait 50-100% of 250, 500, then 1000 ms, so that clients do not retry in step.
      const backoffMs = FIRST_RETRY_MS * 2 ** attempt * (0.5 + Math.random() / 2);
      await sleep(retryAfterMs ?? backoffMs, signal);
    }
  }
}

/** Parse a Retry-After header: a number of seconds, or a date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Add context to an error, keeping the original as its cause. Cancellation is passed on
 * unchanged, so that callers can recognise it.
 */
export function withContext(message: string, error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) return error;
  return new Error(`${message}: ${error instanceof Error ? error.message : String(error)}`, {
    cause: error,
  });
}
