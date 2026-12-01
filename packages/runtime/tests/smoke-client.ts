import assert from 'node:assert/strict'
import { chmod, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const directory = await mkdtemp(join(tmpdir(), 'fastharness-built-'))
const windows = process.platform === 'win32'
const binary = join(directory, windows ? 'FastHarness Client.exe' : 'FastHarness Client')
const manifest = join(directory, 'catalog.json')
const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT
const env = {
  HOME: directory, PATH: directory, FASTHARNESS_DATA: join(directory, 'data'),
  ...(windows ? { USERPROFILE: directory, TEMP: directory, TMP: directory, ...(systemRoot ? { SystemRoot: systemRoot } : {}) } : {}),
  FASTHARNESS_PORT: '0', FASTHARNESS_PRINT_LOGIN_LINK: 'false',
  FASTHARNESS_MCP_CONFIG: join(directory, 'mcp.json'),
  FASTHARNESS_PROFILES: join(directory, 'profiles.json'),
}
const from = resolve(process.argv[2] ?? join('dist', windows ? 'fastharness.exe' : 'fastharness'))
const { version } = await Bun.file(new URL('../../../package.json', import.meta.url)).json()
let bridge: Bun.Subprocess<'ignore', 'pipe', 'inherit'> | undefined
try {
  await copyFile(from, binary)
  if (!windows) await chmod(binary, 0o755)
  await Promise.all([
    Bun.write(manifest, JSON.stringify({ name: 'smoke-test', entries: [{ id: 'draft', kind: 'skill', title: 'Draft', summary: 'Test' }] })),
    Bun.write(env.FASTHARNESS_MCP_CONFIG, JSON.stringify({ plugins: [{ id: 'catalog', transport: 'catalog', apps: ['fastharness'], manifest }] })),
    Bun.write(env.FASTHARNESS_PROFILES, JSON.stringify([{
      id: 'test', apps: ['fastharness'], name: 'Test', provider: 'codex', model: 'test', policy: 'review',
      subjects: ['local'], workspaceRoot: join(directory, 'workspace'),
    }])),
  ])
  const versions = Bun.spawnSync([binary, '--version'], { cwd: directory, env })
  assert.equal(versions.exitCode, 0)
  assert.equal(versions.stdout.toString().trim(), version)

  bridge = Bun.spawn([binary], { cwd: directory, env, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
  let url: string | undefined
  const lines = bridge.stdout.pipeThrough(new TextDecoderStream()).getReader()
  const timeout = AbortSignal.timeout(windows ? 30_000 : 12_000)
  timeout.addEventListener('abort', () => bridge?.kill())
  let log = ''
  try {
    while (!url) {
      const row = await lines.read()
      if (row.done) throw new Error('FastHarness exited before startup')
      log += row.value
      url = /^FastHarness: (http:\/\/127\.0\.0\.1:\d+\/)\r?\n/m.exec(log)?.[1]
    }
  } finally {
    lines.releaseLock()
  }
  const fetchPath = (path: string, headers?: HeadersInit) => fetch(new URL(path, url), { headers, signal: timeout })
  const health = await fetchPath('healthz')
  assert.deepEqual(await health.json(), { ok: true })
  const html = await fetchPath('')
  const markup = await html.text()
  assert.match(markup, /\/bootstrap\.js/)
  assert.match(markup, /href="\/icon\.svg"/)
  const nonce = /name="csp-nonce" nonce="([a-f0-9]{32})"/.exec(markup)?.[1]
  assert.ok(nonce && html.headers.get('content-security-policy')?.includes(`style-src 'self' 'nonce-${nonce}'`))
  for (const [path, mime] of [['bootstrap.js', 'text/javascript'], ['app.js', 'text/javascript'], ['app.css', 'text/css'], ['icon.svg', 'image/svg+xml']]) {
    const response = await fetchPath(path!)
    assert.ok(response.ok && response.headers.get('content-type')?.includes(mime!))
    assert.ok((await response.text()).length > 0)
  }
  const api = 'api/harness/v1/info'
  assert.equal((await fetchPath(api)).status, 401)
  const token = (await readFile(join(env.FASTHARNESS_DATA, 'client-token'), 'utf8')).trim()
  const credentials = { Authorization: `Bearer ${token}` }
  const authenticated = await fetchPath(api, credentials)
  assert.equal(authenticated.status, 200)
  assert.equal((await authenticated.json() as { mode: string }).mode, 'local')

  const profiles = await fetchPath('api/harness/v1/profiles', credentials)
  assert.equal((await profiles.json() as [{ capabilities: { mcp: boolean } }])[0].capabilities.mcp, true)

  const client = new Client({ name: 'smoke-test', version: '1.0.0' })
  try {
    await client.connect(new StdioClientTransport({ command: binary, args: ['mcp-catalog', manifest], cwd: directory, env }))
    const catalog = await client.callTool({ name: 'list_skills' })
    assert.match(JSON.stringify(catalog), /draft/)
  } finally {
    await client.close()
  }
  console.log('Verified executable outside the checkout with no Bun on PATH')
} finally {
  if (bridge) {
    bridge.kill()
    await bridge.exited
  }
  await rm(directory, { recursive: true, force: true })
}
