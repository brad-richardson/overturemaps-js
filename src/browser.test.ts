/**
 * @vitest-environment jsdom
 *
 * Browser integration tests to verify the library works in browser environments.
 * These tests run in a JSDOM environment to simulate browser behavior.
 */

import { describe, it, expect } from 'vitest';

describe('Browser Integration', () => {
  describe('Module exports', () => {
    it('should export core functions', async () => {
      const mod = await import('./index');

      // Verify core exports exist
      expect(typeof mod.getLatestRelease).toBe('function');
      expect(typeof mod.getAvailableReleases).toBe('function');
      expect(typeof mod.readByBbox).toBe('function');
      expect(typeof mod.readByBboxAll).toBe('function');
      expect(typeof mod.queryGersRegistry).toBe('function');
      expect(typeof mod.getFeatureByGersId).toBe('function');
    });
  });
});
