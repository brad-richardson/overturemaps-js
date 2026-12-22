import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  getFeatureByGersId,
  getLatestRelease,
  getStacCatalog,
  OvertureHttpError,
  readByBbox,
  readByBboxAll,
} from '../src/index.js';
import ids from './fixtures/ids.json' with { type: 'json' };
import { type RecordedRequest, stubFetchWithFixtures } from './helpers/fixture-fetch.js';

const SF = { xmin: -122.52, ymin: 37.7, xmax: -122.35, ymax: 37.83 };

let requests: RecordedRequest[];
let served: typeof fetch;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  clearCache();
  requests = stubFetchWithFixtures();
  served = globalThis.fetch;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Answer the first requests whose URL matches with `failures`, then serve the fixtures. */
function failFirst(
  match: string,
  ...failures: ((init?: RequestInit) => Response | Promise<Response>)[]
) {
  const times: number[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes(match)) {
      times.push(Date.now());
      const failure = failures.shift();
      if (failure) return failure(init);
    }
    return served(url, init);
  });
  return times;
}

const status = (code: number, headers?: HeadersInit) => () =>
  new Response('', { status: code, headers });
const networkError = () => Promise.reject(new TypeError('fetch failed'));

/** Never answers. Only cancelling the request ends it. */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error));
  });

