import * as httpm from '@actions/http-client'
import * as cache from '@actions/cache'
import * as core from '@actions/core'
import * as exec from '@actions/exec'
import * as io from '@actions/io'
import * as tc from '@actions/tool-cache'

import * as path from 'path'
import * as fs from 'fs'

import {
  DpkgConfig,
  dpkg_is_file_included,
  glob_to_regex,
  semver_max,
  tarantool_base_url,
  tarantool_versions,
  tt_version_prefix,
  tt_versions_from_refs
} from './version.js'

const nightlyBuild =
  (core.getInput('nightly-build') || 'false').toUpperCase() === 'TRUE'
const tarantool_version = core.getInput('tarantool-version', {required: true})

// Debian/Ubuntu uses amd64/arm64 naming.
const arch = core.platform.arch === 'x64' ? 'amd64' : core.platform.arch

interface CaptureOptions {
  /** optional.  defaults to false */
  silent?: boolean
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

function construct_base_url(): string {
  return tarantool_base_url(tarantool_version, nightlyBuild)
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
    .then(output => tarantool_versions(output, version_prefix))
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
 * tt versions are taken from the tags of its repository, say,
 * v2.15.0: each tag has a GitHub release. The tags are fetched
 * the same way as `git ls-remote` does it, but without the git
 * executable, which a container image may miss. Unlike GitHub
 * API, which allows an anonymous client only 60 requests per
 * hour, it needs no token.
 *
 * See tt_versions_from_refs() for the versions it gives.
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
  return tt_versions_from_refs(body, version_prefix)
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
      tt_prefix = tt_version_prefix(
        core.getInput('tt-version'),
        tarantool_version
      )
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
