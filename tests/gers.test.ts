import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  closeDb,
  getFeatureByGersId,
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