/** Run timers until a promise settles, so that retries take no real time. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false;
  const mark = () => {
    done = true;
  };
  promise.then(mark, mark);
  while (!done) {
    await vi.advanceTimersByTimeAsync(50);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return promise;
}

describe('retries', () => {
  it.each([429, 500, 502, 503, 504])('tries again after status %d', async (code) => {
    const times = failFirst('catalog.json', status(code), status(code));
    expect(await settle(getLatestRelease())).toBe('2026-12-16.0');
    expect(times).toHaveLength(3);
  });

  it('tries again after a network failure while reading a data file', async () => {
    const expected = await readByBboxAll('place', SF);
    clearCache();
    failFirst('type=place', networkError, status(503), networkError);
    expect(await settle(readByBboxAll('place', SF))).toEqual(expected);
  });

  it('tries again when the body breaks off', async () => {
    const brokenBody = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('terminated'));
          },
        })
      );
    const times = failFirst('catalog.json', brokenBody);
    expect(await settle(getLatestRelease())).toBe('2026-12-16.0');
    expect(times).toHaveLength(2);
  });

  it.each([
    [0, [125, 250, 500]],
    [1, [250, 500, 1000]],
  ])('waits longer before each retry (random number %d)', async (random, pauses) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const times = failFirst('catalog.json', status(503), networkError, status(503));
    await settle(getLatestRelease());
    expect(times.slice(1).map((time, i) => time - times[i])).toEqual(pauses);
  });

  it('gives up after three retries, with the status and URL in the error', async () => {
    const times = failFirst('catalog.json', ...Array.from({ length: 9 }, () => status(503)));
    const error = await settle(getStacCatalog().catch((e: unknown) => e));
    expect(error).toBeInstanceOf(OvertureHttpError);
    expect(error).toMatchObject({
      status: 503,
      url: 'https://stac.overturemaps.org/catalog.json',
    });
    expect(times).toHaveLength(4);
  });

  it.each([400, 403, 404])('does not try again after status %d', async (code) => {
    const times = failFirst('catalog.json', status(code));
    await expect(settle(getStacCatalog())).rejects.toThrow(`HTTP ${code}`);
    expect(times).toHaveLength(1);
  });

  it('waits as long as the server asks', async () => {
    const times = failFirst('catalog.json', status(429, { 'Retry-After': '7' }));
    await settle(getLatestRelease());
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(7000);
  });

  it('does not wait when the server asks for a very long pause', async () => {
    const times = failFirst('catalog.json', status(429, { 'Retry-After': '3600' }));
    await expect(settle(getStacCatalog())).rejects.toThrow('HTTP 429');
    expect(times).toHaveLength(1);
  });
});

describe('requests that hang', () => {
  beforeEach(() => {
    // The real one does not use the fake timers.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
  });

  it.each(['catalog.json', 'collections.parquet'])(
    'gives up on %s after 30 seconds, without a retry',
    async (file) => {
      let gaveUpAt = 0;
      const times = failFirst(file, (init) => {
        init!.signal!.addEventListener('abort', () => {
          gaveUpAt = Date.now();
        });
        return hang(init);
      });
      await expect(settle(readByBboxAll('place', SF))).rejects.toThrow(
        /Request timed out after 30000ms: .*\/(catalog\.json|collections\.parquet)$/
      );
      expect(times).toHaveLength(1);
      // Not the whole call: the fake clock also runs while fixtures are read.
      expect(gaveUpAt - times[0]).toBe(30_000);
    }
  );

  it('does not retry a data read that hung until the runtime gave up', async () => {
    const giveUp = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300_000));
      throw new TypeError('fetch failed');
    };
    const times = failFirst('type=place', giveUp);
    await expect(settle(readByBboxAll('place', SF))).rejects.toThrow('fetch failed');
    expect(times).toHaveLength(1);
  });
});

describe('errors', () => {
  it('names the file that could not be read, and keeps the cause', async () => {
    failFirst('type=place', status(403));
    const error = await settle(readByBboxAll('place', SF).catch((e: unknown) => e));
    expect(error).toMatchObject({ message: expect.stringContaining('Failed to read release/') });
    expect((error as Error).cause).toMatchObject({ status: 403 });
  });

  it('reports a file whose size is not known', async () => {
    failFirst('type=place', () => new Response(null));
    await expect(settle(readByBboxAll('place', SF))).rejects.toThrow('did not tell the size');
  });

  it('does not accept a whole file where it asked for a part', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const response = await served(url, init);
      return response.status === 206 ? new Response(response.body) : response;
    });
    await expect(settle(readByBboxAll('place', SF))).rejects.toThrow('Expected a part');
  });
});

describe('cancellation', () => {
  it('makes no request when the signal is already aborted', async () => {
    const reason = new Error('stop');
    const options = { signal: AbortSignal.abort(reason) };
    await expect(getLatestRelease(options)).rejects.toBe(reason);
    await expect(readByBboxAll('place', SF, options)).rejects.toBe(reason);
    await expect(getFeatureByGersId(ids.place, options)).rejects.toBe(reason);
    expect(requests).toEqual([]);
  });

  it('stops even when the answer is already in memory', async () => {
    const southPole = { xmin: 10, ymin: -89.9, xmax: 11, ymax: -89.8 };
    expect(await readByBboxAll('place', southPole)).toEqual([]);
    const reason = new Error('stop');
    const options = { signal: AbortSignal.abort(reason) };
    await expect(getLatestRelease(options)).rejects.toBe(reason);
    await expect(readByBboxAll('place', southPole, options)).rejects.toBe(reason);
    await expect(
      readByBboxAll('place', southPole, { ...options, release: '2026-12-16.0' })
    ).rejects.toBe(reason);
  });

  it('passes the signal to every request', async () => {
    const signals = new Set<AbortSignal | null | undefined>();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      // The catalog and the index have a timeout too, so their signal is a combined one.
      if (!url.includes('//stac.')) signals.add(init?.signal);
      return served(url, init);
    });
    const { signal } = new AbortController();
    await readByBboxAll('place', SF, { signal });
    await getFeatureByGersId(ids.place, { signal });
    expect([...signals]).toEqual([signal]);
  });

  it('stops waiting for a retry', async () => {
    failFirst('catalog.json', status(429, { 'Retry-After': '20' }));
    const controller = new AbortController();
    const result = getLatestRelease({ signal: controller.signal }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort();
    expect(await result).toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops between features, with the reason as the error', async () => {
    const controller = new AbortController();
    const seen: unknown[] = [];
    await expect(async () => {
      for await (const feature of readByBbox('place', SF, { signal: controller.signal })) {
        seen.push(feature);
        controller.abort();
      }
    }).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toHaveLength(1);
  });

  it('can be used again after a cancelled call', async () => {
    await readByBboxAll('place', SF, { signal: AbortSignal.abort() }).catch(() => {});
    expect((await readByBboxAll('place', SF)).length).toBeGreaterThan(0);
  });
});
