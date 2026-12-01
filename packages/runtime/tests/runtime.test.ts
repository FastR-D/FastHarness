import { test, expect, afterEach } from 'bun:test'
import { mkdtemp, rm, writeFile, symlink, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runtime } from '../src/server.ts'
import { HarnessClient } from '../../client/src/index.ts'
import type { Execute } from '../src/providers.ts'
import { McpConfiguration, type McpPlugin } from '../src/mcp.ts'
import { snapshot, importFiles, hash } from '../../files/src/index.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function setup(execute: Execute = async input => { input.emit('assistant.delta', { text: '你好' }); return '你好' }, maxConcurrentRuns?: number, mcpPlugins?: McpPlugin[]) {
  const dir = await mkdtemp(join(tmpdir(), 'fastharness-test-'))
  const token = 'a'.repeat(40)
  const runtime = new Runtime({ dataDir: dir, token, mode: 'local', execute, maxConcurrentRuns, mcpPlugins, authenticate: async request => ({ subject: request.headers.get('authorization')?.slice(7) ?? 'alice', admin: request.headers.get('authorization') === 'Bearer admin', local: request.headers.get('authorization') === 'Bearer admin' }) })
  await runtime.saveProfile({ id: 'codex', name: 'Test', provider: 'codex', model: 'fixture', policy: 'review', workspaceRoot: join(dir, 'workspace'), apps: ['fastharness','fastppt','fastwrite','fastfigure'], subjects: ['alice','bob'], env: { API_KEY: 'not-a-real-provider-secret' } })
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: request => runtime.fetch(request) })
  cleanup.push(async () => { await server.stop(true); await runtime.close(); await rm(dir, { recursive: true, force: true }) })
  const client = (subject = 'alice') => new HarnessClient({ url: `${server.url}api/harness/v1`, token: () => subject })
  const session = await client().createSession({ app: 'fastwrite', projectId: 'paper', profileId: 'codex' })
  return { runtime, client, session, server, dir }
}
test('provider history remains private for bound sessions after the preference changes', async () => {
  const homes: (string | undefined)[] = []
  const { client, runtime, session, dir } = await setup(async input => {
    homes.push(input.historyHome)
    input.bind(input.session.providerId ?? 'native-session')
    return 'ok'
  })
  async function turn(sessionId: string) {
    const run = await client().start(sessionId, { content: 'test' })
    await Array.fromAsync(client().events(run.id))
  }
  await turn(session.id)
  runtime.options.privateProviderHistory = true
  const hidden = await client().createSession({ app: 'fastwrite', projectId: 'paper', profileId: 'codex' })
  await turn(hidden.id)
  await turn(session.id)
  runtime.options.privateProviderHistory = false
  await turn(hidden.id)
  expect(homes).toEqual([undefined, join(dir, 'providers', 'codex'), undefined, join(dir, 'providers', 'codex')])
  expect((await client().session(hidden.id)).session).not.toHaveProperty('providerHistoryHome')
})
test('MCP reaches only the configured app, profile, project and task', async () => {
  const plugin = { id: 'papers', transport: 'http', url: 'https://papers.example.test/mcp', apps: ['fastwrite'], profiles: ['codex'], projectId: 'paper', tools: ['search'] }
  const { client, runtime, session } = await setup(async input => JSON.stringify(input.mcp?.map(plugin => plugin.id)),
    undefined, McpConfiguration.parse({ plugins: [plugin] }).plugins)
  const { version, ...profile } = runtime.store.profiles()[0]!
  await runtime.saveProfile({ ...profile, imageGeneration: true }, version)
  const otherApp = await client().createSession({ app: 'fastfigure', projectId: 'paper', profileId: 'codex' })
  const otherProject = await client().createSession({ app: 'fastwrite', projectId: 'other', profileId: 'codex' })
  for (const [target, task, expected] of [
    [session, 'text', ['papers']], [session, 'image', []], [otherApp, 'text', []], [otherProject, 'text', []],
  ] as const) {
    const run = await client().start(target.id, { task, content: 'test' })
    const final = (await Array.fromAsync(client().events(run.id))).at(-1)
    expect(JSON.parse(String(final?.data.output))).toEqual(expected)
  }
  expect(JSON.stringify(await client().profiles())).not.toContain(plugin.url)
  expect(McpConfiguration.safeParse({ plugins: [{ ...plugin, url: 'http://papers.example.test/mcp' }] }).success).toBe(false)
})
test('durable ordered events, idempotency and frozen secret-free profile', async () => {
  let count = 0
  const { runtime, client, session } = await setup(async input => { count++; input.emit('assistant.delta', { text: 'not-a-real-provider-secret' }); return 'result' })
  const run = await client().start(session.id, { requestId: 'same-request', content: 'hello' })
  const events = await Array.fromAsync(client().events(run.id))
  expect(events.map(e => e.type)).toEqual(['run.started','assistant.delta','run.completed'])
  expect(events[1].data.text).toBe('[REDACTED]')
  const repeated = await client().start(session.id, { requestId: 'same-request', content: 'hello' })
  expect(repeated.id).toBe(run.id); expect(count).toBe(1)
  await expect(client().start(session.id, { requestId: 'same-request', content: 'different' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
  const p = runtime.store.profiles()[0]
  await runtime.saveProfile({ ...Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'version')), model: 'next' }, 1)
  expect((await client().run(run.id)).profile.model).toBe('fixture')
  expect(JSON.stringify(await client().profiles())).not.toContain('secret')
  const rest = await Array.fromAsync(client().events(run.id, { after: events[1].sequence }))
  expect(rest.map(e => e.type)).toEqual(['run.completed'])
})
test('ownership, profile ACLs, cloud filesystem and model overrides fail closed', async () => {
  const { client, session, server } = await setup()
  await expect(client('bob').session(session.id)).rejects.toMatchObject({ status: 404 })
  expect(await client('bob').sessions()).toEqual([])
  await expect(client('mallory').createSession({ app: 'fastwrite', projectId: 'p', profileId: 'codex' })).rejects.toMatchObject({ status: 403 })
  await expect(client().createSession({ app: 'fastwrite', projectId: 'p', profileId: 'codex', workspace: '/tmp' })).rejects.toMatchObject({ code: 'REMOTE_PATH_DENIED' })
  const response = await fetch(`${server.url}api/harness/v1/sessions/${session.id}/runs`, { method: 'POST', headers: { Authorization: 'Bearer alice' }, body: JSON.stringify({ requestId: 'r', content: 'test', model: 'bypass', env: {} }) })
  expect(response.status).toBe(400)
})
test('cancel waits for provider cleanup and releases session slot', async () => {
  let cleaned = false
  const { client, session } = await setup(async input => { await new Promise<void>(resolve => { if (input.signal.aborted) resolve(); else input.signal.addEventListener('abort', () => resolve(), { once: true }) }); await Bun.sleep(20); cleaned = true; input.signal.throwIfAborted(); return '' })
  const run = await client().start(session.id, { content: 'wait' })
  await expect(client().start(session.id, { content: 'busy' })).rejects.toMatchObject({ code: 'SESSION_BUSY' })
  expect((await client().cancel(run.id)).status).toBe('cancelled'); expect(cleaned).toBe(true)
  expect((await Array.fromAsync(client().events(run.id))).at(-1)?.type).toBe('run.cancelled')
})
test('approval is scoped to owning run and cannot be replayed', async () => {
  const { client, session } = await setup(async input => { return new Promise<string>((resolve, reject) => { input.approval('approval', decision => resolve(decision)); input.emit('approval.requested', { approvalId: 'approval', reason: 'test' }); input.signal.addEventListener('abort', () => reject(new Error('abort'))) }) })
  const run = await client().start(session.id, { content: 'approval' }); await Bun.sleep(20)
  await expect(client('bob').approve(run.id, 'approval', 'accept')).rejects.toMatchObject({ status: 404 })
  await client().approve(run.id, 'approval', 'decline')
  await expect(client().approve(run.id, 'approval', 'accept')).rejects.toMatchObject({ status: 409 })
  await Array.fromAsync(client().events(run.id)); expect((await client().run(run.id)).output).toBe('decline')
})
test('profile updates require version and do not change in-flight runs', async () => {
  const { runtime } = await setup()
  const p = runtime.store.profiles()[0], { version, ...input } = p
  await expect(runtime.saveProfile(input, 0)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
  const { env, ...withoutSecrets } = input
  await runtime.saveProfile(withoutSecrets, version)
  expect(runtime.store.profiles()[0].env).toEqual(env)
})
test('workspace synchronization detects edits and refuses secrets and symlinks', async () => {
  const { dir } = await setup()
  const alias = join(dir, 'parent-alias')
  await symlink(dir, alias)
  const root = join(alias, 'workspace')
  const before = await snapshot(root)
  const file = { path: 'deck/slides.md', base64: Buffer.from('# Hello').toString('base64'), sha256: hash('# Hello') }
  await importFiles(root, { revision: before.revision, files: [file] })
  expect(await readFile(join(root, file.path), 'utf8')).toBe('# Hello')
  await expect(importFiles(root, { revision: before.revision, files: [file] })).rejects.toMatchObject({ code: 'WORKSPACE_CONFLICT' })
  const now = await snapshot(root)
  await expect(importFiles(root, { revision: now.revision, files: [{ ...file, path: '../outside.md' }] })).rejects.toMatchObject({ code: 'UNSAFE_FILE' })
  await symlink(dir, join(root, 'escape'))
  await expect(importFiles(root, { revision: now.revision, files: [{ ...file, path: 'escape/outside.md' }] })).rejects.toMatchObject({ code: 'UNSAFE_FILE' })
  await writeFile(join(root, '.env'), 'SECRET=1'); expect((await snapshot(root)).files.some(f => f.path === '.env')).toBe(false)
})
test('runtime startup marks orphaned runs interrupted instead of replaying side effects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-recovery-'))
  const options = { dataDir: dir, token: 'x'.repeat(40), mode: 'local' as const }
  let runtime = new Runtime(options)
  runtime.store.put('run', { id: 'orphan', sessionId: 's', status: 'running' } as any); await runtime.close()
  runtime = new Runtime(options)
  expect(runtime.store.get<any>('run', 'orphan').status).toBe('interrupted')
  expect(runtime.store.events('orphan', 0)[0].type).toBe('run.interrupted')
  await runtime.close(); await rm(dir, { recursive: true, force: true })
})

