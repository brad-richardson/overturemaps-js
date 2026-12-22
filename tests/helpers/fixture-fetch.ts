import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

const FIXTURES = new URL('../fixtures/', import.meta.url);

/** The hosts the library talks to, and the fixture folder that stands in for each. */
const HOSTS: Record<string, string> = {
  'https://stac.overturemaps.org/': 'stac/',
  'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/': 's3/',
};

export interface RecordedRequest {
  method: string;
  url: string;
  range: string | null;
  status: number;
}

/**
 * Replace `fetch` with one that serves the recorded fixtures, with HEAD and range
 * support like S3. Nothing reaches the network: unknown hosts throw.
 *
 * @returns The requests made so far
 */
export function stubFetchWithFixtures(): RecordedRequest[] {
  const requests: RecordedRequest[] = [];

  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const response = await serve(request);
    requests.push({
      method: request.method,
      url: request.url,
      range: request.headers.get('range'),
      status: response.status,
    });
    return response;
  });

  return requests;
}

async function serve(request: Request): Promise<Response> {
  const host = Object.keys(HOSTS).find((prefix) => request.url.startsWith(prefix));
  if (!host) {
    throw new Error(`Test tried to reach the network: ${request.url}`);
  }

  const path = decodeURIComponent(request.url.slice(host.length));
  let body: Buffer<ArrayBuffer>;
  try {
    body = await readFile(fileURLToPath(new URL(HOSTS[host] + path, FIXTURES)));
  } catch {
    return new Response('Not found', { status: 404, statusText: 'Not Found' });
  }

  if (request.method === 'HEAD') {
    return new Response(null, { headers: { 'Content-Length': String(body.length) } });
  }

  const range = request.headers.get('range')?.match(/^bytes=(\d+)-(\d*)$/);
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]) + 1, body.length) : body.length;
    return new Response(body.subarray(start, end), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end - 1}/${body.length}` },
    });
  }

  return new Response(body);
}
