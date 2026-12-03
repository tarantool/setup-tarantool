/*
 * Pure functions of the action: they don't read the action's
 * inputs, run commands or access the network, so they're covered
 * by unit tests (see version.test.ts).
 */

export interface FileInclusion {
  include: boolean
  path: RegExp
}

export interface DpkgConfig {
  includes: FileInclusion[]
}

export function semver_max(a: string, b: string): string {
  const re = /[.-]/
  var pa = a.split(re)
  var pb = b.split(re)
  for (var i = 0; ; i++) {
    var na = Number(pa[i])
    var nb = Number(pb[i])
    if (na > nb) return a
    if (nb > na) return b
    if (!isNaN(na) && isNaN(nb)) return a
    if (isNaN(na) && !isNaN(nb)) return b
    if (isNaN(na) && isNaN(nb)) return pa[i] >= pb[i] ? a : b
  }
}

/*
 * Returns the URL of the repository with the given tarantool
 * version: say, 1.10, 2.11 or 3.
 */
export function tarantool_base_url(
  tarantool_version: string,
  nightly_build: boolean
): string {
  const parts = tarantool_version.split('.', 2)
  const major = Number(parts[0])
  const minor = Number(parts[1])

  var tarantool_series
  // Assume that just 2 is latest 2, so it is 2.10+ too.
  if (
    major >= 3 ||
    (major == 2 && minor >= 10) ||
    (major == 2 && isNaN(minor))
  ) {
    /*
     * 2.10+ -- the new release policy is in effect.
     *
     * A release series is determined by a major version.
     * Nightly builds are not provided.
     *
     * https://github.com/tarantool/tarantool/discussions/6182
     */
    tarantool_series = `series-${major}`
    if (nightly_build) {
      throw new Error(`${tarantool_series} does not offer nightly builds`)
    }
  } else {
    /*
     * 1.10, 2.1, ..., 2.8 -- old release policy is in effect.
     *
     * A release series is determined by major and minor
     * versions. There are release and nightly builds (separate
     * repositories).
     */
    tarantool_series = `${major}.${minor}`
  }

  return (
    'https://download.tarantool.org/tarantool/' +
    (nightly_build ? '' : 'release/') +
    tarantool_series
  )
}

/*
 * Returns the versions of the tarantool package from the
 * Packages index of an APT repository that start with the given
 * prefix. The '' prefix gives all of them.
 */
export function tarantool_versions(
  packages: string,
  version_prefix: string
): Array<string> {
  let versions = new Array<string>()
  packages
    .split('\n\n')
    .filter(paragraph => paragraph.match(/^Package: tarantool$/m))
    .forEach(paragraph => {
      const match = paragraph.match(/^Version: (.+)$/m)
      if (match) {
        let v = match[1]
        /*
         * Add a full stop or a hyphen into the end of the
         * prefix to, say, don't return 1.10.10, when the
         * version prefix is 1.10.1.
         *
         * The version format varies for series-2 and
         * series-3. Examples:
         *
         * series-2: 2.11.2.g1bac2d257b-1
         * series-3: 3.0.1-1
         *
         * So, we need to add a period and a hyphen both.
         */
        if (
          !version_prefix ||
          v.startsWith(version_prefix + '.') ||
          v.startsWith(version_prefix + '-')
        ) {
          versions.push(v)
        }
      }
    })
  return versions
}

export function glob_to_regex(glob: string): RegExp {
  return new RegExp(
    glob.replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/\?/g, '.')
  )
}

export function dpkg_is_file_included(
  dpkgConfig: DpkgConfig,
  filepath: string
): boolean {
  var included = true

  dpkgConfig.includes.forEach(include => {
    if (include.path.test(filepath)) {
      included = include.include
      return
    }
  })

  return included
}

/*
 * Returns the prefix of the tt versions to install for the
 * requested tt version (the tt-version input): say, '2', '2.15',
 * '2.15.0' or '' for any stable tt. undefined means that tt isn't
 * requested.
 *
 * tt 3 doesn't support tarantool < 3. 'any' gives the latest tt
 * that supports the tarantool version: tt 2 for tarantool < 3.
 * Another version is installed as requested or the action
 * fails, so tt 3 for tarantool < 3 is an error.
 */
