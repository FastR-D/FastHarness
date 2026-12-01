import { constants } from 'node:fs'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { homedir } from 'node:os'
import { Runtime } from '../../packages/runtime/src/server.ts'
import { loadMachineProfiles } from './local-profiles.ts'
import { ProductBridge, productOrigins, type BridgeProduct } from './product-bridge.ts'
import { equal } from '../../packages/runtime/src/auth.ts'
import { CloudSession, parseCloudConnection, type CloudConnection } from './cloud-connection.ts'
import { McpConfiguration, mcpConfigPath, type CatalogCommand } from '../../packages/runtime/src/mcp.ts'

type ClientAssets = { html: Blob; icon: Blob; bootstrap: Blob; js: Blob; css: Blob }

export async function startClient(assets: ClientAssets, catalogCommand?: CatalogCommand) {
  const html = await assets.html.text()
  const dataDir = resolve(process.env.FASTHARNESS_DATA ?? join(homedir(), '.fastharness'))
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const tokenPath = join(dataDir, 'client-token')
  let token: string
  try {
    await writeFile(tokenPath, crypto.randomUUID() + crypto.randomUUID(), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const tokenFile = await open(tokenPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!(await tokenFile.stat()).isFile()) throw new Error('FastHarness client token must be a regular file')
    await tokenFile.chmod(0o600)
    token = (await tokenFile.readFile('utf8')).trim()
  } finally {
    await tokenFile.close()
  }
  const mcpFile = Bun.file(mcpConfigPath(dataDir))
  const mcp = process.env.FASTHARNESS_MCP_CONFIG || await mcpFile.exists()
    ? McpConfiguration.parse(await mcpFile.json()).plugins
    : []
  const runtime = new Runtime({
    dataDir, mode: 'local', token, mcpPlugins: mcp, catalogCommand,
    privateProviderHistory: process.env.FASTHARNESS_HIDE_PROVIDER_HISTORY !== 'false',
  })
  if (process.env.FASTHARNESS_PROFILES) {
    for (const profile of await Bun.file(process.env.FASTHARNESS_PROFILES).json()) {
      if (!runtime.store.get('profile', profile.id)) await runtime.saveProfile(profile, 0)
    }
  }

  await loadMachineProfiles(runtime, dataDir)

  const productBridge = new ProductBridge(runtime, dataDir)
  await productBridge.load()

  let connection: CloudConnection = {
    url: 'https://agenthost.fastrd.io/api/harness/v1',
    issuer: 'https://cas.fastrd.io',
    clientId: 'fastharness',
  }
  try {
    connection = parseCloudConnection(JSON.parse(await readFile(join(dataDir, 'connection.json'), 'utf8')))
  } catch {}
  const cloud = new CloudSession(dataDir)
  await cloud.load(connection)
  let configuringCloud = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.FASTHARNESS_PORT ?? 4780), maxRequestBodySize: 24_000_000, async fetch(request) {
    const url = new URL(request.url), host = `127.0.0.1:${server.port}`
    if (url.host !== host || request.headers.get('host') !== host) return new Response('Invalid host', { status: 403 })
    const origin = request.headers.get('origin')
    if (url.pathname === '/api/local-bridge') {
      const product = (Object.keys(productOrigins) as BridgeProduct[]).find(id => productOrigins[id] === origin)
      if (!product || !origin) return new Response('Invalid origin', { status: 403 })
      const headers = {
        'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin', 'Cache-Control': 'no-store',
      }
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
      if (request.method === 'GET') return Response.json(productBridge.status(product), { headers })
      if (request.method !== 'POST') return new Response(null, { status: 405, headers })
      if (!request.headers.get('content-type')?.startsWith('application/json') || Number(request.headers.get('content-length') ?? 0) > 1024) {
        return Response.json({ error: '连接请求无效' }, { status: 400, headers })
      }
      try {
        const text = await request.text()
        if (text.length > 1024) throw new Error('连接请求过大')
        const { code } = JSON.parse(text) as { code?: unknown }
        await productBridge.pair(product, code)
        return Response.json(productBridge.status(product), { headers })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : '本机连接失败' }, { status: 400, headers })
      }
    }
    if (origin && origin !== `http://${host}`) return new Response('Invalid origin', { status: 403 })
    if (url.pathname === '/healthz' && request.method === 'GET') return runtime.fetch(request)
    if (url.pathname === '/') {
      const styleNonce = crypto.randomUUID().replaceAll('-', '')
      const csp = `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${styleNonce}'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'`
      return new Response(html.replace('FASTHARNESS_STYLE_NONCE', styleNonce), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' },
      })
    }
    if (url.pathname === '/icon.svg') return new Response(assets.icon, { headers: { 'Content-Type': 'image/svg+xml' } })
    if (url.pathname === '/app.js') return new Response(assets.js, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } })
    if (url.pathname === '/app.css') return new Response(assets.css, { headers: { 'Content-Type': 'text/css; charset=utf-8' } })
    if (url.pathname === '/bootstrap.js') return new Response(assets.bootstrap, { headers: { 'Content-Type': 'text/javascript' } })
    const cookie = request.headers.get('cookie')?.split('; ').find(x => x.startsWith('fastharness='))?.slice(12) ?? ''
    const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    if (url.pathname === '/api/login' && request.method === 'POST') {
      const body = await request.json().catch(() => ({})) as any
      if (!body.token || !equal(String(body.token), token)) return new Response('Unauthorized', { status: 401 })
      return Response.json({ ok: true }, { headers: { 'Set-Cookie': `fastharness=${token}; HttpOnly; SameSite=Strict; Path=/`, 'Cache-Control': 'no-store' } })
    }
    if (!equal(cookie, token) && !equal(bearer, token)) return Response.json({ error: { code: 'AUTH_REQUIRED', message: '请使用终端启动链接登录本机客户端' } }, { status: 401 })
    if (url.pathname === '/api/product-pairings') {
      try {
        if (request.method === 'DELETE') {
          await productBridge.remove(url.searchParams.get('product'))
        } else if (request.method !== 'GET') {
          return new Response(null, { status: 405 })
        }
        return Response.json(productBridge.list(), { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : '无法管理产品连接' }, { status: 400 })
      }
    }
    if (url.pathname === '/api/connection') {
      if (request.method === 'POST') {
        if (configuringCloud) return new Response(null, { status: 409 })
        configuringCloud = true
        try {
          const next = parseCloudConnection(await request.json() as CloudConnection)
          if (next.url !== connection.url || next.issuer !== connection.issuer || next.clientId !== connection.clientId) {
            await cloud.signOut()
            await writeFile(join(dataDir, 'connection.json'), JSON.stringify(next), { mode: 0o600 })
            connection = next
          }
        } finally { configuringCloud = false }
      } else if (request.method !== 'GET') {
        return new Response(null, { status: 405 })
      }
      return Response.json({ connection, login: cloud.login }, { headers: { 'Cache-Control': 'no-store' } })
    }
    if (url.pathname === '/api/connection/login' && request.method === 'POST') {
      if (configuringCloud) return new Response(null, { status: 409 })
      cloud.signIn(connection)
      return Response.json({ ok: true })
    }
    if (url.pathname === '/api/connection/logout' && request.method === 'POST') {
      if (configuringCloud) return new Response(null, { status: 409 })
      await cloud.signOut()
      return Response.json({ ok: true })
    }
    if (url.pathname.startsWith('/api/connections/cloud/v1/')) {
      const credential = await cloud.credential()
      if (!credential) {
        if (cloud.login.status === 'restoring') return Response.json({ error: { code: 'CLOUD_UNAVAILABLE', message: '正在恢复 FastCAS 连接' } }, { status: 503 })
        return Response.json({ error: { code: 'CLOUD_LOGIN_REQUIRED', message: '请先通过 FastCAS 登录云端环境' } }, { status: 401 })
      }
      const path = url.pathname.slice('/api/connections/cloud/v1'.length)
      try {
        const response = await fetch(credential.url + path + url.search, { method: request.method, headers: { Authorization: `Bearer ${credential.value}`, 'Content-Type': 'application/json' }, ...(request.method === 'GET' ? {} : { body: await request.arrayBuffer() }), redirect: 'error', signal: AbortSignal.timeout(30_000) })
        if (response.status === 401) cloud.rejected(credential)
        return response
      } catch { return Response.json({ error: { code: 'CLOUD_UNAVAILABLE', message: '无法连接 AgentHost；任务未切换到本地执行' } }, { status: 502 }) }
    }
    if (url.pathname.startsWith('/api/harness/v1/')) { const headers = new Headers(request.headers); headers.set('authorization', `Bearer ${token}`); return runtime.fetch(new Request(request, { headers })) }
    return new Response('Not found', { status: 404 })
  }, error() { return Response.json({ error: { code: 'CLIENT_ERROR', message: '客户端请求失败，请检查配置' } }, { status: 400 }) } })
  console.log(`FastHarness: ${server.url}${process.env.FASTHARNESS_PRINT_LOGIN_LINK === 'false' ? '' : `#token=${token}`}`)
  console.log(`Application token file: ${tokenPath}`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { productBridge.close(); await server.stop(true); await cloud.close(); await runtime.close(); process.exit(0) })
}
