/**
 * Smoke test against the newest Overture release, over the network. It is not part of
 * `npm test`: run it with `npm run test:live`.
 */
import { expect, it } from 'vitest';
import {
  type BoundingBox,
  getAvailableReleases,
  getFeatureByGersId,
  getFilesFromStac,
  type OvertureType,
  readByBboxAll,
  typeThemeMap,
} from '../../src/index.js';

/** A few blocks around Union Square, San Francisco. */
const AREA: BoundingBox = { xmin: -122.411, ymin: 37.785, xmax: -122.403, ymax: 37.791 };
const WORLD: BoundingBox = { xmin: -180, ymin: -90, xmax: 180, ymax: 90 };

it('lists the releases, including the latest', async () => {
  const [releases, latest] = await getAvailableReleases();
  expect(latest).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  expect(releases).toContain(latest);
});

it.each(Object.entries(typeThemeMap) as [OvertureType, string][])(
  'the newest release has %s files',
  async (type, theme) => {
    const [, latest] = await getAvailableReleases();
    const files = await getFilesFromStac(type, WORLD, latest);
    expect(files.length).toBeGreaterThan(0);
    expect(files[0]).toContain(`release/${latest}/theme=${theme}/type=${type}/`);
  }
);

it.each(['place', 'building', 'segment', 'address'] as const)(
  'reads %s features in a small area',
  async (type) => {
    const features = await readByBboxAll(type, AREA, { limit: 5 });
    expect(features).toHaveLength(5);
    for (const { geometry } of features) {
      expect('coordinates' in geometry && Array.isArray(geometry.coordinates)).toBe(true);
    }
  }
);

it('finds a feature by its GERS id', async () => {
  const [place] = await readByBboxAll('place', AREA, { limit: 1 });
  expect(await getFeatureByGersId(String(place.id))).toEqual(place);
});
