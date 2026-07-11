import { describe, it, expect, beforeEach } from 'vitest';
import { queryGersRegistry, getFeatureByGersId } from './gers';
import { readByBboxAll } from './bbox';
import { clearCache } from './stac';
import type { BoundingBox } from './types';

// Small San Francisco bbox used to source a real, GERS-registered feature id.
const SF_BBOX: BoundingBox = { xmin: -122.42, ymin: 37.77, xmax: -122.4, ymax: 37.79 };

/** Fetch a real GERS id from live data (places are GERS-registered). */
async function aRegisteredId(): Promise<string> {
  const [place] = await readByBboxAll('place', SF_BBOX, { limit: 1 });
  if (!place?.id) throw new Error('no place found to source a GERS id');
  return String(place.id);
}

describe('GERS Lookup', () => {
  beforeEach(() => {
    clearCache();
  });

  describe('queryGersRegistry', () => {
    it('should reject invalid GERS ID format', async () => {
      await expect(queryGersRegistry('not-a-uuid')).rejects.toThrow('Invalid GERS ID format');
      await expect(queryGersRegistry('')).rejects.toThrow('Invalid GERS ID format');
      await expect(queryGersRegistry('12345')).rejects.toThrow('Invalid GERS ID format');
    });

    it('should return null for a valid but unknown UUID', async () => {
      const unknownId = '00000000-0000-0000-0000-000000000000';
      expect(await queryGersRegistry(unknownId)).toBeNull();
    }, 30000);

    it('should find a registry entry for a real GERS ID', async () => {
      const id = await aRegisteredId();
      const result = await queryGersRegistry(id);

      expect(result).not.toBeNull();
      expect(result!.filepath).toContain('release/');
      // filepath must be bucket-relative (no bucket name prefix) so it composes
      // with the S3 base URL — regression guard for the double-bucket 404 bug.
      expect(result!.filepath.startsWith('overturemaps-us-west-2/')).toBe(false);
      if (result!.bbox) {
        expect(result!.bbox.xmin).toBeLessThanOrEqual(result!.bbox.xmax);
        expect(result!.bbox.ymin).toBeLessThanOrEqual(result!.bbox.ymax);
      }
    }, 30000);
  });

  describe('getFeatureByGersId', () => {
    it('should reject invalid GERS ID format', async () => {
      await expect(getFeatureByGersId('invalid')).rejects.toThrow('Invalid GERS ID format');
    });

    it('should return null for a valid but unknown GERS ID', async () => {
      const unknownId = '00000000-0000-0000-0000-000000000000';
      expect(await getFeatureByGersId(unknownId)).toBeNull();
    }, 30000);

    it('should fetch and round-trip a real feature by GERS ID', async () => {
      const id = await aRegisteredId();
      const feature = await getFeatureByGersId(id);

      expect(feature).not.toBeNull();
      expect(feature!.type).toBe('Feature');
      expect(feature!.id).toBe(id.toLowerCase());
      expect(feature!.properties).toBeDefined();
      // Geometry must be valid GeoJSON, not loaders.gl/WKB internals.
      expect(feature!.geometry).toBeDefined();
      expect(feature!.geometry.type).toBeTruthy();
      expect('coordinates' in feature!.geometry).toBe(true);
    }, 30000);
  });
});
