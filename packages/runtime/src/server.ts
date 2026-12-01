import {ContainerExecutor,type ContainerConfiguration} from './isolation.ts'
import { mkdir, realpath, writeFile, rm } from 'node:fs/promises'
import { resolve, relative, join, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { CreateSession, StartRun, ProfileInput, ReasoningEffort, publicProfile, HarnessError, LOCAL_DEFAULT_MODEL, VERSION, type Principal, type ProfileConfig, type HarnessEvent, type Run } from '@fastrd/harness-protocol'
import { Store, type StoredSession, type StoredRun } from './store.ts'
import { execute, type Execute } from './providers.ts'
import { authenticator, type CASConfig } from './auth.ts'
import { snapshot, importFiles } from '../../files/src/index.ts'
import { matchesMcp, mcpBearerToken, type CatalogCommand, type McpPlugin } from './mcp.ts'
import { providerHistoryHome } from './provider-history.ts'

export interface RuntimeOptions { dataDir: string; token: string; mode: 'local' | 'cloud'; maxConcurrentRuns?: number; cas?: CASConfig; container?: ContainerConfiguration; mcpPlugins?: McpPlugin[]; catalogCommand?: CatalogCommand; privateProviderHistory?: boolean; execute?: Execute; authenticate?: (r: Request) => Promise<Principal> }
export class Runtime {
  private container?: ContainerExecutor
  readonly store: Store
  private authenticate: (r: Request) => Promise<Principal>
  private synchronizing = new Set<string>()
  private active = new Map<string, { controller: AbortController; done: Promise<void>; approvals: Map<string, (decision: 'accept' | 'decline') => void> }>()
  constructor(readonly options: RuntimeOptions) {
    if (options.token.length < 32) throw new Error('Runtime token must contain at least 32 characters')
    if (options.maxConcurrentRuns !== undefined && (!Number.isInteger(options.maxConcurrentRuns) || options.maxConcurrentRuns < 1 || options.maxConcurrentRuns > 32)) throw new Error('Runtime concurrency must be between 1 and 32')
    if(options.mode==='cloud'&&options.container)this.container=new ContainerExecutor(options.dataDir,options.container)
    this.store = new Store(join(options.dataDir, 'harness.sqlite'))
    this.authenticate = options.authenticate ?? authenticator(options)
  }
  profile(id: string, principal: Principal, app?: string): ProfileConfig {
    const p = this.store.get<ProfileConfig>('profile', id)
    const allowed = p && (principal.pairedApp
      ? p.apps.includes(principal.pairedApp) && (!app || app === principal.pairedApp) && p.subjects.includes('local')
      : (principal.admin || p.subjects.includes(principal.subject)) && (!app || p.apps.includes(app as any)))
    if (!p || !allowed) throw new HarnessError(403, 'PROFILE_DENIED', 'This profile is not available to this user/application')
    return p
  }
  session(id: string, principal: Principal): StoredSession {
    const s = this.store.get<StoredSession>('session', id)
    if (!s || s.subject !== principal.subject) throw new HarnessError(404, 'SESSION_NOT_FOUND', 'Session not found in this environment')
    this.profile(s.profileId, principal, s.app); return s
  }
  run(id: string, principal: Principal): StoredRun {
    const run = this.store.get<StoredRun>('run', id)
    if (!run) throw new HarnessError(404, 'RUN_NOT_FOUND', 'Run not found')
    this.session(run.sessionId, principal); return run
  }
  private publicSession(s: StoredSession) { const { subject, workspace, providerId, providerHistoryHome, ...view } = s; return view }
  private publicRun(r: StoredRun): Run { const { fingerprint, ...view } = r; return view }
  private plugins(profile: ProfileConfig, session?: StoredSession) {
    return this.options.mode === 'local' ? (this.options.mcpPlugins ?? []).filter(plugin => matchesMcp(plugin, profile, session)) : []
  }
  private profileView(profile: ProfileConfig, session?: StoredSession) {
    const allowedReasoningEfforts = profile.allowedReasoningEfforts ?? (this.options.mode === 'local' ? [...ReasoningEffort.options] : [])
    const view = publicProfile({ ...profile, allowedReasoningEfforts })
    return { ...view, capabilities: { ...view.capabilities, mcp: this.plugins(profile, session).length > 0 } }
  }
  async saveProfile(value: unknown, expectedVersion?: number) {
    const parsed = ProfileInput.parse(value), old = this.store.get<ProfileConfig>('profile', parsed.id)
    if (old && !Object.prototype.hasOwnProperty.call(value, 'env')) parsed.env = old.env
    if (this.options.mode === 'cloud' && parsed.model === LOCAL_DEFAULT_MODEL) throw new HarnessError(400, 'INVALID_MODEL', 'Cloud profiles require a configured model')
    if (parsed.allowedReasoningEfforts && new Set(parsed.allowedReasoningEfforts).size !== parsed.allowedReasoningEfforts.length) {
      throw new HarnessError(400, 'INVALID_REASONING_EFFORT', 'Reasoning effort levels must be unique')
    }
    if (expectedVersion !== undefined && (old?.version ?? 0) !== expectedVersion) throw new HarnessError(409, 'VERSION_CONFLICT', 'Profile changed; reload before saving')
    if (old && this.store.all<StoredSession>('session').some(session => session.profileId === old.id) && (old.provider !== parsed.provider || old.workspaceRoot !== parsed.workspaceRoot || old.policy !== parsed.policy)) throw new HarnessError(409, 'PROFILE_IN_USE', 'Create a new profile to change provider, workspace root, or policy after sessions exist')
    if (parsed.provider === 'claude' && (parsed.policy !== 'review' || Object.keys(parsed.skills).length)) throw new HarnessError(400, 'CAPABILITY_UNSUPPORTED', 'Claude profiles currently support review without skills')
    if (!isAbsolute(parsed.workspaceRoot)) throw new HarnessError(400, 'INVALID_WORKSPACE', 'workspaceRoot must be absolute')
    await mkdir(parsed.workspaceRoot, { recursive: true, mode: 0o700 })
    const profile = { ...parsed, workspaceRoot: await realpath(parsed.workspaceRoot), version: (old?.version ?? 0) + 1 }
    if ((this.store.get<ProfileConfig>('profile', parsed.id)?.version ?? 0) !== (old?.version ?? 0)) throw new HarnessError(409, 'VERSION_CONFLICT', 'Profile changed while saving')
    this.store.put('profile', profile); return this.profileView(profile)
  }
  fetch(request: Request): Promise<Response> {
    return this.handleRequest(request)
  }

  pairedRequest(app: 'fastppt' | 'fastfigure' | 'fastwrite', account: string, method: string, path: string, body: unknown): Promise<Response> {
    const id = '[a-zA-Z0-9_-]{1,128}'
    const routes: Record<string, RegExp> = {
      GET: new RegExp(`^(?:info|profiles|sessions(?:/${id}(?:/files)?)?|runs/${id}(?:/events(?:\\?after=\\d+&wait=\\d+)?|/artifacts/${id})?)$`),
      POST: new RegExp(`^(?:sessions|sessions/${id}/runs|runs/${id}/(?:cancel|approvals/${id}))$`),
      PUT: new RegExp(`^sessions/${id}/files$`),
    }
    if (this.options.mode !== 'local' || !Object.hasOwn(routes, method) || typeof path !== 'string' || !routes[method]?.test(path)) {
      return Promise.resolve(Response.json({ error: { code: 'BRIDGE_ROUTE_DENIED', message: 'Unsupported product bridge request' } }, { status: 403 }))
    }
    const subject = 'product:' + app + ':' + account
    const request = new Request('http://127.0.0.1/api/harness/v1/' + path, {
      method, ...(method !== 'GET' && body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    return this.handleRequest(request, { subject, admin: false, local: false, pairedApp: app })
  }

  private async handleRequest(request: Request, paired?: Principal): Promise<Response> {
    try {
      if (new URL(request.url).pathname === '/healthz' && request.method === 'GET') {
        let ready = this.options.mode === 'local'
        if (this.container) try { await this.container.ready(); ready = true } catch { /* Return no host diagnostics. */ }
        return Response.json({ ok: ready }, { status: ready ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
      }
      const principal = paired ?? await this.authenticate(request)
      const url = new URL(request.url), path = url.pathname.replace(/^\/api\/harness\/v1/, '').split('/').filter(Boolean)
      if(this.options.mode==='cloud'&&principal.subject==='local'&&!['info','profiles','configuration'].includes(path[0]))throw new HarnessError(403,'USER_IDENTITY_REQUIRED','Management credentials cannot execute user tasks')
      if(this.options.mode==='cloud'&&['sessions','runs'].includes(path[0])&&this.container)await this.container.ensureRecovered()
      const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
      if (request.method !== 'GET' && request.headers.get('origin') && request.headers.get('origin') !== url.origin) throw new HarnessError(403, 'ORIGIN_DENIED', 'Cross-origin mutation denied')
      const body = async () => {
        if (Number(request.headers.get('content-length') ?? 0) > 24_000_000) throw new HarnessError(413, 'BODY_TOO_LARGE', 'Request exceeds 24 MB')
        const reader = request.body?.getReader(); let size = 0; const chunks: Uint8Array[] = []
        if (!reader) return {}
        for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > 24_000_000) { await reader.cancel(); throw new HarnessError(413, 'BODY_TOO_LARGE', 'Request exceeds 24 MB') }; chunks.push(value) }
        try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HarnessError(400, 'INVALID_JSON', 'Invalid JSON') }
      }
      if (path.join('/') === 'info' && request.method === 'GET') {
        let available=this.options.mode==='local'
        if(this.container)try{await this.container.ready();available=true}catch{/* Missing engine/image is reported without host details. */}
        return json({protocolVersion:VERSION,mode:this.options.mode,subject:principal.subject,execution:{available,isolation:this.options.mode==='local'?'local':this.container?'container':'unavailable'}})
      }
      if (path.join('/') === 'configuration/profiles') {
        if (!principal.admin) throw new HarnessError(403, 'ADMIN_REQUIRED', 'Profile configuration requires administrator access')
        if (request.method === 'GET') return json(this.store.profiles().map(({ env, ...profile }) => ({ ...profile, hasSecrets: Object.keys(env).length > 0 })))
        if (request.method === 'PUT') {
          const input = await body()
          if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) throw new HarnessError(400, 'VERSION_REQUIRED', 'Configuration writes require expectedVersion')
          return json(await this.saveProfile(input.profile, input.expectedVersion))
        }
      }
      if (path[0] === 'profiles' && path.length === 1) {
        if (request.method === 'GET') return json(this.store.profiles().filter(p => principal.pairedApp
          ? p.apps.includes(principal.pairedApp) && p.subjects.includes('local')
          : principal.admin || p.subjects.includes(principal.subject)).map(profile => this.profileView(profile)))
        if (request.method === 'PUT') {
          if (!principal.admin) throw new HarnessError(403, 'ADMIN_REQUIRED', 'Profiles are managed by the environment administrator')
          const input = await body(); return json(await this.saveProfile(input.profile, input.expectedVersion))
        }
      }
      if (path[0] === 'sessions' && path.length === 1) {
        if (request.method === 'GET') return json(this.store.all<StoredSession>('session').filter(s => s.subject === principal.subject).filter(s => { try { this.profile(s.profileId, principal, s.app); return true } catch { return false } }).map(s => this.publicSession(s)))
        if (request.method === 'POST') {
          const input = CreateSession.parse(await body()), p = this.profile(input.profileId, principal, input.app)
          if (input.reasoningEffort && !this.profileView(p).allowedReasoningEfforts?.includes(input.reasoningEffort)) {
            throw new HarnessError(403, 'REASONING_EFFORT_DENIED', 'The selected profile does not allow this reasoning effort')
          }
          if (input.app === 'fastfigure' && p.policy !== 'review') throw new HarnessError(403, 'POLICY_DENIED', 'FastFigure requires a review profile without tools')
          if (input.workspace && !principal.local) throw new HarnessError(400, 'REMOTE_PATH_DENIED', 'Cloud workspaces are allocated by the server; client paths cannot be forwarded')
          const project = createHash('sha256').update(JSON.stringify([principal.subject, input.app, input.projectId])).digest('hex')
          let workspace = input.workspace ? await realpath(input.workspace) : join(p.workspaceRoot, project)
          const rel = relative(p.workspaceRoot, workspace)
          if (rel.startsWith('..') || isAbsolute(rel)) throw new HarnessError(403, 'WORKSPACE_DENIED', 'Workspace is outside the configured root')
          await mkdir(workspace, { recursive: true, mode: 0o700 }); workspace = await realpath(workspace)
          if (relative(p.workspaceRoot, workspace).startsWith('..')) throw new HarnessError(403, 'WORKSPACE_DENIED', 'Workspace symlink escapes configured root')
          const now = new Date().toISOString(), session: StoredSession = { id: crypto.randomUUID(), app: input.app, projectId: input.projectId, profileId: p.id, ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}), title: input.title, subject: principal.subject, workspace, createdAt: now, updatedAt: now }
          this.store.put('session', session); return json(this.publicSession(session), 201)
        }
      }
      if (path[0] === 'sessions' && path.length >= 2) {
        const session = this.session(path[1], principal)
        if (path.length === 3 && path[2] === 'files') {
          if(this.options.mode==='cloud'&&!this.container)throw new HarnessError(503,'ISOLATION_UNAVAILABLE','Cloud file access requires runner recovery')
          if (this.profile(session.profileId, principal, session.app).policy !== 'workspace') throw new HarnessError(403, 'POLICY_DENIED', 'File synchronization requires a workspace profile')
          if (this.store.all<StoredRun>('run').some(r => r.status === 'running' && this.store.get<StoredSession>('session', r.sessionId)?.workspace === session.workspace)) throw new HarnessError(409, 'WORKSPACE_BUSY', 'Wait for workspace runs to finish before synchronizing')
          if (this.synchronizing.has(session.workspace)) throw new HarnessError(409, 'WORKSPACE_BUSY', 'Workspace synchronization is in progress')
          this.synchronizing.add(session.workspace)
          try {
            if (request.method === 'GET') return json(await snapshot(session.workspace))
            if (request.method === 'PUT') return json(await importFiles(session.workspace, await body()))
          } finally { this.synchronizing.delete(session.workspace) }
        }
        if (path.length === 2 && request.method === 'GET') return json({ session: this.publicSession(session), runs: this.store.all<StoredRun>('run').filter(r => r.sessionId === session.id).map(r => this.publicRun(r)).reverse() })
        if (path.length === 3 && path[2] === 'runs' && request.method === 'POST') {
          const input = StartRun.parse(await body()), configured = this.profile(session.profileId, principal, session.app)
          if (session.reasoningEffort && !this.profileView(configured).allowedReasoningEfforts?.includes(session.reasoningEffort)) {
            throw new HarnessError(409, 'REASONING_EFFORT_DENIED', 'The profile changed. Start a new session to select another reasoning effort')
          }
          const p = session.reasoningEffort ? { ...configured, reasoningEffort: session.reasoningEffort } : configured
          if(this.options.mode==='cloud'){if(!this.container)throw new HarnessError(503,'ISOLATION_UNAVAILABLE','Cloud execution requires a configured isolated runner');this.container.validate(p);await this.container.ready()}
          if (input.skills.some(id => !p.skills[id]) || input.skills.length && p.provider !== 'codex') throw new HarnessError(400, 'SKILL_UNAVAILABLE', 'Requested skill is not registered on this environment')
          if (input.task === 'image' && !publicProfile(p).capabilities.imageGeneration) throw new HarnessError(400, 'CAPABILITY_UNSUPPORTED', 'This profile does not support image generation')
          const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex')
          const existing = this.store.all<StoredRun>('run').find(r => r.sessionId === session.id && r.requestId === input.requestId)
          if (existing) {
            if (existing.fingerprint !== fingerprint) throw new HarnessError(409, 'IDEMPOTENCY_CONFLICT', 'requestId was used for different input')
            return json(this.publicRun(existing))
          }
          if (this.synchronizing.has(session.workspace)) throw new HarnessError(409, 'WORKSPACE_BUSY', 'Wait for workspace synchronization')
          const active = this.store.all<StoredRun>('run').filter(r => r.status === 'running')
          if (active.length >= (this.options.maxConcurrentRuns ?? 32)) throw new HarnessError(429, 'RUN_LIMIT', 'Runtime concurrency limit reached')
          if (active.some(r => r.sessionId === session.id || p.policy === 'workspace' && this.store.get<StoredSession>('session', r.sessionId)?.workspace === session.workspace)) throw new HarnessError(409, 'SESSION_BUSY', 'A turn is already running in this workspace')
          if (active.filter(r => r.profile.id === p.id).length >= p.maxConcurrentRuns) throw new HarnessError(429, 'RUN_LIMIT', 'Profile concurrency limit reached')
          const run: StoredRun = { id: crypto.randomUUID(), sessionId: session.id, requestId: input.requestId, fingerprint, content: input.content, output: '', status: 'running', profile: this.profileView(p, session), createdAt: new Date().toISOString() }
          this.store.db.transaction(() => { this.store.put('run', run); this.store.event(run, 'run.started', { profile: run.profile }) })()
          const controller = new AbortController(), approvals = new Map<string, (decision: 'accept' | 'decline') => void>()
          const done = this.executeRun(session, run, p, input, controller, approvals)
          this.active.set(run.id, { controller, done, approvals })
          void done.finally(() => this.active.delete(run.id)).catch(() => {})
          return json(this.publicRun(run), 201)
        }
      }
      if (path[0] === 'runs' && path.length >= 2) {
        let run = this.run(path[1], principal)
        if (path.length === 2 && request.method === 'GET') return json(this.publicRun(run))
        if (path.length === 4 && path[2] === 'artifacts' && request.method === 'GET') {
          const artifact = this.store.get<any>('artifact', path[3]); if (!artifact || artifact.runId !== run.id) throw new HarnessError(404, 'ARTIFACT_NOT_FOUND', 'Artifact not found'); return json(artifact.data)
        }
        if (path.length === 3 && path[2] === 'events' && request.method === 'GET') {
          const after = Number(url.searchParams.get('after') ?? 0), wait = Math.min(1000, Number(url.searchParams.get('wait') ?? 0))
          if (!Number.isSafeInteger(after) || after < 0 || !Number.isFinite(wait) || wait < 0) throw new HarnessError(400, 'INVALID_CURSOR', 'Invalid event cursor')
          let events = this.store.events(run.id, after)
          if (!events.length && run.status === 'running' && wait) { await Bun.sleep(wait); run = this.run(run.id, principal); events = this.store.events(run.id, after) }
          return json({ events, terminal: run.status !== 'running' && events.length < 500 })
        }
        if (path.length === 3 && path[2] === 'cancel' && request.method === 'POST') {
          const active = this.active.get(run.id); active?.controller.abort(); await active?.done; return json(this.publicRun(this.run(run.id, principal)))
        }
        if (path.length === 4 && path[2] === 'approvals' && request.method === 'POST') {
          const { decision } = await body()
          if (!['accept', 'decline'].includes(decision)) throw new HarnessError(400, 'INVALID_DECISION', 'Expected accept or decline')
          const active = this.active.get(run.id), answer = active?.approvals.get(path[3])
          if (!answer) throw new HarnessError(409, 'APPROVAL_EXPIRED', 'Approval is no longer pending')
          active!.approvals.delete(path[3]); answer(decision); return json({ ok: true })
        }
      }
      throw new HarnessError(404, 'NOT_FOUND', 'Unknown Harness v1 endpoint')
    } catch (error: any) {
      const status = error instanceof HarnessError ? error.status : error.name === 'ZodError' ? 400 : 500
      return Response.json({ error: { code: error.code ?? (status === 400 ? 'INVALID_INPUT' : 'INTERNAL_ERROR'), message: status === 500 ? 'Harness operation failed; check server configuration' : error.message } }, { status, headers: { 'Cache-Control': 'no-store' } })
    }
  }
  private async executeRun(session: StoredSession, run: StoredRun, profile: ProfileConfig, input: ReturnType<typeof StartRun.parse>, controller: AbortController, approvals: Map<string, (d: 'accept' | 'decline') => void>) {
    const imageDir = join(this.options.dataDir, 'inputs', run.id)
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, profile.timeoutMs)
    const mcp = input.task === 'text' ? this.plugins(profile, session) : []
    const historyHome = this.options.mode === 'local'
      ? session.providerHistoryHome ?? (!session.providerId && this.options.privateProviderHistory ? providerHistoryHome(this.options.dataDir, profile) : undefined)
      : undefined
    const secrets = [...Object.values(profile.env), ...mcp.map(plugin => mcpBearerToken(plugin, profile))]
      .filter((value): value is string => Boolean(value && value.length >= 8))
    const redact = (text: string) => secrets.reduce((s, value) => s.replaceAll(value, '[REDACTED]'), text)
    const safeData = (value: any): any => typeof value === 'string' ? redact(value) : Array.isArray(value) ? value.map(safeData) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safeData(item)])) : value
    try {
      await mkdir(imageDir, { recursive: true, mode: 0o700 })
      const images = []
      for (const [i, image] of input.images.entries()) {
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(image.base64) || image.base64.length % 4 !== 0) throw new Error('Invalid image encoding')
        const bytes = Buffer.from(image.base64, 'base64')
        if (bytes.length > 10_000_000 || bytes.length === 0) throw new Error('Image exceeds size limit')
        const path = join(imageDir, String(i)); await writeFile(path, bytes, { mode: 0o600 }); images.push({ ...image, path: resolve(path) })
      }
      const output = await (this.options.mode==='cloud' ? this.container!.execute : this.options.execute ?? execute)({ task: input.task, artifact: data => { const id = crypto.randomUUID(); this.store.put('artifact', { id, runId: run.id, data } as any); this.store.event(run, 'artifact.created', { artifactId: id, mediaType: data.mediaType }) }, session, profile, content: input.content, images, skills: input.skills, signal: controller.signal,
        mcp,
        catalogCommand: this.options.catalogCommand,
        ...(historyHome ? { historyHome } : {}),
        bind: providerId => {
          session.providerId = providerId
          if (historyHome) session.providerHistoryHome = historyHome
          this.store.put('session', session)
        },
        emit: (type, data) => {
          if (controller.signal.aborted) return
          const safe = safeData(data)
          if (type === 'assistant.delta') { run.output += String(safe.text ?? ''); if (run.output.length > 8_000_000) { controller.abort(); throw new Error('Output budget exceeded') } }
          this.store.db.transaction(() => { this.store.event(run, type, safe); this.store.put('run', run) })()
        },
        approval: (id, answer) => approvals.set(id, answer),
      })
      controller.signal.throwIfAborted(); if (output.length > 8_000_000) throw new Error('Output budget exceeded'); run.output = redact(output); run.status = 'completed'
    } catch (error: any) {
      run.status = controller.signal.aborted && !timedOut ? 'cancelled' : 'failed'
      run.error = timedOut ? 'Run timed out' : redact(error.message ?? 'Provider failed')
    } finally {
      clearTimeout(timer); approvals.clear(); session.updatedAt = new Date().toISOString()
      this.store.db.transaction(() => { this.store.put('session', session); this.store.put('run', run); this.store.event(run, `run.${run.status}` as HarnessEvent['type'], { output: run.output, ...(run.error ? { error: run.error } : {}) }) })()
      await rm(imageDir, { recursive: true, force: true }).catch(() => {})
    }
  }
  async close() { for (const active of this.active.values()) active.controller.abort(); await Promise.all([...this.active.values()].map(a => a.done)); this.store.close(); this.container?.close() }
}
