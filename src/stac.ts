/**
 * STAC (SpatioTemporal Asset Catalog) client for Overture Maps
 *
 * Handles discovery of available releases and catalog metadata.
 * No hardcoded releases - always fetches from the live STAC catalog.
 */

import { S3_BASE_URL, STAC_BASE_URL } from './constants.js';
import { readSmallParquet } from './geoparquet.js';
import type { BoundingBox } from './types.js';

const STAC_CATALOG_URL = `${STAC_BASE_URL}/catalog.json`;
const FETCH_TIMEOUT_MS = 30000; // 30 second timeout

export interface StacCatalog {
  type: string;
  id: string;
  description: string;
  title?: string;
  latest: string;
  links: StacLink[];
  registry?: StacRegistry;
}

export interface StacRegistry {
  path: string;
  manifest: [string, string][]; // [filename, max_id] tuples sorted by max_id
}

export interface StacLink {
  rel: string;
  href: string;
  type?: string;
  title?: string;
}

// In-memory cache for the STAC catalog
let cachedCatalog: StacCatalog | null = null;

/** A data file of a release. */
export interface ReleaseFile {
  type: string;
  /** Path in the S3 bucket */
  path: string;
  /** The area that the file's features cover */
  bbox: BoundingBox;
}

/** The parts used here of an item in a release's STAC index. */
interface StacItem {
  type: string;
  collection: string;
  bbox: BoundingBox | null;
  assets: { aws?: { href?: string; alternate?: { s3?: { href?: string } } } } | null;
}

// In-memory cache for the data files of each release
const cachedFiles = new Map<string, ReleaseFile[]>();

/**
 * Fetches the STAC catalog from the Overture Maps server.
 * Uses in-memory caching to avoid repeated network requests.
 *
 * @param forceRefresh - If true, bypasses the cache and fetches fresh data
 * @returns The STAC catalog
 */
export async function getStacCatalog(forceRefresh = false): Promise<StacCatalog> {
  if (cachedCatalog && !forceRefresh) {
    return cachedCatalog;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(STAC_CATALOG_URL, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Failed to fetch STAC catalog: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();

    // Basic structure validation
    if (!data || typeof data !== 'object' || !data.latest || !Array.isArray(data.links)) {
      throw new Error('Invalid STAC catalog structure');
    }

    cachedCatalog = data as StacCatalog;
    return cachedCatalog;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`STAC catalog fetch timed out after ${FETCH_TIMEOUT_MS}ms`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Gets the latest release version from the STAC catalog.
 *
 * @returns The latest release version string (e.g., "2024-12-18.0")
 */
export async function getLatestRelease(): Promise<string> {
  const catalog = await getStacCatalog();
  return catalog.latest;
}

/**
 * Gets all available releases from the STAC catalog.
 *
 * @returns Tuple of [all releases, latest release]
 */
export async function getAvailableReleases(): Promise<[string[], string]> {
  const catalog = await getStacCatalog();

  // Extract release versions from child links. The catalog has published both
  // relative ("./2024-12-18.0/catalog.json") and absolute
  // ("https://stac.overturemaps.org/2024-12-18.0/catalog.json") hrefs.
  const releases = catalog.links
    .filter((link) => link.rel === 'child')
    .map((link) => {
      const match = link.href.match(/(?:^|\/)([^/]+)\/catalog\.json$/);
      return match ? match[1] : null;
    })
    .filter((version): version is string => version !== null)
    .sort()
    .reverse(); // Most recent first

  return [releases, catalog.latest];
}

/**
 * Gets the data files of a release from its STAC index, `collections.parquet`.
 * Uses in-memory caching to avoid repeated network requests.
 *
 * @param release - Release version (e.g., "2024-12-18.0")
 */
export async function getReleaseFiles(release: string): Promise<ReleaseFile[]> {
  const cached = cachedFiles.get(release);
  if (cached) {
    return cached;
  }

  const items = (await readSmallParquet(`${STAC_BASE_URL}/${release}/collections.parquet`, [
    'type',
    'collection',
    'bbox',
    'assets',
  ])) as unknown as StacItem[];

  const files: ReleaseFile[] = [];
  for (const { type, collection, bbox, assets } of items) {
    const href = assets?.aws?.href ?? assets?.aws?.alternate?.s3?.href;
    if (type === 'Feature' && bbox && href) {
      const path = href.replace(`${S3_BASE_URL}/`, '').replace('s3://overturemaps-us-west-2/', '');
      files.push({ type: collection, path, bbox });
    }
  }
  if (files.length === 0) {
    throw new Error(
      `The index of release "${release}" names no data files in a form this version can read`
    );
  }
  cachedFiles.set(release, files);
  return files;
}

/**
 * Clears the cached STAC catalog and file indexes.
 * Useful for testing or forcing a refresh.
 */
export function clearCache(): void {
  cachedCatalog = null;
  cachedFiles.clear();
}
