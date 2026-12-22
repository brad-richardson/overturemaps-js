import { readFile } from 'node:fs/promises';
import { parquetMetadata } from 'hyparquet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  closeDb,
  getFeatureByGersId,
  getStacCatalog,
  queryGersRegistry,
  readByBboxAll,
} from '../src/index.js';
import ids from './fixtures/ids.json' with { type: 'json' };
import { type RecordedRequest, stubFetchWithFixtures } from './helpers/fixture-fetch.js';

const TYPES = ['place', 'building', 'segment', 'division_area'] as const;
const SF = { xmin: -122.52, ymin: 37.7, xmax: -122.35, ymax: 37.83 };
const UNKNOWN = '00000000-0000-0000-0000-000000000000';

let requests: RecordedRequest[];

beforeEach(() => {
  clearCache();
  requests = stubFetchWithFixtures();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('queryGersRegistry', () => {
  it.each(TYPES)('finds the file and bounding box of a %s', async (type) => {
    const entry = await queryGersRegistry(ids[type]);
    // Relative to the bucket, so that it can be appended to the bucket's URL.
    expect(entry?.filepath).toMatch(new RegExp(`^release/2026-12-16\\.0/theme=\\w+/type=${type}/`));
    expect(entry?.bbox?.xmin).toBeLessThanOrEqual(entry!.bbox!.xmax);
    expect(entry?.bbox?.ymin).toBeLessThanOrEqual(entry!.bbox!.ymax);
    expect(entry?.version).toEqual(expect.any(Number));
  });

  it('returns null for an id that is not registered', async () => {
    expect(await queryGersRegistry(UNKNOWN)).toBeNull();
  });

  it('reads single pages of the registry, not whole columns', async () => {
    expect(await queryGersRegistry(ids.building)).not.toBeNull();
    const registry = requests.filter(({ url }) => url.includes('/registry/'));
    const path = new URL(registry[0].url).pathname;
    const file = await readFile(new URL(`./fixtures/s3${path}`, import.meta.url));

    // The first range request is for the footer.
    const [, ...reads] = registry
      .filter(({ range }) => range)
      .map(({ range }) => range!.replace('bytes=', '').split('-').map(Number));
    const idColumns = parquetMetadata(new Uint8Array(file).buffer).row_groups.map(({ columns }) => {
      const id = columns.find(({ meta_data }) => meta_data?.path_in_schema[0] === 'id')!.meta_data!;
      const start = Number(id.dictionary_page_offset ?? id.data_page_offset);
      return [start, start + Number(id.total_compressed_size) - 1];
    });
    const inside = reads.filter(([a, b]) =>
      idColumns.some(([start, end]) => a >= start && b <= end)
    );
    const whole = reads.filter(([a, b]) =>
      idColumns.some(([start, end]) => a <= start && b >= end)
    );
    expect(inside.length).toBeGreaterThan(0);
    expect(whole).toEqual([]);
  });

  it('looks for the last id of each registry file in that file', async () => {
    const { manifest } = (await getStacCatalog()).registry!;
    for (const [file, lastId] of manifest) {
      requests.length = 0;
      // Most of the files were not recorded, so reading them fails.
      await queryGersRegistry(lastId).catch(() => null);
      expect(requests[0].url).toMatch(new RegExp(`/registry/${file}$`));
    }
  });

  it('returns null for a feature that is no longer in the release', async () => {
    expect(await queryGersRegistry(ids.removed)).toBeNull();
    expect(await getFeatureByGersId(ids.removed)).toBeNull();
    expect(requests.some(({ url }) => url.includes('/release/'))).toBe(false);
  });

  it.each(['not-a-uuid', '', '12345'])('rejects %j', async (id) => {
    await expect(queryGersRegistry(id)).rejects.toThrow('Invalid GERS ID format');
    expect(requests).toEqual([]);
  });
});

describe('getFeatureByGersId', () => {
  it.each(TYPES)('returns the same %s as an area query', async (type) => {
    const feature = await getFeatureByGersId(ids[type]);
    const inArea = await readByBboxAll(type, SF);
    expect(feature).not.toBeNull();
    expect(feature).toEqual(inArea.find(({ id }) => id === ids[type]));
  });

  it('ignores the case of the id', async () => {
    expect((await getFeatureByGersId(ids.place.toUpperCase()))?.id).toBe(ids.place);
  });

  it('skips the registry when its result is passed in', async () => {
    const registryResult = (await queryGersRegistry(ids.place))!;
    requests.length = 0;
    expect((await getFeatureByGersId(ids.place, { registryResult }))?.id).toBe(ids.place);
    expect(requests.every(({ url }) => url.includes('/release/'))).toBe(true);
  });

  it('returns null for an id that is not registered', async () => {
    expect(await getFeatureByGersId(UNKNOWN)).toBeNull();
  });

  it('accepts null for the options, like earlier versions', async () => {
    expect((await getFeatureByGersId(ids.place, null))?.id).toBe(ids.place);
  });

  it('rejects an invalid id', async () => {
    await expect(getFeatureByGersId('invalid')).rejects.toThrow('Invalid GERS ID format');
  });
});

it('closeDb is still there for older callers', async () => {
  await expect(closeDb()).resolves.toBeUndefined();
});
