/**
 * GERS (Global Entity Reference System) lookup functionality
 *
 * Provides lookup of Overture features by their GERS ID via the geocoder API.
 */

import type { BoundingBox, GersRegistryResult } from './types.js';

const GEOCODER_BASE = 'https://geocoder.bradr.dev';

// UUID v4 format validation regex
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate that a string is a valid GERS ID (UUID format).
 */
function isValidGersId(id: string): boolean {
  return typeof id === 'string' && UUID_REGEX.test(id);
}

/**
 * Query the GERS registry to get metadata for a given GERS ID.
 *
 * @param gersId - The GERS ID to look up (UUID format)
 * @returns Registry result with bbox, or null if not found
 */
export async function queryGersRegistry(gersId: string): Promise<GersRegistryResult | null> {
  if (!isValidGersId(gersId)) {
    throw new Error(`Invalid GERS ID format: ${gersId}. Expected UUID format.`);
  }

  const gersIdLower = gersId.toLowerCase();
  const url = `${GEOCODER_BASE}/id/${encodeURIComponent(gersIdLower)}`;

  const response = await fetch(url);
  if (!response.ok) {
    if (response.status === 404) {
      return null;
    }
    throw new Error(
      `Failed to query GERS registry: ${response.status} ${response.statusText}`
    );
  }

  const data = (await response.json()) as {
    id: string;
    bbox?: { xmin: number; ymin: number; xmax: number; ymax: number };
  };

  if (!data.bbox) {
    return null;
  }

  let bbox: BoundingBox | null = null;
  if (
    data.bbox.xmin != null &&
    data.bbox.ymin != null &&
    data.bbox.xmax != null &&
    data.bbox.ymax != null
  ) {
    bbox = {
      xmin: data.bbox.xmin,
      ymin: data.bbox.ymin,
      xmax: data.bbox.xmax,
      ymax: data.bbox.ymax,
    };
  }

  return {
    filepath: '',
    bbox,
  };
}

/**
 * @deprecated Use queryGersRegistry instead. Feature fetching by ID is no longer supported.
 */
export async function getFeatureByGersId(
  gersId: string
): Promise<GersRegistryResult | null> {
  return queryGersRegistry(gersId);
}

/**
 * Close resources. No-op since we no longer use DuckDB.
 */
export async function closeDb(): Promise<void> {
  // No-op — kept for API compatibility
}
