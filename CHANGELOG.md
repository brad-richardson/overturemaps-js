# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.4]

### Fixed
- **Bounding-box queries returned no results** against the current Overture STAC
  catalog. The `collections.parquet` assets schema changed: file URLs now live at
  `assets.aws.href` (HTTPS) and `assets.aws.alternate.s3.href` (S3) instead of the
  old flat `aws-https` / `aws-s3` keys, so `getFilesFromStac` matched nothing.
- **Geometries were not valid GeoJSON.** `WKBLoader` was returning a binary
  geometry (flat `positions` typed arrays) rather than `{ type, coordinates }`;
  the loader is now invoked with the `geojson-geometry` shape option.
- **Crash on limited/early-terminated bbox queries.** When a consumer stopped
  reading early (e.g. `readByBbox(..., { limit })`), the parquet-wasm file was
  freed while range-request tasks were still in flight, panicking the WASM module
  ("unreachable"). The stream is now cancelled and awaited before the file is freed.

### Known issues
- Very large single-file types (e.g. `address`) can still exhaust or crash
  parquet-wasm streaming because it has no spatial predicate pushdown and streams
  all data. A follow-up will add row-group pruning via a statistics-aware reader.

## [Unreleased]

### Added
- Initial project scaffolding
- MIT License
- TypeScript configuration
- Project documentation (SPEC.md, TODO.md, README.md)
- Basic type definitions
- Package.json with project metadata

### Changed
- None yet

### Deprecated
- None yet

### Removed
- None yet

### Fixed
- None yet

### Security
- None yet

## [0.1.0] - TBD

Initial release (not yet published)