test('admin configuration round trip preserves ACLs and secrets without exposing them', async () => {
  const { server, runtime } = await setup()
  const url = `${server.url}api/harness/v1/configuration/profiles`
  const request = (subject: string, method = 'GET', body?: unknown) => fetch(url, { method, headers: { authorization: `Bearer ${subject}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  expect((await request('alice')).status).toBe(403)
  const response = await request('admin')
  expect(response.status).toBe(200)
  const [config] = await response.json() as any[]
  expect(config.subjects).toEqual(['alice', 'bob'])
  expect(config.workspaceRoot).toBe(runtime.store.profiles()[0].workspaceRoot)
  expect(config.hasSecrets).toBe(true)
  expect(config.env).toBeUndefined()
  const { version, hasSecrets, ...profile } = config
  expect((await request('admin', 'PUT', { profile })).status).toBe(400)
  expect((await request('admin', 'PUT', { profile: { ...profile, name: 'Edited' }, expectedVersion: version })).status).toBe(200)
  const saved = runtime.store.profiles()[0]
  expect(saved.env.API_KEY).toBe('not-a-real-provider-secret')
  expect(saved.subjects).toEqual(config.subjects)
  expect((await request('admin', 'PUT', { profile, expectedVersion: version })).status).toBe(409)
  const publicProfiles = await (await fetch(`${server.url}api/harness/v1/profiles`, { headers: { authorization: 'Bearer alice' } })).json() as any[]
  expect(publicProfiles[0].workspaceRoot).toBeUndefined()
  expect(publicProfiles[0].subjects).toBeUndefined()
  expect(JSON.stringify(publicProfiles)).not.toContain('not-a-real-provider-secret')
})


test('global concurrency bounds different profiles and releases capacity after cancellation', async () => {
  const {runtime, client, session, dir} = await setup(async input => {
    input.signal.throwIfAborted()
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }))
    input.signal.throwIfAborted(); return ''
  }, 1)
  await runtime.saveProfile({id:'other',name:'Other',provider:'codex',model:'fixture',policy:'review',workspaceRoot:join(dir,'other'),apps:['fastfigure'],subjects:['alice']})
  const second = await client().createSession({app:'fastfigure',projectId:'figure',profileId:'other'})
  const first = await client().start(session.id,{content:'hold'})
  await expect(client().start(second.id,{content:'hold'})).rejects.toMatchObject({code:'RUN_LIMIT',status:429})
  await client().cancel(first.id)
  const next = await client().start(second.id,{content:'hold'})
  expect(next.status).toBe('running')
  await client().cancel(next.id)
})

test('health check is anonymous, contains no identity and fails without cloud isolation', async () => {
  const dir = await mkdtemp(join(tmpdir(),'fastharness-health-'))
  const runtime = new Runtime({dataDir:dir, token:'x'.repeat(40), mode:'cloud'})
  try {
    const response=await runtime.fetch(new Request('http://127.0.0.1/healthz'))
    expect(response.status).toBe(503); expect(await response.json()).toEqual({ok:false})
    expect((await runtime.fetch(new Request('http://127.0.0.1/api/harness/v1/profiles'))).status).toBe(401)
  } finally {await runtime.close();await rm(dir,{recursive:true,force:true})}
})
