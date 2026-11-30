import {describe, it} from 'node:test'
import * as assert from 'node:assert/strict'

import {
  DpkgConfig,
  dpkg_is_file_included,
  glob_to_regex,
  semver_max,
  tarantool_base_url,
  tarantool_versions,
  tt_version_compare,
  tt_version_prefix,
  tt_versions_from_refs
} from './version.js'

describe('semver_max', () => {
  it('takes the only version against the empty one', () => {
    assert.equal(semver_max('', '3.0.1-1'), '3.0.1-1')
  })

  it('compares components as numbers', () => {
    assert.equal(semver_max('3.0.1-1', '3.0.10-1'), '3.0.10-1')
    assert.equal(semver_max('3.0.10-1', '3.0.1-1'), '3.0.10-1')
  })

  it('compares the package revision', () => {
    assert.equal(semver_max('3.0.1-1', '3.0.1-2'), '3.0.1-2')
  })

  it('compares series-2 versions with a commit hash', () => {
    assert.equal(
      semver_max('2.11.2.g1bac2d257b-1', '2.11.10.g2ee32c6f3c-1'),
      '2.11.10.g2ee32c6f3c-1'
    )
  })

  it('compares nightly versions by the number of commits', () => {
    assert.equal(
      semver_max('1.10.13.0.g1d2c5aad5-1', '1.10.13.12.g0e7a3a1ff-1'),
      '1.10.13.12.g0e7a3a1ff-1'
    )
  })
})

describe('tarantool_base_url', () => {
  const base = 'https://download.tarantool.org/tarantool/'

  it('gives a repository per minor version before 2.10', () => {
    assert.equal(tarantool_base_url('1.10', false), base + 'release/1.10')
    assert.equal(tarantool_base_url('1.10.15', false), base + 'release/1.10')
    assert.equal(tarantool_base_url('2.8', false), base + 'release/2.8')
  })

  it('gives a nightly repository before 2.10', () => {
    assert.equal(tarantool_base_url('1.10', true), base + '1.10')
  })

  it('gives a repository per major version since 2.10', () => {
    assert.equal(tarantool_base_url('2.10', false), base + 'release/series-2')
    assert.equal(tarantool_base_url('2.11.7', false), base + 'release/series-2')
    assert.equal(tarantool_base_url('2', false), base + 'release/series-2')
    assert.equal(tarantool_base_url('3', false), base + 'release/series-3')
    assert.equal(tarantool_base_url('3.0.0', false), base + 'release/series-3')
  })

  it('fails for nightly builds since 2.10', () => {
    assert.throws(
      () => tarantool_base_url('2.11', true),
      /series-2 does not offer nightly builds/
    )
    assert.throws(
      () => tarantool_base_url('3', true),
      /series-3 does not offer nightly builds/
    )
  })
})

describe('tarantool_versions', () => {
  const packages = [
    'Package: tarantool\nVersion: 1.10.1-1\nArchitecture: amd64',
    'Package: tarantool-dev\nVersion: 1.10.1-1\nArchitecture: amd64',
    'Package: tarantool\nVersion: 1.10.10-1\nArchitecture: amd64',
    'Package: tarantool\nVersion: 2.11.2.g1bac2d257b-1\nArchitecture: amd64',
    'Package: tarantool\nVersion: 3.0.1-1\nArchitecture: amd64',
    'Package: tarantool-common\nVersion: 3.0.2-1\nArchitecture: all'
  ].join('\n\n')

  it('gives all tarantool package versions for the empty prefix', () => {
    assert.deepEqual(tarantool_versions(packages, ''), [
      '1.10.1-1',
      '1.10.10-1',
      '2.11.2.g1bac2d257b-1',
      '3.0.1-1'
    ])
  })

  it("doesn't give 1.10.10 for 1.10.1", () => {
    assert.deepEqual(tarantool_versions(packages, '1.10.1'), ['1.10.1-1'])
  })

  it('takes a version with a full stop or a hyphen after the prefix', () => {
    assert.deepEqual(tarantool_versions(packages, '2.11.2'), [
      '2.11.2.g1bac2d257b-1'
    ])
    assert.deepEqual(tarantool_versions(packages, '3.0.1'), ['3.0.1-1'])
  })

  it('gives nothing for an unknown version', () => {
    assert.deepEqual(tarantool_versions(packages, '1.10.999'), [])
    assert.deepEqual(tarantool_versions('', ''), [])
  })
})

