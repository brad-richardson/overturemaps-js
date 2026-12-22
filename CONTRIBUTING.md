# Contributing

You need Node 22.18 or newer, because of the development tools.

```bash
npm install
npm test
```

| Command                 | What it does                                                                  |
| ----------------------- | ----------------------------------------------------------------------------- |
| `npm test`              | Runs the tests offline, against [recorded data](./tests/fixtures/README.md)   |
| `npm run test:watch`    | The same, again after each change                                             |
| `npm run test:live`     | Reads the newest release over the network. Also runs weekly in GitHub Actions |
| `npm run lint`          | Runs eslint                                                                   |
| `npm run typecheck`     | Runs TypeScript                                                               |
| `npm run format`        | Formats the code and docs with prettier                                       |
| `npm run build`         | Builds `dist/`                                                                |
| `npm run check:package` | Checks that the built package can be imported everywhere                      |

CI runs all of them except the live test, on Node 22, 24 and 26.

The TypeScript examples in the README are run as tests, so keep them complete.

## Pull requests

Add a test for what you change, and a line to [CHANGELOG.md](./CHANGELOG.md) if users
will notice it. The version in `package.json` changes only for a release.

## Releases

Set the version in `package.json`, name it in the changelog, and merge. Pushing a tag such
as `v0.5.0` then publishes to npm.
