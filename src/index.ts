/**
 * @bradrichardson/overturemaps - Unofficial Overture Maps JavaScript/TypeScript Client
 *
 * Provides access to Overture Maps Foundation data via STAC catalog and GERS lookups.
 * Uses geoarrow-wasm for efficient GeoParquet reads with bbox predicate pushdown.
 *
 * @packageDocumentation
 */

// STAC catalog functions
export { getStacCatalog, getLatestRelease, getAvailableReleases, clearCache } from './stac.js';
export type { StacCatalog, StacLink, StacRegistry } from './stac.js';

// GERS lookup functions
export { queryGersRegistry, getFeatureByGersId, closeDb } from './gers.js';

// Bounding box query functions
export { readByBbox, readByBboxAll, getFilesFromStac } from './bbox.js';
export type { ReadByBboxOptions } from './bbox.js';

// Type definitions
export type {
  BoundingBox,
  OvertureType,
  Feature,
  Geometry,
  Point,
  MultiPoint,
  LineString,
  MultiLineString,
  Polygon,
  MultiPolygon,
  GeometryCollection,
  GersRegistryResult,
} from './types.js';

export { typeThemeMap } from './types.js';