describe('glob_to_regex', () => {
  it('matches * against any characters', () => {
    const re = glob_to_regex('/usr/share/doc/*')
    assert.ok(re.test('/usr/share/doc/tarantool/copyright'))
    assert.ok(!re.test('/usr/bin/tarantool'))
  })

  it('matches ? against one character', () => {
    const re = glob_to_regex('/usr/share/man/man?/*')
    assert.ok(re.test('/usr/share/man/man1/tarantool.1.gz'))
    assert.ok(!re.test('/usr/share/man/man/tarantool.1.gz'))
  })

  it('matches a full stop literally', () => {
    const re = glob_to_regex('/usr/share/man/man3/LIST_*.3')
    assert.ok(re.test('/usr/share/man/man3/LIST_HEAD.3'))
    assert.ok(!re.test('/usr/share/man/man3/LIST_HEADx3'))
  })
})

describe('dpkg_is_file_included', () => {
  const config: DpkgConfig = {
    includes: [
      {include: false, path: glob_to_regex('/usr/share/doc/*')},
      {include: true, path: glob_to_regex('/usr/share/doc/*/copyright')}
    ]
  }

  it('includes a file that matches no rule', () => {
    assert.ok(dpkg_is_file_included(config, '/usr/bin/tarantool'))
    assert.ok(dpkg_is_file_included({includes: []}, '/usr/bin/tarantool'))
  })

  it('excludes a file that matches an exclude rule', () => {
    assert.ok(
      !dpkg_is_file_included(config, '/usr/share/doc/tarantool/README.md')
    )
  })

  it('takes the last matching rule', () => {
    assert.ok(
      dpkg_is_file_included(config, '/usr/share/doc/tarantool/copyright')
    )
  })
})

describe('tt_version_prefix', () => {
  it("doesn't request tt if tt-version is empty", () => {
    assert.equal(tt_version_prefix('', '2.11'), undefined)
    assert.equal(tt_version_prefix('', '3'), undefined)
  })

  it("gives tt 2 for 'any' and tarantool < 3", () => {
    assert.equal(tt_version_prefix('any', '1.10'), '2')
    assert.equal(tt_version_prefix('any', '2.11'), '2')
    assert.equal(tt_version_prefix('any', '2'), '2')
  })

  it("gives any stable tt for 'any' and tarantool 3", () => {
    assert.equal(tt_version_prefix('any', '3'), '')
    assert.equal(tt_version_prefix('any', '3.0.0'), '')
  })

  it('gives the requested version as is', () => {
    assert.equal(tt_version_prefix('2', '2.11'), '2')
    assert.equal(tt_version_prefix('2.14.0', '2.11'), '2.14.0')
    assert.equal(tt_version_prefix('2', '3'), '2')
    assert.equal(tt_version_prefix('3.0.0-alpha.1', '3'), '3.0.0-alpha.1')
  })

  it('fails for tt 3 and tarantool < 3', () => {
    assert.throws(
      () => tt_version_prefix('3', '2.11'),
      /tt 3 doesn't support tarantool 2\.11, request tt 2 or 'any'/
    )
    assert.throws(
      () => tt_version_prefix('3.0.0-alpha.1', '1.10'),
      /tt 3\.0\.0-alpha\.1 doesn't support tarantool 1\.10/
    )
  })
})

/*
 * Makes a pkt-line of git's smart HTTP protocol: the length of
 * the line in 4 hex digits, including the length itself and the
 * trailing newline, followed by the payload.
 */
function pkt(payload: string): string {
  return (payload.length + 5).toString(16).padStart(4, '0') + payload + '\n'
}

/*
 * Makes a response of `info/refs?service=git-upload-pack` with
 * the given refs.
 */
function refs_response(refs: Array<string>): string {
  const sha = (i: number) => i.toString(16).padStart(40, '0')
  return (
    pkt('# service=git-upload-pack') +
    '0000' +
    refs
      .map((ref, i) =>
        pkt(`${sha(i)} ${ref}` + (i === 0 ? '\0multi_ack thin-pack' : ''))
      )
      .join('') +
    '0000'
  )
}

