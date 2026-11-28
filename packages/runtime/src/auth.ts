import { createRemoteJWKSet, jwtVerify } from 'jose'
import { timingSafeEqual } from 'node:crypto'
import { HarnessError, type Principal } from '@fastrd/harness-protocol'

export function equal(a: string, b: string) { return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)) }
export interface CASConfig { issuer: string; clientId: string; clientIds?: string[]; scope?: string }
export async function discovery(config: CASConfig) {
  const issuer = new URL(config.issuer)
  if (issuer.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname)) throw new Error('FastCAS requires HTTPS')
  const response = await fetch(config.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(10_000), redirect: 'error' })
  if (!response.ok) throw new Error('FastCAS discovery failed')
  const doc = await response.json() as Record<string, string>
  if (doc.issuer !== config.issuer) throw new Error('FastCAS issuer mismatch')
  for (const name of ['jwks_uri', 'userinfo_endpoint', 'token_endpoint', 'device_authorization_endpoint']) {
    if (!doc[name] || new URL(doc[name]).origin !== issuer.origin) throw new Error(`Untrusted FastCAS ${name}`)
  }
  return doc
}
export function authenticator(options: { mode: 'local' | 'cloud'; token: string; cas?: CASConfig }) {
  let metadata: Promise<Awaited<ReturnType<typeof discovery>>> | undefined
  let keys: ReturnType<typeof createRemoteJWKSet> | undefined
  return async (request: Request): Promise<Principal> => {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
    if (token && equal(token, options.token)) return { subject: 'local', admin: true, local: options.mode === 'local' }
    if (!token || options.mode !== 'cloud' || !options.cas) throw new HarnessError(401, 'AUTH_REQUIRED', 'Sign in to this Harness environment')
    const config = options.cas
    try {
      const doc = await (metadata ??= discovery(config).catch(e => { metadata = undefined; throw e }))
      keys ??= createRemoteJWKSet(new URL(doc.jwks_uri), { timeoutDuration: 10_000 })
      const { payload } = await jwtVerify(token, keys, { issuer: config.issuer, audience: config.clientIds?.length ? config.clientIds : config.clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat'], clockTolerance: 5 })
      if (payload.token_use !== 'access' || !payload.sub || typeof payload.scope !== 'string' || !payload.scope.split(' ').includes(config.scope ?? 'harness:use')) throw new Error('Wrong token type or scope')
      // FastCAS device grants are short-lived and revocable. Check central state on EVERY request.
      const response = await fetch(doc.userinfo_endpoint, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000), redirect: 'error' })
      if (!response.ok || (await response.json() as { sub?: string }).sub !== payload.sub) throw new Error('Revoked identity')
      return { subject: `${config.issuer}|${payload.sub}`, admin: false, local: false }
    } catch { throw new HarnessError(401, 'CAS_AUTH_FAILED', 'FastCAS login expired, revoked, or unavailable') }
  }
}
