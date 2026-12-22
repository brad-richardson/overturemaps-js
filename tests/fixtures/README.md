# Test fixtures

A few real rows from the Overture Maps release 2026-12-16.0, recorded with
`uv run scripts/make-fixtures.py`. `stac/` and `s3/` use the same paths as
`stac.overturemaps.org` and the `overturemaps-us-west-2` bucket. The Parquet files keep
their original schema, GeoParquet metadata and values, but hold only a few rows. Places
with contact details were left out.

These files are data, not part of the MIT-licensed code, and they are not in the npm
package. Their source is the [Overture Maps Foundation](https://overturemaps.org), and
they keep Overture's licences
([attribution and licensing](https://docs.overturemaps.org/attribution/)):

| Files                                      | Licence                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| buildings, transportation, divisions, base | [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/), © OpenStreetMap contributors, Overture Maps Foundation |
| places                                     | CDLA Permissive 2.0; Foursquare rows Apache 2.0, AllThePlaces rows CC0 (see each row's `sources`)                  |
| addresses                                  | City and County of San Francisco: PDDL 1.0; Humboldt County: public domain                                         |