export function tt_version_prefix(
  requested: string,
  tarantool_version: string
): string | undefined {
  if (!requested) {
    return undefined
  }
  const tt_2_only = Number(tarantool_version.split('.', 2)[0]) < 3
  if (requested === 'any') {
    return tt_2_only ? '2' : ''
  }
  if (tt_2_only && Number(requested.split('.')[0]) >= 3) {
    throw new Error(
      `tt ${requested} doesn't support tarantool ${tarantool_version}, ` +
        `request tt 2 or 'any'`
    )
  }
  return requested
}

/*
 * Returns the tt versions with the given prefix from the tags of
 * its repository, given as a git smart HTTP response (see
 * tt_versions() in main.ts).
 *
 * A tag with a suffix, say, v3.0.0-alpha.1, is a pre-release. It
 * is taken only if it is requested exactly, so tt 3 gives the
 * latest stable tt 3. The '' prefix gives all stable versions.
 *
 * The versions are sorted from the latest to the oldest one.
 */
export function tt_versions_from_refs(
  refs: string,
  version_prefix: string
): Array<string> {
  let versions = new Array<string>()
  refs.split('\n').forEach(line => {
    /*
     * A line is a pkt-line of git's smart HTTP protocol:
     * <length><sha> refs/tags/v2.15.0. The first ref also has
     * \0<capabilities> after it.
     *
     * An annotated tag has one more line for the commit it
     * points to, refs/tags/v2.15.0^{}: it is skipped, since the
     * tag itself is already taken.
     */
    if (line.endsWith('^{}')) {
      return
    }
    const match = line.match(/ refs\/tags\/v(\d[^\s\0]*)(\0|$)/)
    if (!match) {
      return
    }
    const v = match[1]
    if (
      v === version_prefix ||
      (!v.includes('-') &&
        (!version_prefix || v.startsWith(version_prefix + '.')))
    ) {
      versions.push(v)
    }
  })
  return versions.sort((a, b) => tt_version_compare(b, a))
}

/*
 * Compares tt versions the semver way: <0 if a is older than b,
 * >0 if it is newer and 0 if they are equal.
 *
 * A pre-release is older than its release: 3.0.0-alpha.1 <
 * 3.0.0. Pre-release identifiers are compared one by one:
 * numbers as numbers, so alpha.2 < alpha.10, and other ones as
 * strings, so alpha < beta. A number is older than a string, and
 * fewer identifiers are older than more ones: alpha < alpha.1.
 *
 * semver_max() isn't used here: it doesn't order pre-releases.
 */
export function tt_version_compare(a: string, b: string): number {
  const [a_release, a_pre] = split_once(a, '-')
  const [b_release, b_pre] = split_once(b, '-')

  const ra = a_release.split('.').map(Number)
  const rb = b_release.split('.').map(Number)
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
    const diff = (ra[i] ?? 0) - (rb[i] ?? 0)
    if (diff !== 0) {
      return diff
    }
  }

  if (a_pre === undefined || b_pre === undefined) {
    return (a_pre === undefined ? 1 : 0) - (b_pre === undefined ? 1 : 0)
  }
  const pa = a_pre.split('.')
  const pb = b_pre.split('.')
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const a_num = /^\d+$/.test(pa[i])
    const b_num = /^\d+$/.test(pb[i])
    if (a_num && b_num) {
      const diff = Number(pa[i]) - Number(pb[i])
      if (diff !== 0) {
        return diff
      }
    } else if (a_num !== b_num) {
      return a_num ? -1 : 1
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1
    }
  }
  return pa.length - pb.length
}

/*
 * Splits a string at the first separator: 3.0.0-alpha.1 gives
 * ['3.0.0', 'alpha.1'] and 3.0.0 gives ['3.0.0', undefined].
 */
function split_once(
  s: string,
  separator: string
): [string, string | undefined] {
  const i = s.indexOf(separator)
  return i < 0 ? [s, undefined] : [s.slice(0, i), s.slice(i + 1)]
}
