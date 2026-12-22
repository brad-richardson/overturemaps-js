# @bradrichardson/overturemaps

Read [Overture Maps](https://overturemaps.org/) data from JavaScript or TypeScript, in Node
and in the browser. There is no server or database in between: it finds the right files
through Overture's STAC catalog and fetches only the parts it needs from the public
GeoParquet files.

> This is an **unofficial** library. It is not affiliated with, endorsed by, or supported
> by the Overture Maps Foundation. The official command-line tool is
> [overturemaps-py](https://github.com/OvertureMaps/overturemaps-py).

## Install

```bash
npm install @bradrichardson/overturemaps
```

It needs Node 22.12 or newer, or a current browser. It works with `import` and `require`.

## Read features in an area

```typescript
import { readByBboxAll } from '@bradrichardson/overturemaps';

const unionSquare = { xmin: -122.411, ymin: 37.785, xmax: -122.403, ymax: 37.791 };

const places = await readByBboxAll('place', unionSquare, { limit: 5 });
for (const place of places) {
  console.log(place.id, place.geometry, place.properties.names);
}
```

You get GeoJSON features. `properties` has the columns of the
[Overture schema](https://docs.overturemaps.org/schema/). Features whose bounding box
overlaps the area are included whole: they are not clipped to it.

For more than a few features, read them as they arrive with `readByBbox`:

```typescript
import { readByBbox } from '@bradrichardson/overturemaps';

const unionSquare = { xmin: -122.411, ymin: 37.785, xmax: -122.403, ymax: 37.791 };

let tall = 0;
for await (const building of readByBbox('building', unionSquare)) {
  if (Number(building.properties.height) > 100) tall++;
}
console.log(`${tall} buildings are taller than 100 m`);
```

The files are read in blocks, so even a tiny area downloads some megabytes: from 3 MB of
addresses to 20 MB of road segments for the area above. An area may not cross the
antimeridian; query each side.

### Types

| Theme          | Types                                                                     |
| -------------- | ------------------------------------------------------------------------- |
| addresses      | `address`                                                                 |
| base           | `bathymetry`, `infrastructure`, `land`, `land_cover`, `land_use`, `water` |
| buildings      | `building`, `building_part`                                               |
| divisions      | `division`, `division_area`, `division_boundary`                          |
| places         | `place`                                                                   |
| transportation | `connector`, `segment`                                                    |

`typeThemeMap` has the same list for use in code.

## Look up a feature by its GERS ID

```typescript
import { getFeatureByGersId, queryGersRegistry } from '@bradrichardson/overturemaps';

const id = '1647adc8-c940-4925-a0fc-db6abbe6bc78';

const feature = await getFeatureByGersId(id);
console.log(feature?.geometry);

// Only where it is and when it changed, without reading the feature
const entry = await queryGersRegistry(id);
console.log(entry?.filepath, entry?.bbox, entry?.firstSeen, entry?.lastChanged);
```

Both return `null` for an ID that is not in Overture's registry for the newest release.
The registry covers places, buildings, divisions and transportation. It does not cover
building parts, addresses and the base theme; read those by area.

## Choose a release

Area queries read the newest release unless you name another. Overture publishes one
about every month, and its catalog lists only the most recent ones. GERS lookups always
use the newest.

```typescript
import { getAvailableReleases, readByBboxAll } from '@bradrichardson/overturemaps';

const [releases, latest] = await getAvailableReleases();
console.log(releases, latest);

const unionSquare = { xmin: -122.411, ymin: 37.785, xmax: -122.403, ymax: 37.791 };
const segments = await readByBboxAll('segment', unionSquare, { release: latest, limit: 5 });
console.log(segments.length);
```

The catalog and the file index are kept in memory. In a process that runs for days, call
`clearCache()` now and then to notice a new release.

## Cancel, retry and handle errors

Every function that makes requests accepts a `signal`:

```typescript
import { OvertureHttpError, readByBboxAll } from '@bradrichardson/overturemaps';

const unionSquare = { xmin: -122.411, ymin: 37.785, xmax: -122.403, ymax: 37.791 };

try {
  const signal = AbortSignal.timeout(30_000);
  const water = await readByBboxAll('water', unionSquare, { signal });
  console.log(water.length);
} catch (error) {
  if (error instanceof Error && error.name === 'TimeoutError') {
    console.error('Took longer than 30 seconds');
  } else if (error instanceof Error && error.cause instanceof OvertureHttpError) {
    console.error(`${error.cause.url} answered ${error.cause.status}`);
  } else {
    throw error;
  }
}
```

Area queries and GERS lookups say what they were doing in the error's message, and have the
original error as its `cause`. `getStacCatalog`, `getLatestRelease` and
`getAvailableReleases` throw the `OvertureHttpError` itself.

Network failures and the statuses 429, 500, 502, 503 and 504 are tried again up to three
times, with a growing pause or the one the server asks for. If it asks for more than 30
seconds, the call fails at once. If reading one file still fails, the whole call fails: you
never get partial results without an error.

The catalog and the file index have to arrive within 30 seconds. Reading data has no time
limit, so pass a `signal` as above if you need one. A request that fails after more than a
minute is not tried again.

## Data licence

The code is under the [MIT licence](./LICENSE). The data is not: most themes are under the
ODbL and need attribution, such as "© OpenStreetMap contributors, Overture Maps
Foundation". See Overture's
[attribution page](https://docs.overturemaps.org/attribution/).
