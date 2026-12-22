import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type RecordedRequest, stubFetchWithFixtures } from './helpers/fixture-fetch.js';

const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
const examples = [...readme.matchAll(/^## ([^\n]+)|^```typescript\n(.*?)^```/gms)].reduce<
  { title: string; code: string }[]
>((found, [, heading, code]) => {
  if (heading) return [...found, { title: heading, code: '' }];
  const { title } = found.at(-1)!;
  return [...found, { title, code }];
}, []);

let requests: RecordedRequest[];

beforeEach(() => {
  requests = stubFetchWithFixtures();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('README examples', () => {
  const runnable = examples.filter(({ code }) => code);

  it('are found', () => {
    expect(runnable).toHaveLength(5);
  });

  it.each(runnable)('$title', async ({ code }) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { outputFiles } = await build({
      stdin: { contents: code, loader: 'ts', resolveDir: process.cwd() },
      alias: { '@bradrichardson/overturemaps': './src/index.ts' },
      bundle: true,
      write: false,
      format: 'esm',
      target: 'es2022',
    });
    const module = Buffer.from(outputFiles[0].contents).toString('base64');
    await import(/* @vite-ignore */ `data:text/javascript;base64,${module}`);

    expect(error).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
    for (const values of log.mock.calls) expect(values).not.toContain(undefined);
    expect(requests.every(({ status }) => status < 400)).toBe(true);
  });
});
