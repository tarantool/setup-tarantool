import * as httpm from '@actions/http-client'
import * as cache from '@actions/cache'
import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as io from '@actions/io'
import * as tc from '@actions/tool-cache'

import * as path from 'path'
import * as fs from 'fs'

const nightlyBuild =
  (core.getInput('nightly-build') || 'false').toUpperCase() === 'TRUE'
const tarantool_version = core.getInput('tarantool-version', {required: true})

// Debian/Ubuntu uses amd64/arm64 naming.
const arch = core.platform.arch === 'x64' ? 'amd64' : core.platform.arch

interface CaptureOptions {
  /** optional.  defaults to false */
  silent?: boolean
}

interface FileInclusion {
  include: boolean
  path: RegExp
}

interface DpkgConfig {
  includes: FileInclusion[]
}

async function capture(cmd: string, options?: CaptureOptions): Promise<string> {
  let output = ''

  await exec.exec(cmd, [], {
    silent: options && options.silent,
    listeners: {
      stdout: (data: Buffer) => {
        output += data.toString()
      }
    }
  })

  return output.trim()
}

function tarantool_version_major(): number {
  const parts = tarantool_version.split('.', 2)
  return Number(parts[0])
}

function tarantool_version_minor(): number {
  const parts = tarantool_version.split('.', 2)
  return Number(parts[1])
}

let _lsb_release: Promise<string>
async function lsb_release(): Promise<string> {
  if (!_lsb_release) {
    if (tarantool_version_major() >= 3) {
      _lsb_release = Promise.resolve('static')
    } else {
      _lsb_release = capture('lsb_release -c -s', {silent: true})
    }
  }

  return _lsb_release
}

let _lsb_release_id: Promise<string>
async function lsb_release_id(): Promise<string> {
  if (!_lsb_release_id) {
    if (tarantool_version_major() >= 3) {
      _lsb_release_id = Promise.resolve('linux-deb')
    } else {
      _lsb_release_id = capture('lsb_release -i -s', {silent: true})
    }
  }

  return _lsb_release_id
}

let _httpc: httpm.HttpClient
async function http_get(url: string): Promise<httpm.HttpClientResponse> {
  if (!_httpc) {
    _httpc = new httpm.HttpClient('httpc')
  }
  core.info('HTTP GET ' + url)
  return _httpc.get(url)
}

async function dpkg_list(): Promise<Set<string>> {
  const cmd = 'sudo dpkg-query -W -f "${binary:Package}\\n"'
  const output: string = await capture(cmd, {silent: true})

  let ret = new Set<string>()
  output.split('\n').forEach(l => ret.add(l))
  return ret
}

function semver_max(a: string, b: string): string {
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

function construct_base_url(): string {
  const major = tarantool_version_major()
  const minor = tarantool_version_minor()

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
    if (nightlyBuild) {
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
    (nightlyBuild ? '' : 'release/') +
    tarantool_series
  )
}

async function available_versions(
  version_prefix: string
): Promise<Array<string>> {
  const baseUrl = construct_base_url()
  const distro = await lsb_release()
  const distro_id = (await lsb_release_id()).toLowerCase()
  const repo = baseUrl + '/' + distro_id + '/dists/' + distro

  return http_get(`${repo}/main/binary-${arch}/Packages`)
    .then(response => {
      if (response.message.statusCode !== 200) {
        throw new Error(`server replied ${response.message.statusCode}`)
      }
      return response.readBody()
    })
    .then(output => {
      let versions = new Array<string>()
      output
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
    })
}

export async function latest_version(
  version_prefix: string = tarantool_version
): Promise<string> {
  return available_versions(version_prefix).then(versions => {
    let max = ''
    versions.forEach(v => {
      max = semver_max(max, v)
    })
    return max
  })
}

function glob_to_regex(glob: string): RegExp {
  return new RegExp(
    glob.replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/\?/g, '.')
  )
}

function list_files_in_dir(directory: string, files: string[] = []): string[] {
  fs.readdirSync(directory).forEach(file => {
    const p = path.join(directory, file)
    if (fs.statSync(p).isDirectory()) {
      return list_files_in_dir(p, files)
    } else {
      return files.push(p)
    }
  })

  files.sort()
  return files
}

function dpkg_read_config(): DpkgConfig {
  const dpkgConfig: DpkgConfig = {
    includes: []
  }

  const dpkgConfigFilepath = '/etc/dpkg/dpkg.cfg'
  const dpkgConfigDirPath = '/etc/dpkg/dpkg.cfg.d'
  const excludePattern = 'path-exclude='
  const includePattern = 'path-include='

  const configs = list_files_in_dir(dpkgConfigDirPath, [dpkgConfigFilepath])
  configs.forEach(config => {
    try {
      const dpkgExcludesFile = fs.readFileSync(config, 'utf8')

      dpkgExcludesFile.split('\n').forEach(line => {
        // Exclude
        if (line.startsWith(excludePattern)) {
          const regex = glob_to_regex(line.substring(excludePattern.length))
          dpkgConfig.includes.push({
            include: false,
            path: regex
          })
          return
        }

        // Include
        if (line.startsWith(includePattern)) {
          const regex = glob_to_regex(line.substring(includePattern.length))
          dpkgConfig.includes.push({
            include: true,
            path: regex
          })
          return
        }
      })
    } catch (err) {
      core.info(`dpkg excludes file not available: ${err}`)
    }
  })

  // https://groups.google.com/g/linux.debian.bugs.dist/c/w5HiAxl7e7Y
  dpkgConfig.includes.push({
    include: false,
    path: glob_to_regex('/usr/share/man/man3/LIST_*.3')
  })

  return dpkgConfig
}

