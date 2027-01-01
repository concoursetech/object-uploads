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

CI does not use a bucket. If you change a store, run the cases against a real one and say so in the pull request.

## Private data

This repository is public. Leave real bucket names, account numbers, links, keys and customer files out of code, tests, issues and pull requests.
