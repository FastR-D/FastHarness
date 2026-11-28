import { mkdir, chmod, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { homedir } from 'node:os'
import { Runtime } from '../../packages/runtime/src/server.ts'
import { discovery, equal, type CASConfig } from '../../packages/runtime/src/auth.ts'

const dataDir = resolve(process.env.FASTHARNESS_DATA ?? join(homedir(), '.fastharness'))
await mkdir(dataDir, { recursive: true, mode: 0o700 })
const tokenPath = join(dataDir, 'client-token')
let token: string
try { token = (await readFile(tokenPath, 'utf8')).trim() } catch { token = crypto.randomUUID() + crypto.randomUUID(); await writeFile(tokenPath, token, { mode: 0o600 }) }
await chmod(tokenPath, 0o600)
const runtime = new Runtime({ dataDir, mode: 'local', token })
if (process.env.FASTHARNESS_PROFILES) for (const profile of await Bun.file(process.env.FASTHARNESS_PROFILES).json()) await runtime.saveProfile(profile)

interface Connection extends CASConfig { url: string }
let connection: Connection | undefined
try { connection = JSON.parse(await readFile(join(dataDir, 'connection.json'), 'utf8')) } catch {}
let credential: { value: string; expiresAt: number } | undefined
let login: { status: string; verificationUri?: string; userCode?: string; error?: string } = { status: 'signed-out' }
let loginGeneration = 0
async function deviceLogin(config: Connection) {
  const generation = ++loginGeneration
  credential = undefined; login = { status: 'starting' }
  try {
    const doc = await discovery(config)
    const started = await fetch(doc.device_authorization_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, scope: 'openid profile harness:use' }), redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!started.ok) throw new Error('FastCAS device authorization failed; verify client registration and scopes')
    const device = await started.json() as { device_code: string; user_code: string; verification_uri: string; interval?: number; expires_in: number }
    if (!device.device_code || !device.user_code || !device.expires_in || new URL(device.verification_uri).origin !== new URL(config.issuer).origin) throw new Error('Invalid FastCAS device response')
    if (generation !== loginGeneration) return
    login = { status: 'pending', verificationUri: device.verification_uri, userCode: device.user_code }
    let interval = Math.max(5, device.interval ?? 5)
    const deadline = Date.now() + Math.min(device.expires_in, 900) * 1000
    while (generation === loginGeneration && Date.now() < deadline) {
      await Bun.sleep(interval * 1000)
      if (generation !== loginGeneration) return
      const response = await fetch(doc.token_endpoint, { method: 'POST', body: new URLSearchParams({ client_id: config.clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code }), redirect: 'error', signal: AbortSignal.timeout(10_000) })
      const result = await response.json() as any
      if (generation !== loginGeneration) return
      if (result.error === 'authorization_pending') continue
      if (result.error === 'slow_down') { interval += 5; continue }
      if (!response.ok || !result.access_token || !Number.isFinite(result.expires_in) || result.expires_in <= 0) throw new Error(result.error ?? 'FastCAS token exchange failed')
      // Check the intended AgentHost before declaring the connection ready.
      const probe = await fetch(config.url + '/info', { headers: { Authorization: `Bearer ${result.access_token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
      if (!probe.ok || (await probe.json() as any).protocolVersion !== 1) throw new Error('AgentHost rejected this identity or protocol version')
      if (generation !== loginGeneration) return
      credential = { value: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 }
      login = { status: 'connected' }; return
    }
    if (generation === loginGeneration) login = { status: 'expired' }
  } catch (error: any) { if (generation === loginGeneration) login = { status: 'failed', error: error.message } }
}
const build = await Bun.build({ entrypoints: [new URL('./ui.tsx', import.meta.url).pathname], target: 'browser', minify: true })
if (!build.success) throw new AggregateError(build.logs)
const assets = new Map(build.outputs.map(output => [output.kind === 'entry-point' ? '/app.js' : '/app.css', output]))
const server = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.FASTHARNESS_PORT ?? 4780), maxRequestBodySize: 24_000_000, async fetch(request) {
  const url = new URL(request.url), host = `127.0.0.1:${server.port}`
  if (url.host !== host || request.headers.get('host') !== host) return new Response('Invalid host', { status: 403 })
  const origin = request.headers.get('origin')
  if (origin && origin !== `http://${host}`) return new Response('Invalid origin', { status: 403 })
  if (url.pathname === '/') return new Response(await Bun.file(new URL('./index.html', import.meta.url)).text(), { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'", 'Cache-Control': 'no-store' } })
  if (assets.has(url.pathname)) return new Response(assets.get(url.pathname)!)
  if (url.pathname === '/bootstrap.js') return new Response(await Bun.file(new URL('./bootstrap.js', import.meta.url)).text(), { headers: { 'Content-Type': 'text/javascript' } })
  const cookie = request.headers.get('cookie')?.split('; ').find(x => x.startsWith('fastharness='))?.slice(12) ?? ''
  const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
  if (url.pathname === '/api/login' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any
    if (!body.token || !equal(String(body.token), token)) return new Response('Unauthorized', { status: 401 })
    return Response.json({ ok: true }, { headers: { 'Set-Cookie': `fastharness=${token}; HttpOnly; SameSite=Strict; Path=/`, 'Cache-Control': 'no-store' } })
  }
  if (!equal(cookie, token) && !equal(bearer, token)) return Response.json({ error: { code: 'AUTH_REQUIRED', message: '请使用终端启动链接登录本机客户端' } }, { status: 401 })
  if (url.pathname === '/api/connection') {
    if (request.method === 'POST') {
      const input = await request.json() as Connection, target = new URL(input.url)
      if (target.protocol !== 'https:' && !(target.protocol === 'http:' && target.hostname === '127.0.0.1')) return new Response('HTTPS required', { status: 400 })
      if (target.username || target.password || target.search || target.hash || !input.clientId || !input.issuer) return new Response('Invalid connection', { status: 400 })
      loginGeneration++; credential = undefined; login = { status: 'signed-out' }
      connection = { url: target.href.replace(/\/$/, ''), issuer: input.issuer, clientId: input.clientId }
      await writeFile(join(dataDir, 'connection.json'), JSON.stringify(connection), { mode: 0o600 })
    }
    if (credential && credential.expiresAt <= Date.now()) { credential = undefined; login = { status: 'expired' } }
    return Response.json({ connection, login }, { headers: { 'Cache-Control': 'no-store' } })
  }
  if (url.pathname === '/api/connection/login' && request.method === 'POST') {
    if (!connection) return new Response('Configure AgentHost first', { status: 409 })
    if (login.status !== 'pending' && login.status !== 'starting') void deviceLogin(connection)
    return Response.json({ ok: true })
  }
  if (url.pathname === '/api/connection/logout' && request.method === 'POST') { loginGeneration++; credential = undefined; login = { status: 'signed-out' }; return Response.json({ ok: true }) }
  if (url.pathname.startsWith('/api/connections/cloud/v1/')) {
    if (!connection || !credential || credential.expiresAt <= Date.now()) return Response.json({ error: { code: 'CLOUD_LOGIN_REQUIRED', message: '请先通过 FastCAS 登录云端环境' } }, { status: 401 })
    const path = url.pathname.slice('/api/connections/cloud/v1'.length)
    try {
      return await fetch(connection.url + path + url.search, { method: request.method, headers: { Authorization: `Bearer ${credential.value}`, 'Content-Type': 'application/json' }, ...(request.method === 'GET' ? {} : { body: await request.arrayBuffer() }), redirect: 'error', signal: AbortSignal.timeout(30_000) })
    } catch { return Response.json({ error: { code: 'CLOUD_UNAVAILABLE', message: '无法连接 AgentHost；任务未切换到本地执行' } }, { status: 502 }) }
  }
  if (url.pathname.startsWith('/api/harness/v1/')) { const headers = new Headers(request.headers); headers.set('authorization', `Bearer ${token}`); return runtime.fetch(new Request(request, { headers })) }
  return new Response('Not found', { status: 404 })
}, error() { return Response.json({ error: { code: 'CLIENT_ERROR', message: '客户端请求失败，请检查配置' } }, { status: 400 }) } })
console.log(`FastHarness: ${server.url}#token=${token}`)
console.log(`Application token file: ${tokenPath}`)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { loginGeneration++; await server.stop(true); await runtime.close(); process.exit(0) })