function dpkg_is_file_included(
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

async function run_linux(): Promise<void> {
  if (arch !== 'amd64' && arch !== 'arm64') {
    throw new Error(`Unsupported arch: ${arch}`)
  }

  const distro = await lsb_release()
  const distro_id = (await lsb_release_id()).toLowerCase()
  const cache_dir = 'cache-tarantool'
  const baseUrl = construct_base_url()

  core.startGroup(`Checking latest tarantool ${tarantool_version} version`)
  const version = await latest_version(tarantool_version)
  if (version == '') {
    throw new Error(
      `There is no tarantool ${tarantool_version} for ` +
        `${distro_id} ${distro} ${arch}`
    )
  }
  core.info(`${version}`)
  core.endGroup()
  if (core.getInput('cache-key')) {
    core.warning("Setup-tarantool input 'cache-key' is deprecated")
  }
  let cache_key = `tarantool-setup-${distro}-${version}-${arch}`
  // This for testing only
  cache_key += process.env['TARANTOOL_CACHE_KEY_SUFFIX'] || ''

  if (await cache.restoreCache([cache_dir], cache_key)) {
    core.info(`Cache restored from key: ${cache_key}`)
    await exec.exec(`sudo rsync -aK "${cache_dir}/" /`)
    await io.rmRF(cache_dir)
    return
  } else {
    core.info(`Cache not found for input key: ${cache_key}`)
  }

  await core.group('Adding gpg key', async () => {
    const response = await http_get(baseUrl + '/gpgkey')
    if (response.message.statusCode !== 200) {
      throw new Error(`server replied ${response.message.statusCode}`)
    }

    const gpgkey = Buffer.from(await response.readBody())
    /*
     * trusted.gpg.d makes the key trusted for every repository.
     * Generally, it is not recommended. The modern recommendation
     * is to use the per-repository signed-by attribute.
     *
     * However, we have to support Ubuntu 24.04 and we shouldn't
     * fail if the same repository is added by the action and
     * outside (say, by the installer.sh script). Adding the same
     * repository with and without signed-by would fail with apt
     * 2.8.3 that Ubuntu 24.04 ships. It is fixed in newer apt
     * versions, see [1].
     *
     * [1]: https://salsa.debian.org/apt-team/apt/-/commit/4b537e415aa3888ffe029664bc8238078bdc880a
     */
    await exec.exec('sudo tee /etc/apt/trusted.gpg.d/tarantool.asc', [], {
      input: gpgkey
    })
  })

  await core.group('Setting up repository', async () => {
    await exec.exec('sudo tee /etc/apt/sources.list.d/tarantool.list', [], {
      input: Buffer.from(`deb ${baseUrl}/${distro_id}/ ${distro} main\n`)
    })
  })

  await core.group('Running apt-get update', async () => {
    await exec.exec('sudo apt-get update')
  })

  core.startGroup('Installing tarantool')

  const dpkg_before = await dpkg_list()

  /*
   * The series-3 repository doesn't offer the tarantool-common
   * package.
   */
  let pkgs = [`tarantool=${version}*`, `tarantool-dev=${version}*`]
  if (tarantool_version_major() < 3) {
    pkgs.push(`tarantool-common=${version}*`)
  }
  await exec.exec('sudo apt-get install -y ' + pkgs.join(' '))

  const dpkg_after = await dpkg_list()

  const dpkg_diff: Array<string> = Array.from(dpkg_after.values()).filter(
    pkg => !dpkg_before.has(pkg)
  )

  core.endGroup()

  core.info('Caching APT packages: ' + dpkg_diff.join(', '))

  for (const pkg of dpkg_diff) {
    const dpkgConfig = dpkg_read_config()
    const output = await capture(`sudo dpkg -L ${pkg}`, {silent: true})
    const files: Array<string> = output
      .split('\n')
      .filter(f => dpkg_is_file_included(dpkgConfig, f))
      .filter(f => {
        try {
          return fs.statSync(f).isFile()
        } catch (err) {
          throw new Error(
            `Error while checking file ${f} from package ${pkg}: ${err}`
          )
        }
      })
    for (const f of files) {
      const dest = path.join(cache_dir, path.dirname(f))
      await io.mkdirP(dest)
      await io.cp(f, dest)
    }
  }

  try {
    await cache.saveCache([cache_dir], cache_key)
    core.info(`Cache saved with key: ${cache_key}`)
  } catch (error: unknown) {
    if (error instanceof Error) {
      core.warning(error.message)
    }
    core.warning(`Saving cache failed, but it's not crucial`)
  }

  await io.rmRF(cache_dir)
}

function tt_archive_name(version: string): string {
  return `tt-${version}-linux-${arch}.tar.gz`
}

/*
 * Returns the prefix of the tt versions to install: say, '2',
 * '2.15', '2.15.0' or '' for any stable tt. undefined means
 * that tt isn't requested.
 *
 * tt 3 doesn't support tarantool < 3. 'any' gives the latest tt
 * that supports the tarantool version: tt 2 for tarantool < 3.
 * Another version is installed as requested or the action
 * fails, so tt 3 for tarantool < 3 is an error.
 */
function tt_version_prefix(): string | undefined {
  const requested = core.getInput('tt-version')
  if (!requested) {
    return undefined
  }
  const tt_2_only = tarantool_version_major() < 3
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
 * tt versions are taken from the tags of its repository, say,
 * v2.15.0: each tag has a GitHub release. The tags are fetched
 * the same way as `git ls-remote` does it, but without the git
 * executable, which a container image may miss. Unlike GitHub
 * API, which allows an anonymous client only 60 requests per
 * hour, it needs no token.
 *
 * A tag with a suffix, say, v3.0.0-alpha.1, is a pre-release. It
 * is taken only if it is requested exactly, so tt 3 gives the
 * latest stable tt 3. The '' prefix gives all stable versions.
 *
 * The versions are sorted from the latest to the oldest one.
 */
async function tt_versions(version_prefix: string): Promise<Array<string>> {
  const response = await http_get(
    'https://github.com/tarantool/tt.git/info/refs?service=git-upload-pack'
  )
  if (response.message.statusCode !== 200) {
    response.message.resume()
    throw new Error(`server replied ${response.message.statusCode}`)
  }
  const body = await response.readBody()

  let versions = new Array<string>()
  body.split('\n').forEach(line => {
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
function tt_version_compare(a: string, b: string): number {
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

/*
 * tt is a static executable, so it is taken from the release
 * archive as is and added to PATH.
 */
async function install_tt(tt_prefix: string): Promise<void> {
  const tt_name = tt_prefix ? `tt ${tt_prefix}` : 'tt'
  await core.group(`Installing ${tt_name}`, async () => {
    for (const version of await tt_versions(tt_prefix)) {
      /*
       * A self-hosted runner keeps the tool cache between jobs.
       * tc.find() takes only a completely cached tt.
       */
      const cached = tc.find('tt', version, arch)
      if (cached) {
        core.info(`tt ${version} is found in ${cached}`)
        core.addPath(cached)
        return
      }

      const url =
        'https://github.com/tarantool/tt/releases/download/' +
        `v${version}/${tt_archive_name(version)}`
      core.info('HTTP GET ' + url)
      let archive: string
      try {
        archive = await tc.downloadTool(url)
      } catch (error) {
        /*
         * Some releases have no archive for the arch, say,
         * 2.15.1 has no arm64 one. The archives of a just tagged
         * release may be not uploaded yet too.
         */
        if (error instanceof tc.HTTPError && error.httpStatusCode === 404) {
          core.info(`tt ${version} has no ${arch} archive, skipping`)
          continue
        }
        throw error
      }

      /*
       * The files in the archive are owned by uid 1001: don't
       * restore the owner if the action is run by root, say, in
       * a container job.
       */
      const unpacked = await tc.extractTar(archive, undefined, [
        'xz',
        '--no-same-owner'
      ])
      /*
       * The tool cache may be on another filesystem than the
       * temporary directory, say, both are separate mounts in a
       * container job. So tt is copied, not moved.
       */
      const dir = await tc.cacheFile(
        path.join(unpacked, 'tt'),
        'tt',
        'tt',
        version,
        arch
      )
      await io.rmRF(unpacked)
      await io.rmRF(archive)

      core.info(`tt ${version} is installed into ${dir}`)
      core.addPath(dir)
      return
    }

    throw new Error(`There is no ${tt_name} release for ${arch}`)
  })
}

export async function run(): Promise<void> {
  if (process.platform !== 'linux') {
    core.setFailed(`Action doesn't support ${process.platform} platform`)
    return
  }

  let tt_prefix: string | undefined
  await Promise.resolve()
    .then(_ => {
      /*
       * tt-version is checked before tarantool is installed to
       * fail early if it is wrong.
       */
      tt_prefix = tt_version_prefix()
      return run_linux()
    })
    .then(_ => {
      return exec.exec('tarantool --version')
    })
    .then(async _ => {
      if (tt_prefix !== undefined) {
        await install_tt(tt_prefix)
        await exec.exec('tt version')
      }
    })
    .catch(error => {
      if (error instanceof Error) {
        core.setFailed(error.message)
      } else {
        core.setFailed(`No error message`)
      }
    })
}

// Export core.setOutput() to use in testing of setup-tarantool.
export function setActionOutput(name: string, value: any): void {
  core.setOutput(name, value)
}
