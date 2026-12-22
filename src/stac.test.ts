import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import { getLatestRelease, getAvailableReleases, clearCache } from './stac';

describe('STAC', () => {
  beforeEach(() => {
    clearCache();
  });

  it('should fetch the latest release', async () => {
    const release = await getLatestRelease();
    expect(release).toBeDefined();
    expect(typeof release).toBe('string');
    // Release format is like "2024-12-18.0"
    expect(release).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });

  it('should fetch available releases', async () => {
    const [releases, latest] = await getAvailableReleases();
    expect(Array.isArray(releases)).toBe(true);
    expect(releases.length).toBeGreaterThan(0);
    expect(latest).toBeDefined();
    expect(releases).toContain(latest);
  });
});

describe('getAvailableReleases link formats', () => {
  beforeEach(() => {
    clearCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearCache();
  });

  function stubCatalog(hrefs: string[]) {
    const catalog = {
      type: 'Catalog',
      id: 'Overture Releases',
      description: 'All Overture Releases',
      latest: '2026-12-16.0',
      links: [
        { rel: 'root', href: 'https://stac.overturemaps.org/catalog.json' },
        ...hrefs.map((href) => ({ rel: 'child', href })),
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(catalog)))
    );
  }

  it('reads absolute child links', async () => {
    stubCatalog([
      'https://stac.overturemaps.org/2026-11-18.0/catalog.json',
      'https://stac.overturemaps.org/2026-12-16.0/catalog.json',
    ]);
    expect(await getAvailableReleases()).toEqual([
      ['2026-12-16.0', '2026-11-18.0'],
      '2026-12-16.0',
    ]);
  });

  it('reads relative child links', async () => {
    stubCatalog(['./2026-11-18.0/catalog.json', './2026-12-16.0/catalog.json']);
    expect(await getAvailableReleases()).toEqual([
      ['2026-12-16.0', '2026-11-18.0'],
      '2026-12-16.0',
    ]);
  });
});
