import { test, expect } from 'bun:test'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { authenticator } from '../src/auth.ts'

test('FastCAS requires signature, issuer, audience, access type, scope and live userinfo', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256'), jwk = await exportJWK(publicKey)
  let active = true
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request): Response {
    const issuer = server.url.origin, path = new URL(request.url).pathname
    if (path === '/.well-known/openid-configuration') return Response.json({ issuer, jwks_uri: issuer + '/jwks', userinfo_endpoint: issuer + '/userinfo', token_endpoint: issuer + '/token', device_authorization_endpoint: issuer + '/device' })
    if (path === '/jwks') return Response.json({ keys: [{ ...jwk, kid: 'test', alg: 'RS256', use: 'sig' }] })
    if (path === '/userinfo') return active ? Response.json({ sub: 'alice' }) : new Response('', { status: 401 })
    return new Response('', { status: 404 })
  } })
  const auth = authenticator({ mode: 'cloud', token: 'x'.repeat(40), cas: { issuer: server.url.origin, clientId: 'fastharness' } })
  const sign = (payload = { token_use: 'access', scope: 'openid harness:use' }, audience = 'fastharness') => new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(server.url.origin).setAudience(audience).setSubject('alice').setIssuedAt().setExpirationTime('5m').sign(privateKey)
  const request = (token: string) => new Request('https://host/api/harness/v1/profiles', { headers: { Authorization: 'Bearer ' + token } })
  try {
    const token = await sign()
    expect((await auth(request(token))).subject).toBe(server.url.origin + '|alice')
    await expect(auth(request(await sign(undefined, 'another-app')))).rejects.toMatchObject({ status: 401 })
    await expect(auth(request(await sign({ token_use: 'id', scope: 'openid harness:use' })))).rejects.toMatchObject({ status: 401 })
    await expect(auth(request(await sign({ token_use: 'access', scope: 'openid' })))).rejects.toMatchObject({ status: 401 })
    active = false; await expect(auth(request(token))).rejects.toMatchObject({ status: 401 })
  } finally { await server.stop(true) }
})
