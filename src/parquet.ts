/**
 * GeoParquet reading with bbox predicate pushdown via geoparquet-wasm
 *
 * Uses @geoarrow/geoparquet-wasm for efficient spatial filtering at the parquet
 * level — row group pruning skips entire row groups whose spatial extent
 * doesn't intersect the query bbox, and row-level filtering removes individual
 * rows within matching row groups.
 *
 * Arrow table → GeoJSON conversion uses apache-arrow to parse the IPC stream
 * and extract features with geometry conversion from GeoArrow native encoding.
 */

import { tableFromIPC, Vector } from 'apache-arrow';
import type { BoundingBox, Feature, Geometry } from './types.js';
import { S3_BASE_URL } from './constants.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GeoParquetModule = any;

/**
 * Cached module promise (prevents race conditions on concurrent calls)
 */
let modulePromise: Promise<GeoParquetModule> | null = null;

/**
 * Load the geoparquet-wasm module for the current environment.
 *
 * - Node.js: uses the `node` target (synchronous WASM init from filesystem)
 * - Browser: uses the `esm` target (async WASM init via fetch)
 */
async function loadModule(): Promise<GeoParquetModule> {
  if (typeof process !== 'undefined' && process.versions?.node) {
    return await import('@geoarrow/geoparquet-wasm/node/index.js');
  } else {
    const mod = await import('@geoarrow/geoparquet-wasm/esm/index.js');
    await mod.default();
    return mod;
  }
}

/**
 * Get the initialized geoparquet-wasm module.
 */
async function getModule(): Promise<GeoParquetModule> {
  if (!modulePromise) {
    modulePromise = loadModule();
  }
  return modulePromise;
}

/**
 * Convert a GeoArrow coordinate vector (FixedSizeList of Float64) to a JS array.
 */
function coordsToArray(vec: Vector): number[] {
  const result: number[] = [];
  for (let i = 0; i < vec.length; i++) {
    result.push(vec.get(i) as number);
  }
  return result;
}

/**
 * Convert a GeoArrow geometry vector value at a given row to a GeoJSON geometry.
 *
 * GeoArrow interleaved encoding:
 * - Point: FixedSizeList[dim] of Float64
 * - LineString: List<FixedSizeList[dim]>
 * - Polygon: List<List<FixedSizeList[dim]>>
 * - MultiPoint: List<FixedSizeList[dim]>
 * - MultiLineString: List<List<FixedSizeList[dim]>>
 * - MultiPolygon: List<List<List<FixedSizeList[dim]>>>
 */
function geoarrowToGeometry(value: unknown, geomType: string): Geometry | null {
  if (value == null) return null;
  const vec = value as Vector;

  switch (geomType) {
    case 'geoarrow.point': {
      const coords = coordsToArray(vec);
      return { type: 'Point', coordinates: coords as [number, number] };
    }
    case 'geoarrow.linestring': {
      const coordinates: number[][] = [];
      for (let i = 0; i < vec.length; i++) {
        coordinates.push(coordsToArray(vec.get(i) as Vector));
      }
      return { type: 'LineString', coordinates: coordinates as Array<[number, number]> };
    }
    case 'geoarrow.polygon': {
      const rings: number[][][] = [];
      for (let i = 0; i < vec.length; i++) {
        const ring = vec.get(i) as Vector;
        const coords: number[][] = [];
        for (let j = 0; j < ring.length; j++) {
          coords.push(coordsToArray(ring.get(j) as Vector));
        }
        rings.push(coords);
      }
      return { type: 'Polygon', coordinates: rings as Array<Array<[number, number]>> };
    }
    case 'geoarrow.multipoint': {
      const coordinates: number[][] = [];
      for (let i = 0; i < vec.length; i++) {
        coordinates.push(coordsToArray(vec.get(i) as Vector));
      }
      return { type: 'MultiPoint', coordinates: coordinates as Array<[number, number]> };
    }
    case 'geoarrow.multilinestring': {
      const lines: number[][][] = [];
      for (let i = 0; i < vec.length; i++) {
        const line = vec.get(i) as Vector;
        const coords: number[][] = [];
        for (let j = 0; j < line.length; j++) {
          coords.push(coordsToArray(line.get(j) as Vector));
        }
        lines.push(coords);
      }
      return {
        type: 'MultiLineString',
        coordinates: lines as Array<Array<[number, number]>>,
      };
    }
    case 'geoarrow.multipolygon': {
      const polygons: number[][][][] = [];
      for (let i = 0; i < vec.length; i++) {
        const polygon = vec.get(i) as Vector;
        const rings: number[][][] = [];
        for (let j = 0; j < polygon.length; j++) {
          const ring = polygon.get(j) as Vector;
          const coords: number[][] = [];
          for (let k = 0; k < ring.length; k++) {
            coords.push(coordsToArray(ring.get(k) as Vector));
          }
          rings.push(coords);
        }
        polygons.push(rings);
      }
      return {
        type: 'MultiPolygon',
        coordinates: polygons as Array<Array<Array<[number, number]>>>,
      };
    }
    default:
      return null;
  }
}

