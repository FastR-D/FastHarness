import { constants } from 'node:fs'
import { open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { discovery, type CASConfig } from '../../packages/runtime/src/auth.ts'

export type CloudConnection = Pick<CASConfig, 'issuer' | 'clientId'> & { url: string }
export type CloudLogin = {
  status: 'signed-out' | 'starting' | 'pending' | 'restoring' | 'connected' | 'expired' | 'failed'
  verificationUri?: string
  userCode?: string
  error?: string
  persistent?: boolean
}

type Installation = { issuer: string; id: string; secret: string }
type SavedSession = { connection: CloudConnection; refreshToken: string; installation: Installation }
type SavedState = { session?: SavedSession; revocations: Installation[] }
type Credential = { value: string; expiresAt: number; url: string }
type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; error?: string }
const scope = 'openid profile harness:use'

function trustedUrl(value: string, allowQuery = false) {
  const url = new URL(value)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) ||
    url.username || url.password || (!allowQuery && url.search) || url.hash) throw new Error('不受信任的连接地址')
  return url
}

export function parseCloudConnection(input: CloudConnection): CloudConnection {
  if (typeof input.clientId !== 'string' || !input.clientId.trim()) throw new Error('缺少 FastCAS 客户端 ID')
  return {
    url: trustedUrl(input.url).href.replace(/\/$/, ''),
    issuer: trustedUrl(input.issuer).href.replace(/\/$/, ''),
    clientId: input.clientId,
  }
}

function sameConnection(a: CloudConnection, b: CloudConnection) {
  return a.url === b.url && a.issuer === b.issuer && a.clientId === b.clientId
}

function installationPath(installation: Installation) {
  return new URL('/api/v1/device-installations/' + encodeURIComponent(installation.id), trustedUrl(installation.issuer))
}

function validInstallation(installation: Installation): boolean {
  if (!installation || typeof installation.id !== 'string' || !installation.id ||
    typeof installation.secret !== 'string' || installation.secret.length < 32 ||
    typeof installation.issuer !== 'string') return false
  try { trustedUrl(installation.issuer); return true } catch { return false }
}

function post(url: string | URL, form: Record<string, string>) {
  return fetch(url, { method: 'POST', body: new URLSearchParams(form), redirect: 'error', signal: AbortSignal.timeout(10_000) })
}

function accessToken(result: TokenResponse, config: CloudConnection): Credential {
  if (typeof result.access_token !== 'string' || !result.access_token || typeof result.expires_in !== 'number' ||
    !Number.isFinite(result.expires_in) || result.expires_in <= 0) throw new Error('FastCAS 返回了无效的访问令牌')
  return { value: result.access_token, expiresAt: Date.now() + result.expires_in * 1000, url: config.url }
}

export class CloudSession {
  #file: string
  #state: SavedState = { revocations: [] }
  #credential?: Credential
  #login: CloudLogin = { status: 'signed-out' }
  #generation = 0
  #timer?: ReturnType<typeof setTimeout>
  #revokeTimer?: ReturnType<typeof setTimeout>
  #changes: Promise<unknown> = Promise.resolve()
  #refresh?: Promise<void>
  #refreshDelay = 1_000
  #stopped = false

  constructor(dataDir: string) {
    this.#file = join(dataDir, 'cloud-session.json')
  }

  async load(config: CloudConnection) {
    try {
      const file = await open(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        if (!(await file.stat()).isFile()) throw new Error('Invalid cloud session file')
        await file.chmod(0o600)
        const saved = JSON.parse(await file.readFile('utf8')) as SavedState
        const revocations = saved.revocations.filter(validInstallation)
        const session = saved.session
        if (session) {
          const valid = validInstallation(session.installation) && session.installation.issuer === session.connection.issuer
          if (valid && typeof session.refreshToken === 'string' && session.refreshToken && sameConnection(session.connection, config)) {
            this.#state = { session, revocations }
            this.#login = { status: 'restoring', persistent: true }
            this.#schedule(0)
            this.#scheduleRevocations()
            return
          }
          if (valid) revocations.push(session.installation)
          await this.#save({ revocations })
        } else {
          this.#state = { revocations }
        }
        this.#scheduleRevocations()
      } finally {
        await file.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#login = { status: 'failed', error: '无法读取本机 FastCAS 登录状态，请重新登录。' }
      }
    }
  }

