import { readFile } from 'node:fs/promises';
import { parquetMetadata } from 'hyparquet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BoundingBox,
  clearCache,
  type Feature,
  getFilesFromStac,
  type OvertureType,
  readByBbox,
  readByBboxAll,
} from '../src/index.js';
import { type RecordedRequest, stubFetchWithFixtures } from './helpers/fixture-fetch.js';

const RELEASE = '2026-12-16.0';
/** The area the fixtures were recorded for: San Francisco. */
const SF: BoundingBox = { xmin: -122.52, ymin: 37.7, xmax: -122.35, ymax: 37.83 };
const SOUTH_POLE: BoundingBox = { xmin: 10, ymin: -89.9, xmax: 11, ymax: -89.8 };

const TYPES: [OvertureType, string][] = [
  ['place', 'theme=places/type=place'],
  ['building', 'theme=buildings/type=building'],
  ['segment', 'theme=transportation/type=segment'],
  ['division_area', 'theme=divisions/type=division_area'],
  ['address', 'theme=addresses/type=address'],
  ['water', 'theme=base/type=water'],
];

let requests: RecordedRequest[];

beforeEach(() => {
  clearCache();
  requests = stubFetchWithFixtures();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function dataRequests() {
  return requests.filter((request) => request.url.includes('/release/'));
}

describe('getFilesFromStac', () => {
  it.each(TYPES)('finds the %s file that covers an area', async (type, folder) => {
    const files = await getFilesFromStac(type, SF, RELEASE);
    expect(files).toHaveLength(1);
    expect(files[0]).toContain(`release/${RELEASE}/${folder}/`);
  });

  it('names the available releases when one does not exist', async () => {
    await expect(getFilesFromStac('place', SF, '2020-01-01.0')).rejects.toThrow(
      'Overture release "2020-01-01.0" was not found. Available: 2026-12-16.0, 2026-11-18.0'
    );
  });

  it('names the available types when one does not exist', async () => {
    await expect(getFilesFromStac('places' as OvertureType, SF, RELEASE)).rejects.toThrow(
      'has no type "places". It has: address, building, division_area, place, segment, water'
    );
  });
});

describe('readByBbox', () => {
  it.each(TYPES)('reads %s features as GeoJSON', async (type) => {
    const features = await readByBboxAll(type, SF);
    expect(features.length).toBeGreaterThan(0);
    for (const feature of features) {
      expect(feature.type).toBe('Feature');
      expect(feature.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(feature.properties.id).toBe(feature.id);
      expect(feature.properties).not.toHaveProperty('geometry');
      expect(feature.properties).not.toHaveProperty('bbox');
      const [xmin, ymin, xmax, ymax] = feature.bbox!;
      expect(xmin < SF.xmax && xmax > SF.xmin && ymin < SF.ymax && ymax > SF.ymin).toBe(true);
    }
    expect(summary(features)).toMatchSnapshot();
  });

  it('reads only the row groups that overlap the area', async () => {
    const [path] = await getFilesFromStac('place', SF, RELEASE);
    const file = await readFile(new URL(`./fixtures/s3/${path}`, import.meta.url));
    const metadata = parquetMetadata(new Uint8Array(file).buffer);
    // The last row group of each recorded file is from somewhere else.
    const elsewhere = metadata.row_groups.at(-1)!.columns[0].meta_data!;
    const elsewhereStart = Number(elsewhere.dictionary_page_offset ?? elsewhere.data_page_offset);

    requests.length = 0;
    await readByBboxAll('place', SF);
    // The first range request is for the footer.
    const [, ...groups] = dataRequests().filter(({ range }) => range);
    expect(groups.length).toBeGreaterThan(0);
    for (const { range } of groups) {
      expect(Number(range!.split('-')[1])).toBeLessThan(elsewhereStart);
    }
  });

  it('leaves out features of the same row group that are outside the area', async () => {
    const west = { ...SF, xmax: -122.407 };
    const all = await readByBboxAll('building', SF);
    const inWest = all.filter(({ bbox }) => bbox![0] < west.xmax);
    expect(inWest.length).toBeGreaterThan(0);
    expect(inWest.length).toBeLessThan(all.length);
    expect(await readByBboxAll('building', west)).toEqual(inWest);
  });

  it('stops at the limit', async () => {
    expect(await readByBboxAll('building', SF, { limit: 2 })).toHaveLength(2);
  });

  it.each([0, -1])('reads nothing with a limit of %d', async (limit) => {
    expect(await readByBboxAll('building', SF, { limit })).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('reads the release that was asked for', async () => {
    const features = await readByBboxAll('place', SF, { release: RELEASE });
    expect(features.length).toBeGreaterThan(0);
    // The catalog is only needed to find the latest release.
    expect(requests.some(({ url }) => url.endsWith('/catalog.json'))).toBe(false);
    await expect(readByBboxAll('place', SF, { release: '2020-01-01.0' })).rejects.toThrow(
      'was not found'
    );
  });

  it('downloads the file index once', async () => {
    await readByBboxAll('place', SF);
    await readByBboxAll('building', SF);
    expect(requests.filter(({ url }) => url.endsWith('collections.parquet'))).toHaveLength(1);
  });

  it('can be stopped early', async () => {
    const seen: Feature[] = [];
    for await (const feature of readByBbox('building', SF)) {
      seen.push(feature);
      if (seen.length === 3) break;
    }
    expect(seen).toHaveLength(3);
  });

  it('returns nothing, and reads no data file, where there is no data', async () => {
    expect(await readByBboxAll('segment', SOUTH_POLE)).toEqual([]);
    expect(dataRequests()).toEqual([]);
  });

  it.each([
    [{ xmin: 10, ymin: 10, xmax: 5, ymax: 20 }, 'Invalid bounding box'],
    [{ xmin: 5, ymin: 20, xmax: 10, ymax: 20 }, 'Invalid bounding box'],
    [{ xmin: NaN, ymin: 10, xmax: 5, ymax: 20 }, 'Invalid bounding box'],
    [{ xmin: -190, ymin: 10, xmax: 5, ymax: 20 }, 'out of valid geographic range'],
  ])('rejects the bounding box %j', async (bbox, message) => {
    await expect(readByBboxAll('place', bbox)).rejects.toThrow(message);
    expect(requests).toEqual([]);
  });
});

/** Enough of the features to notice a change in what is read. */
function summary(features: Feature[]) {
  return {
    properties: Object.keys(features[0].properties),
    features: features.map(
      ({ id, geometry, properties }) =>
        `${id} ${describeGeometry(geometry)} ${JSON.stringify(properties.names ?? null)}`
    ),
  };
}

function describeGeometry(geometry: Feature['geometry']): string {
  if (!('coordinates' in geometry)) return geometry.type;
  const numbers = (geometry.coordinates as unknown[]).flat(Infinity) as number[];
  return `${geometry.type} (${numbers.length / 2} positions from ${numbers[0]},${numbers[1]})`;
}
