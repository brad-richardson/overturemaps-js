import { build } from 'esbuild';
import { expect, it } from 'vitest';

it('bundles for browsers, without Node modules or WebAssembly, and stays small', async () => {
  // esbuild fails on imports it cannot resolve, such as Node's own modules.
  const { outputFiles } = await build({
    stdin: { contents: `export * from './src/index.ts'`, resolveDir: process.cwd() },
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  expect(outputFiles).toHaveLength(1);
  expect(outputFiles[0].text).not.toMatch(/node:|WebAssembly|\.wasm/);
  expect(outputFiles[0].contents.length).toBeLessThan(100_000);
});