  get login(): CloudLogin {
    if (this.#login.status !== 'connected' || this.#current()) return this.#login
    if (this.#state.session) return { status: 'restoring', persistent: true }
    return { status: 'expired' }
  }

  #current() {
    const value = this.#credential
    return value && value.expiresAt > Date.now() ? value : undefined
  }

  async credential() {
    if (!this.#current() && this.#refresh) await this.#refresh
    return this.#current()
  }

  rejected(credential: Credential) {
    if (credential !== this.#credential) return
    this.#credential = undefined
    if (this.#state.session && !this.#refresh) this.#schedule(0)
  }

  #change<T>(operation: () => Promise<T>) {
    const result = this.#changes.then(operation)
    this.#changes = result.catch(() => {})
    return result
  }

  async #save(state: SavedState) {
    if (!state.session && state.revocations.length === 0) {
      await rm(this.#file, { force: true })
    } else {
      const temporary = this.#file + '.' + crypto.randomUUID()
      try {
        await writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true })
        await rename(temporary, this.#file)
      } finally {
        await rm(temporary, { force: true })
      }
    }
    this.#state = state
  }

  signIn(config: CloudConnection) {
    if (['starting', 'pending', 'restoring', 'connected'].includes(this.login.status)) return
    const generation = ++this.#generation
    this.#login = { status: 'starting' }
    this.#credential = undefined
    void this.#deviceLogin(config, generation).catch(() => {
      if (generation === this.#generation) this.#login = { status: 'failed', error: '无法通过 FastCAS 登录。请检查网络和 AgentHost 权限后重试。' }
    })
  }

  async #deviceLogin(config: CloudConnection, generation: number) {
    const doc = await discovery(config)
    const form = { client_id: config.clientId, scope: scope + ' offline_access' }
    let response = await post(doc.device_authorization_endpoint, form)
    let device = await response.json() as { device_code?: string; user_code?: string; verification_uri?: string; interval?: number; expires_in?: number; error?: string }
    if (!response.ok && device.error === 'invalid_scope' && generation === this.#generation) {
      response = await post(doc.device_authorization_endpoint, { ...form, scope })
      device = await response.json() as typeof device
    }
    if (!response.ok || !device.device_code || !device.user_code || !device.verification_uri ||
      !Number.isFinite(device.expires_in) || device.expires_in! <= 0 ||
      trustedUrl(device.verification_uri, true).origin !== new URL(config.issuer).origin) throw new Error('Invalid device authorization')
    if (generation !== this.#generation) return
    this.#login = { status: 'pending', verificationUri: device.verification_uri, userCode: device.user_code }
    let interval = Math.max(5, Number.isFinite(device.interval) ? device.interval! : 5)
    const deadline = Date.now() + Math.min(device.expires_in!, 900) * 1000
    const poll = { client_id: config.clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code }
    while (generation === this.#generation && Date.now() < deadline) {
      await Bun.sleep(Math.min(interval * 1000, deadline - Date.now()))
      if (generation !== this.#generation || Date.now() >= deadline) break
      const tokenResponse = await post(doc.token_endpoint, poll)
      const result = await tokenResponse.json() as TokenResponse
      if (result.error === 'authorization_pending') continue
      if (result.error === 'slow_down') { interval += 5; continue }
      if (!tokenResponse.ok) throw new Error('Device token exchange failed')
      let installation: Installation | undefined
      let connected = false
      const refreshToken = result.refresh_token
      try {
        if (generation !== this.#generation) return
        const credential = accessToken(result, config)
        const headers = { Authorization: `Bearer ${credential.value}` }
        const probe = await fetch(config.url + '/info', { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) })
        if (!probe.ok || (await probe.json() as { protocolVersion: number }).protocolVersion !== 1) throw new Error('AgentHost rejected this login')
        if (generation !== this.#generation) return
        if (refreshToken) {
          const registered = await fetch(new URL('/api/v1/device-installations', config.issuer), {
            method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ installation_id: crypto.randomUUID() }), redirect: 'error', signal: AbortSignal.timeout(10_000),
          })
          if (!registered.ok) throw new Error('FastCAS installation registration failed')
          const data = await registered.json() as { installation: { id: string }; management_secret: string }
          installation = { issuer: config.issuer, id: data.installation.id, secret: data.management_secret }
          if (!validInstallation(installation)) throw new Error('Invalid FastCAS installation')
        }
        await this.#change(async () => {
          if (generation !== this.#generation) return
          if (installation && refreshToken) {
            await this.#save({ ...this.#state, session: { connection: config, installation, refreshToken } })
          }
          this.#credential = credential
          this.#login = { status: 'connected', persistent: Boolean(installation) }
          this.#refreshDelay = 1_000
          if (installation) this.#scheduleRefresh(credential)
          connected = true
        })
      } finally {
        if (!connected && refreshToken) {
          if (installation && validInstallation(installation)) {
            try {
              await this.#change(async () => this.#save({ ...this.#state, revocations: [...this.#state.revocations, installation!] }))
              this.#scheduleRevocations()
            } catch {
              await this.#revoke(installation).catch(() => {})
            }
          } else if (doc.revocation_endpoint && new URL(doc.revocation_endpoint).origin === new URL(config.issuer).origin) {
            await post(doc.revocation_endpoint, { client_id: config.clientId, token: refreshToken, token_type_hint: 'refresh_token' }).catch(() => {})
          }
        }
      }
      return
    }
    if (generation === this.#generation) this.#login = { status: 'expired' }
  }

  #schedule(delay: number) {
    clearTimeout(this.#timer)
    if (this.#stopped) return
    this.#timer = setTimeout(() => {
      if (this.#refresh || !this.#state.session) return
      const run = this.#renew(this.#state.session, this.#generation)
      this.#refresh = run
      void run.finally(() => { if (this.#refresh === run) this.#refresh = undefined })
    }, delay)
  }

  #scheduleRefresh(credential: Credential) {
    const ttl = credential.expiresAt - Date.now()
    this.#schedule(Math.max(100, ttl - Math.min(30_000, ttl / 5)))
  }

  async #renew(session: SavedSession, generation: number) {
    let rotated: SavedSession | undefined
    try {
      const config = session.connection
      const doc = await discovery(config)
      if (generation !== this.#generation) return
      const response = await post(doc.token_endpoint, { client_id: config.clientId, grant_type: 'refresh_token', refresh_token: session.refreshToken })
      const result = await response.json() as TokenResponse
      if (generation !== this.#generation) return
      if (!response.ok) {
        if (['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope'].includes(result.error ?? '')) {
          await this.#change(async () => {
            if (generation !== this.#generation) return
            await this.#discard()
            this.#credential = undefined
            this.#login = { status: 'expired', error: 'FastCAS 授权已过期或撤销，请重新登录。' }
          })
          return
        }
        throw new Error('FastCAS refresh temporarily unavailable')
      }
      if (result.refresh_token) rotated = { ...session, refreshToken: result.refresh_token }
      await this.#change(async () => {
        if (generation !== this.#generation) return
        if (rotated) await this.#save({ ...this.#state, session: rotated })
        const credential = accessToken(result, config)
        this.#credential = credential
        this.#login = { status: 'connected', persistent: true }
        this.#refreshDelay = 1_000
        this.#scheduleRefresh(credential)
      })
    } catch {
      if (generation !== this.#generation) return
      if (rotated && this.#state.session === session) {
        // Never replay a token already rotated by the issuer, even if the local write failed.
        this.#state = { ...this.#state, session: rotated }
      }
      if (!this.#current()) this.#login = { status: 'restoring', persistent: true, error: '正在重试 FastCAS 续期。' }
      this.#schedule(this.#refreshDelay)
      this.#refreshDelay = Math.min(this.#refreshDelay * 2, 30_000)
    }
  }

  async #discard() {
    const { session, revocations } = this.#state
    await this.#save({ revocations: session ? [...revocations, session.installation] : revocations })
    this.#scheduleRevocations()
  }

  async signOut() {
    await this.#change(async () => {
      ++this.#generation
      clearTimeout(this.#timer)
      this.#credential = undefined
      this.#login = { status: 'signed-out' }
      try {
        await this.#discard()
      } catch (error) {
        if (this.#state.session) {
          this.#login = { status: 'restoring', persistent: true, error: '无法保存退出操作，请重试。' }
          this.#schedule(1_000)
        }
        throw error
      }
    })
  }

  #scheduleRevocations(delay = 0) {
    if (this.#stopped || this.#revokeTimer || this.#state.revocations.length === 0) return
    this.#revokeTimer = setTimeout(() => {
      void this.#syncRevocations().finally(() => {
        this.#revokeTimer = undefined
        this.#scheduleRevocations(30_000)
      })
    }, delay)
  }

  async #revoke(installation: Installation) {
    const response = await fetch(installationPath(installation).href + '/revoke', {
      method: 'POST', headers: { Authorization: `Bearer ${installation.secret}` },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    return response.ok || [401, 403, 404].includes(response.status)
  }

  async #syncRevocations() {
    for (const installation of this.#state.revocations) {
      if (this.#stopped) break
      try {
        if (await this.#revoke(installation)) {
          await this.#change(async () => this.#save({ ...this.#state, revocations: this.#state.revocations.filter(item => item !== installation) }))
        }
      } catch {}
    }
  }

  async close() {
    this.#stopped = true
    clearTimeout(this.#timer)
    clearTimeout(this.#revokeTimer)
    await this.#refresh
    ++this.#generation
    await this.#changes
  }
}
