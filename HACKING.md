## First steps

Clone the repository and install dependencies.

```shell
$ git clone git@github.com:tarantool/setup-tarantool.git
$ cd setup-tarantool
$ npm install
```

## Contribute

Edit the source and regenerate the `index.js` file.

```shell
$ vim src/main.ts
$ npm run pre-checkin
```

## Test

The functions that don't need a runner environment (version
parsing and comparison, the repository URLs and so on) live in
`src/version.ts` and are covered by unit tests in
`src/version.test.ts`. Run them locally:

```shell
$ npm test
```

The rest is tested by running the action itself in CI, see
`.github/workflows/test.yml` and `.github/workflows/test-docker.yml`.

### Run CI jobs locally

The CI jobs can be run locally in docker with
[act](https://github.com/nektos/act). Map the runner labels of a job
to act's images with `-P` and pick matrix entries with `--matrix`:

```shell
$ act push -j unit-test -P ubuntu-latest=catthehacker/ubuntu:act-24.04
$ act push -j test-tt --matrix tarantool:3 --matrix tt:2 \
      -P ubuntu-24.04=catthehacker/ubuntu:act-24.04
```

It differs from CI:

- `github.run_id` is always 1, so `TARANTOOL_CACHE_KEY_SUFFIX` is
  the same in every run, while act's cache server keeps the caches
  between runs. A job that expects tarantool to be installed not from
  the cache fails if it's run again. Pass a new empty directory with
  `--cache-server-path` to each run to avoid it.
- An x86_64 image runs the `-arm` jobs on amd64 too, so arm64 isn't
  tested.
- The action is run by the node of the image, not by node 20.
- An act image takes 2-3 GB of disk space.

## Update dependencies

```shell
$ npx npm-check-updates -u
$ npm install
$ npm update
$ npm run pre-checkin
```
