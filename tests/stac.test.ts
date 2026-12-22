import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  getAvailableReleases,
  getLatestRelease,
  getStacCatalog,
} from '../src/index.js';
import { type RecordedRequest, stubFetchWithFixtures } from './helpers/fixture-fetch.js';

let requests: RecordedRequest[];

beforeEach(() => {
  clearCache();
  requests = stubFetchWithFixtures();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('STAC catalog', () => {
  it('returns the latest release', async () => {
    expect(await getLatestRelease()).toBe('2026-12-16.0');
  });

  it('lists the releases, newest first', async () => {
    expect(await getAvailableReleases()).toEqual([
      ['2026-12-16.0', '2026-11-18.0'],
      '2026-12-16.0',
    ]);
  });

  it('still reads relative release links', async () => {
    const catalog = {
      latest: '2026-12-16.0',
      links: [
        { rel: 'root', href: './catalog.json' },
        { rel: 'child', href: './2026-11-18.0/catalog.json' },
        { rel: 'child', href: './2026-12-16.0/catalog.json' },
      ],
    };
    vi.stubGlobal('fetch', async () => Response.json(catalog));
    expect(await getAvailableReleases()).toEqual([
      ['2026-12-16.0', '2026-11-18.0'],
      '2026-12-16.0',
    ]);
  });

  it('caches the catalog until it is refreshed or cleared', async () => {
    await getLatestRelease();
    await getAvailableReleases();
    expect(requests).toHaveLength(1);
    await getStacCatalog(true);
    expect(requests).toHaveLength(2);
    clearCache();
    await getStacCatalog();
    expect(requests).toHaveLength(3);
  });

  it('rejects a response that is not a catalog', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ hello: 'world' }));
    await expect(getStacCatalog()).rejects.toThrow('Invalid STAC catalog structure');
  });
});
