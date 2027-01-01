# Contributing

[docs/spec.md](docs/spec.md) says what both packages do. To change behaviour, change the spec, [`conformance/cases.json`](conformance/cases.json) and both packages in the same pull request. Open an issue before you add a feature.

## TypeScript

Needs Node 22.18 or later.

```sh
cd packages/typescript
npm ci
npm test
```

`npm test` also builds the package and checks the types. To use the package from source in an app, run `npm pack` and install the `.tgz` file it makes.

## Python

Needs Python 3.12 and [uv](https://docs.astral.sh/uv/).

```sh
cd packages/python
uv sync
uv run mypy
uv run pytest
```

To use the package from source in an app, run `pip install "<path to the clone>/packages/python[s3]"`.

## Conformance cases

Each package ships a copy of `conformance/cases.json`, and a test fails if the copy is not equal to it. After you change the file, run this from the top of the repository:

```sh
cp conformance/cases.json packages/typescript/conformance/cases.json
cp conformance/cases.json packages/python/src/object_uploads/cases.json
```

## Testing against a real bucket

The tests use no bucket unless `OBJECT_UPLOADS_TEST_BUCKET` is set. With it, both suites also run the conformance cases against that bucket, using the SDK's usual credentials and region. The cases store small files and delete them. Use a bucket that holds nothing else.

For another S3 service, also set `OBJECT_UPLOADS_TEST_ENDPOINT` to its address.

CI runs the cases against [Silo](https://github.com/pgsty/silo), an S3 server in Docker. To do the same on your machine, from the top of the repository:

```sh
env $(bash scripts/test-server.sh) npm --prefix packages/typescript test
docker rm -f object-uploads-test
```

CI does not use Amazon S3. If you change the S3 store, run the cases against a bucket there and say so in the pull request.

## Changesets

Both packages have the same version and one [changelog](CHANGELOG.md). If your change matters to users of either package, add a changeset. From the top of the repository, with Node 22 or 24:

```sh
npm ci
npx changeset
```

Choose major, minor or patch and say what changes for users. If it changes only one package, say which. Commit the file it makes in `.changeset`. You can also write the file by hand, with any name that ends in `.md`:

```md
---
"object-uploads": minor
---

`downloadLink` takes a file name.
```

Changes to tests, CI or documents need no changeset. Do not change a version by hand.

## Releasing

1. When a changeset reaches `main`, the [release workflow](.github/workflows/release.yml) opens a pull request named "Version packages", or updates it. It has the new version in both packages and the lock files, and the changelog. `scripts/version.mjs` copies the version, and CI fails if a file has another one.
2. GitHub holds back CI on that pull request, because a workflow made it. Select **Approve workflows to run** on the pull request, again after each update.
3. Merge it to release. The workflow runs all tests on the merged commit, builds both packages, publishes those files to npm and PyPI, then makes the tag and the GitHub release. A merge that does not change the version publishes nothing.

If another changeset reaches `main` just before you merge that pull request, its version is not published. The workflow opens the pull request again with the next version, which has all the changes. Merge that one. The skipped version stays in the changelog.

Do not revert a "Version packages" pull request. The workflow fails if the version goes down, or if it was already released from another commit. To undo a release, revert the change itself and add a changeset.

If a release stops halfway, run the failed jobs of that run again. What is already published is left alone. If that cannot work, add a changeset and release the next version.

Publishing uses trusted publishing, so no registry password is stored. npm and PyPI trust the file name `release.yml` and the environments `npm` and `pypi`. Do not rename them. Prereleases are not set up.

## Private data

This repository is public. Leave real bucket names, account numbers, links, keys and customer files out of code, tests, issues and pull requests.