describe('tt_versions_from_refs', () => {
  const refs = refs_response([
    'HEAD',
    'refs/heads/master',
    'refs/tags/v2.9.0',
    'refs/tags/v2.9.0^{}',
    'refs/tags/v2.14.0',
    'refs/tags/v2.14.0^{}',
    'refs/tags/v2.15.0',
    'refs/tags/v2.15.0^{}',
    'refs/tags/v2.15.1',
    'refs/tags/v2.15.2',
    'refs/tags/v2.15.2^{}',
    'refs/tags/v3.0.0-alpha.1',
    'refs/tags/v3.0.0-alpha.1^{}',
    'refs/tags/v3.0.0-alpha.2',
    'refs/tags/latest'
  ])

  it('gives all stable versions from the latest one for the empty prefix', () => {
    assert.deepEqual(tt_versions_from_refs(refs, ''), [
      '2.15.2',
      '2.15.1',
      '2.15.0',
      '2.14.0',
      '2.9.0'
    ])
  })

  it('gives the versions with the given prefix', () => {
    assert.deepEqual(tt_versions_from_refs(refs, '2'), [
      '2.15.2',
      '2.15.1',
      '2.15.0',
      '2.14.0',
      '2.9.0'
    ])
    assert.deepEqual(tt_versions_from_refs(refs, '2.15'), [
      '2.15.2',
      '2.15.1',
      '2.15.0'
    ])
    assert.deepEqual(tt_versions_from_refs(refs, '2.15.0'), ['2.15.0'])
  })

  it("doesn't give 2.14 and 2.15 for 2.1", () => {
    assert.deepEqual(tt_versions_from_refs(refs, '2.1'), [])
  })

  it('gives a pre-release only if it is requested exactly', () => {
    assert.deepEqual(tt_versions_from_refs(refs, '3'), [])
    assert.deepEqual(tt_versions_from_refs(refs, '3.0.0-alpha.1'), [
      '3.0.0-alpha.1'
    ])
  })

  it('skips the commits of annotated tags (^{})', () => {
    for (const v of tt_versions_from_refs(refs, '')) {
      assert.ok(!v.includes('^'), v)
    }
    assert.deepEqual(tt_versions_from_refs(refs, '2.9.0'), ['2.9.0'])
  })

  it('takes a tag on the first line, which has capabilities', () => {
    const first = refs_response(['refs/tags/v2.15.0', 'refs/tags/v2.14.0'])
    assert.deepEqual(tt_versions_from_refs(first, ''), ['2.15.0', '2.14.0'])
  })

  it('gives nothing if there are no refs', () => {
    assert.deepEqual(tt_versions_from_refs(refs_response([]), ''), [])
  })
})

describe('tt_version_compare', () => {
  it('orders versions from the oldest to the latest one', () => {
    const versions = [
      '3.0.0-alpha.1',
      '2.15.0',
      '3.0.0',
      '3.0.0-alpha.10',
      '3.0.0-alpha.2',
      '3.0.0-beta',
      '3.0.0-alpha',
      '2.9.1',
      '3.0.0-1',
      '10.0.0',
      '2.15.2'
    ]
    assert.deepEqual(versions.sort(tt_version_compare), [
      '2.9.1',
      '2.15.0',
      '2.15.2',
      '3.0.0-1',
      '3.0.0-alpha',
      '3.0.0-alpha.1',
      '3.0.0-alpha.2',
      '3.0.0-alpha.10',
      '3.0.0-beta',
      '3.0.0',
      '10.0.0'
    ])
  })

  it('gives 0 for equal versions', () => {
    assert.equal(tt_version_compare('2.15.0', '2.15.0'), 0)
    assert.equal(tt_version_compare('3.0.0-alpha.1', '3.0.0-alpha.1'), 0)
  })

  it('gives the sign of the difference', () => {
    assert.ok(tt_version_compare('2.15.0', '2.15.1') < 0)
    assert.ok(tt_version_compare('2.15.1', '2.15.0') > 0)
    assert.ok(tt_version_compare('3.0.0-alpha.1', '3.0.0') < 0)
    assert.ok(tt_version_compare('3.0.0', '3.0.0-alpha.1') > 0)
  })
})