/**
 * Recursively convert an Arrow struct value to a plain JS object.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function structToObject(value: any): Record<string, unknown> {
  if (value == null) return {};
  // Arrow StructRow proxy — convert to plain object
  const obj: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (v != null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      // Nested struct — recurse
      if (typeof v.toJSON === 'function') {
        obj[key] = v.toJSON();
      } else {
        obj[key] = structToObject(v);
      }
    } else {
      obj[key] = v;
    }
  }
  return obj;
}

/**
 * Read features from a GeoParquet file with bbox predicate pushdown.
 *
 * Uses geoparquet-wasm's ParquetFile which:
 * 1. Reads parquet footer metadata via HTTP range request
 * 2. Prunes row groups whose bbox stats don't intersect the query
 * 3. Applies row-level bbox filtering during decode
 * 4. Returns only matching features
 *
 * @param filePath - Path to the parquet file (relative to S3 bucket)
 * @param bbox - Bounding box to filter features
 * @param limit - Optional limit on number of features to return
 * @returns Array of GeoJSON features within the bounding box
 */
export async function readFeaturesFromFile(
  filePath: string,
  bbox: BoundingBox,
  limit?: number
): Promise<Feature[]> {
  const mod = await getModule();

  const url = `${S3_BASE_URL}/${filePath}`;
  const file = await new mod.ParquetFile(url);

  const readOptions: Record<string, unknown> = {
    bbox: [bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax],
  };
  if (limit !== undefined) {
    readOptions.limit = limit;
  }

  const wasmTable = await file.read(readOptions);

  if (wasmTable.numBatches === 0) {
    return [];
  }

  // Convert WASM table → Arrow IPC → apache-arrow Table
  const ipcBytes = wasmTable.intoIPCStream();
  const arrowTable = tableFromIPC(ipcBytes);

  // Find the geometry column by looking for geoarrow extension type metadata
  let geomColName: string | null = null;
  let geomType: string | null = null;
  for (const field of arrowTable.schema.fields) {
    const extType = field.metadata.get('ARROW:extension:name');
    if (extType && extType.startsWith('geoarrow.')) {
      geomColName = field.name;
      geomType = extType;
      break;
    }
  }

  const geomCol = geomColName ? arrowTable.getChild(geomColName) : null;
  const nonGeomFields = arrowTable.schema.fields.filter((f) => f.name !== geomColName);

  const features: Feature[] = [];
  for (let row = 0; row < arrowTable.numRows; row++) {
    // Build properties from non-geometry columns
    const props: Record<string, unknown> = {};
    for (const field of nonGeomFields) {
      const col = arrowTable.getChild(field.name);
      if (!col) continue;
      const val = col.get(row);
      if (val != null && typeof val === 'object' && !(val instanceof Date) && !Array.isArray(val)) {
        props[field.name] = structToObject(val);
      } else {
        props[field.name] = val;
      }
    }

    // Convert geometry
    const geomValue = geomCol ? geomCol.get(row) : null;
    const geometry = geomType ? geoarrowToGeometry(geomValue, geomType) : null;

    const feature: Feature = {
      type: 'Feature',
      geometry: geometry as Feature['geometry'],
      properties: props,
    };

    // Lift id from properties to Feature.id
    if (props.id != null) {
      feature.id = props.id as string;
      delete props.id;
    }

    // Lift bbox from properties to Feature.bbox
    const rowBbox = props.bbox as
      | { xmin?: number; ymin?: number; xmax?: number; ymax?: number }
      | undefined;
    if (
      rowBbox &&
      rowBbox.xmin != null &&
      rowBbox.ymin != null &&
      rowBbox.xmax != null &&
      rowBbox.ymax != null
    ) {
      feature.bbox = [rowBbox.xmin, rowBbox.ymin, rowBbox.xmax, rowBbox.ymax];
    }
    delete props.bbox;

    features.push(feature);
  }

  return features;
}
