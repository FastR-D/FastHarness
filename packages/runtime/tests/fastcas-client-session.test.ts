import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CloudSession } from '../../../apps/client/cloud-connection.ts'

async function until(check: () => boolean | Promise<boolean>, timeout = 2_000) {
  const stop = Date.now() + timeout
  while (!await check()) {
    if (Date.now() >= stop) throw new Error('FastCAS client state did not settle')
    await Bun.sleep(20)
  }
}

test('FastCAS restores and rotates local login, retries failed revoke, and honors central revocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fastharness-fastcas-'))
  const path = join(dir, 'cloud-session.json')
  const secret = 'fastcas-installation-management-test-secret'
  let rotation = 0
  let revokeFailed = false
  let refreshUnavailable = true
  let revoked = false
  let checkedAgentHost = false
  let scope = ''
  let expectedRefresh = 'refresh-0'
  const issuer = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const url = new URL(request.url)
    const base = url.origin
    switch (url.pathname) {
      case '/.well-known/openid-configuration':
        return Response.json({
          issuer: base, token_endpoint: base + '/token', device_authorization_endpoint: base + '/device',
          jwks_uri: base + '/jwks', userinfo_endpoint: base + '/userinfo',
        })
      case '/device':
        scope = String((await request.formData()).get('scope'))
        return Response.json({ device_code: 'device', user_code: '123-456', verification_uri: base + '/approve', interval: 5, expires_in: 90 })
      case '/agenthost/info':
        checkedAgentHost = request.headers.get('Authorization') === 'Bearer access-0'
        return Response.json({ protocolVersion: 1 })
      case '/api/v1/device-installations':
        return Response.json({ installation: { id: 'install-1' }, management_secret: secret }, { status: 201 })
      case '/token': {
        const body = await request.formData()
        if (body.get('grant_type') !== 'refresh_token') {
          return Response.json({ access_token: 'access-0', refresh_token: expectedRefresh, expires_in: 60 })
        }
        if (revoked || body.get('refresh_token') !== expectedRefresh) return Response.json({ error: 'invalid_grant' }, { status: 400 })
        if (refreshUnavailable) {
          refreshUnavailable = false
          return new Response(null, { status: 503 })
        }
        expectedRefresh = 'refresh-' + ++rotation
        return Response.json({ access_token: 'access-' + rotation, refresh_token: expectedRefresh, expires_in: rotation === 1 ? 1 : 60 })
      }
      case '/api/v1/device-installations/install-1/revoke':
        if (request.headers.get('Authorization') !== 'Bearer ' + secret) return new Response(null, { status: 403 })
        if (revokeFailed) return new Response(null, { status: 502 })
        revoked = true
        return new Response(null, { status: 204 })
      default:
        return new Response(null, { status: 404 })
    }
  } })
  const config = { url: issuer.url.origin + '/agenthost', issuer: issuer.url.origin, clientId: 'fastharness' }
  let client = new CloudSession(dir)
  try {
    await client.load(config)
    client.signIn(config)
    await until(() => client.login.status === 'connected', 7_000)
    expect(scope.split(' ')).toContain('offline_access')
    expect(checkedAgentHost).toBe(true)
    expect(client.login).toEqual({ status: 'connected', persistent: true })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const saved = await readFile(path, 'utf8')
    expect(saved).toContain('refresh-0')
    expect(saved).not.toContain('access-0')
    await client.close()

    client = new CloudSession(dir)
    await client.load(config)
    await until(() => client.login.status === 'connected')
    expect(rotation).toBe(1)
    expect(await client.credential()).toMatchObject({ value: 'access-1' })
    expect(await readFile(path, 'utf8')).toContain('refresh-1')
    await until(async () => (await client.credential())?.value === 'access-2')
    expect(await readFile(path, 'utf8')).toContain('refresh-2')

    // A rejected AgentHost credential causes an immediate check against FastCAS.
    revoked = true
    revokeFailed = true
    const credential = await client.credential()
    client.rejected(credential!)
    await until(() => client.login.status === 'expired')
    expect(await client.credential()).toBeUndefined()
    expect(await readFile(path, 'utf8')).not.toContain('refresh-2')
    await client.close()

    // A pending revocation survives a restart and is retried without a live session.
    revokeFailed = false
    revoked = false
    client = new CloudSession(dir)
    await client.load(config)
    await until(async () => revoked && !await Bun.file(path).exists())
    expect(client.login.status).toBe('signed-out')
  } finally {
    await client.close()
    await issuer.stop(true)
    await rm(dir, { force: true, recursive: true })
  }
}, 12_000)
