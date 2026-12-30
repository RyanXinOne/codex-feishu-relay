/** Build the distribution only from reviewed, tracked-by-name files. No app credentials needed. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
assert.equal(lock.version, version)
assert.equal(lock.packages[''].version, version)
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, 'v' + version, 'Git tag and package version must match')
}
const name = 'Relay-' + version + '.zip'
const out = join(root, 'release')
const paths: string[] = JSON.parse(readFileSync(join(root, 'scripts/release-files.json'), 'utf8'))
const inputs = new Set(paths)
assert.equal(inputs.size, paths.length)
mkdirSync(out, { recursive: true })
const stage = mkdtempSync(join(out, '.build-'))
try {
  for (const path of paths) {
    assert.match(path, /^[\w.-]+(?:\/[\w.-]+)*$/)
    assert.doesNotMatch(
      path,
      /(^|\/)(?:\.{1,2}|node_modules|\.relay|relay\.json|release|\.env[^/]*|.*\.sqlite.*|.*\.key|admin)$/i
    )
    const source = resolve(root, path)
    assert.equal(source, join(root, path))
    assert(
      !path.split('/').some((part) => ['.', '..', 'node_modules', '.relay', 'release'].includes(part))
    )
    assert(
      lstatSync(source).isFile() && realpathSync(source) === source,
      'Not a regular source file: ' + path
    )
    const file = join(stage, 'Relay', path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(source, file)
    // Keep ZIP metadata independent of the developer's umask, time zone and build time.
    chmodSync(file, 0o644)
    const fixed = new Date('2000-01-01T00:00:00Z')
    utimesSync(file, fixed, fixed)
    if (path.endsWith('.png')) continue
    const body = readFileSync(file, 'utf8')
    // Catch accidental copies from a local config or an interactive transcript.
    assert(
      !/(?:\/Users\/[^/\s]+\/|(?<![\w-])\/home\/[^/\s]+\/|(?:ou|oc|om|omt)_[0-9a-f]{20,}|cli_[0-9a-f]{13,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:RELAY_TOKEN|appSecret)["']?\s*[:=]\s*["'][A-Za-z0-9_+./=-]{24,}["'])/i.test(
        body
      ),
      'Check local data in ' + path
    )
    if (path.endsWith('.md')) {
      for (const match of body.matchAll(/\]\(([^)\s]+)\)/g)) {
        const url = match[1]
        if (/^https?:\/\//.test(url)) continue
        const [page, hash] = url.split('#')
        const target = page ? join(dirname(path), page).replaceAll('\\', '/') : path
        assert(inputs.has(target), 'Missing document target: ' + target + ' in ' + path)
        if (hash && target.endsWith('.md')) {
          const headings = readFileSync(join(root, target), 'utf8')
            .split('\n')
            .filter((l) => l.startsWith('#'))
          const anchors = headings.map((l) =>
            l
              .replace(/^#+\s+/, '')
              .toLowerCase()
              .replace(/[^\p{L}\p{N} _-]/gu, '')
              .replaceAll(' ', '-')
          )
          assert(anchors.includes(hash), 'Missing section: ' + url + ' in ' + path)
        }
      }
    }
  }
  const zip = join(stage, name)
  execFileSync('zip', ['-X', '-q', zip, '-@'], {
    cwd: stage,
    env: { ...process.env, TZ: 'UTC' },
    input: paths.map((p) => 'Relay/' + p).join('\n') + '\n',
  })
  execFileSync('unzip', ['-tq', zip], { stdio: 'pipe' })
  const digest = createHash('sha256').update(readFileSync(zip)).digest('hex')
  writeFileSync(zip + '.sha256', digest + '  ' + name + '\n')
  for (const ext of ['', '.sha256']) renameSync(zip + ext, join(out, name + ext))
  console.log('Verified ' + paths.length + ' files in release/' + name)
  console.log('SHA-256 ' + digest)
} finally {
  rmSync(stage, { recursive: true, force: true })
}
