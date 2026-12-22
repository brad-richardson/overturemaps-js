import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readSmallParquet } from '../src/geoparquet.js';
import { clearCache, getFilesFromStac } from '../src/index.js';
import { stubFetchWithFixtures } from './helpers/fixture-fetch.js';

vi.mock('../src/geoparquet.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/geoparquet.js')>();
  return { ...original, readSmallParquet: vi.fn(original.readSmallParquet) };
});

const RELEASE = '2026-12-16.0';
const SF = { xmin: -122.52, ymin: 37.7, xmax: -122.35, ymax: 37.83 };

beforeEach(() => {
  clearCache();
  stubFetchWithFixtures();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('says so when the index has no usable files, and reads it again next time', async () => {
  // Overture has moved the file URLs within `assets` before.
  const assets = { 'aws-https': { href: 'https://example.com/file.parquet' } };
  vi.mocked(readSmallParquet).mockResolvedValueOnce([
    { type: 'Feature', collection: 'place', bbox: SF, assets },
  ]);
  await expect(getFilesFromStac('place', SF, RELEASE)).rejects.toThrow('names no data files');
  expect(await getFilesFromStac('place', SF, RELEASE)).toHaveLength(1);
});
