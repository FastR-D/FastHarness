import { readFile, realpath, stat } from 'node:fs/promises'
import { relative, join, isAbsolute } from 'node:path'
import { JsonlRpcClient, type RpcMessage } from '../../transport/src/index.ts'
import { LOCAL_DEFAULT_MODEL, type ProfileConfig, type HarnessEvent } from '@fastrd/harness-protocol'
import type { StoredSession } from './store.ts'
import { mcpBearerToken, mcpServers, type CatalogCommand, type McpPlugin } from './mcp.ts'
import { prepareProviderHistory } from './provider-history.ts'

export interface ProviderInput {
  isolated?: boolean; hostWorkspace?: string;
  launch?: (command: string, args: string[]) => {command: string; args: string[]; env: Record<string,string>; cwd: string};
  task: 'text' | 'image';
  artifact: (data: Record<string, unknown>) => void
  session: StoredSession; profile: ProfileConfig; content: string; images: { path: string; mediaType: string; base64: string }[]; skills: string[]; signal: AbortSignal
  mcp?: McpPlugin[]
  catalogCommand?: CatalogCommand
  historyHome?: string
  emit: (type: HarnessEvent['type'], data: Record<string, unknown>) => void
  bind: (id: string) => void
  approval: (id: string, answer: (decision: 'accept' | 'decline') => void) => void
}
export type Execute = (input: ProviderInput) => Promise<string>
function environment(p: ProfileConfig, plugins: McpPlugin[] = []): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'SYSTEMROOT', 'APPDATA']) if (process.env[key]) env[key] = process.env[key]!
  Object.assign(env, p.env)
  for (const plugin of plugins) {
    if (plugin.transport !== 'http' || !plugin.bearerTokenEnv) continue
    const key = plugin.bearerTokenEnv
    const token = mcpBearerToken(plugin, p)
    if (!token) throw new Error(`Missing authentication for MCP plugin ${plugin.id}`)
    env[key] = token
  }
  return env
}
const object = (value: any): Record<string, any> => value && typeof value === 'object' ? value : {}
export const execute: Execute = input => input.profile.provider === 'codex' ? codex(input) : claude(input)

async function codex(input: ProviderInput): Promise<string> {
  const { profile: p, session: s } = input
  const model = p.model === LOCAL_DEFAULT_MODEL ? {} : { model: p.model }
  const plugins = input.mcp ?? []
  const env = input.launch ? undefined : environment(p, plugins)
  const mcp = mcpServers(plugins, s.workspace, input.catalogCommand)
  const servers = mcp.map(server => {
    const options = 'url' in server
      ? { url: server.url, ...(server.bearerTokenEnv ? { bearer_token_env_var: server.bearerTokenEnv } : {}) }
      : { command: server.command, args: server.args, cwd: s.workspace }
    const fields = Object.entries({ ...options, ...(server.tools ? { enabled_tools: server.tools } : {}) })
      .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
    return `${server.id}={${fields.join(',')}}`
  })
  const restrictions = ['features.multi_agent=false', 'features.apps=false', 'features.plugins=false', 'features.hooks=false', 'web_search="disabled"', `mcp_servers={${servers.join(',')}}`]
  if (input.historyHome && env) {
    await prepareProviderHistory(input.historyHome, p, env)
    restrictions.push(`sqlite_home=${JSON.stringify(input.historyHome)}`)
  }
  if(input.isolated)restrictions.push('model_provider="harness"','model_providers.harness={name="Harness",base_url="http://127.0.0.1:4387/v1",env_key="OPENAI_API_KEY",wire_api="responses",supports_websockets=false}')
  if (input.task === 'image') restrictions.push('features.image_generation=true')
  if (p.policy === 'review' || input.task === 'image') restrictions.push('features.shell_tool=false', 'features.unified_exec=false')
  const rpc = new JsonlRpcClient({ commandFactory: () => input.launch ? input.launch('codex', [...p.args, 'app-server', ...restrictions.flatMap(x => ['-c', x])]) : ({ command: p.command ?? 'codex', args: [...p.args, 'app-server', ...restrictions.flatMap(x => ['-c', x])], cwd: s.workspace, env }), maxRecordBytes: 16_000_000, maxStderrLines: 0, stopTimeoutMs: 1000 })
  let threadId = '', turnId = '', output = '', settled = false, imageCalls = 0
  let finalAnswer: string | undefined
  let imageResult: Promise<void> | undefined
  const captureImage = async (item: Record<string, any>) => {
    if (item.failure || item.status !== 'completed') throw new Error('Image generation failed')
    let bytes: Buffer
    if (typeof item.result === 'string' && /^(?:data:image\/(?:png|jpeg|webp);base64,)?[A-Za-z0-9+/]+={0,2}$/.test(item.result)) bytes = Buffer.from(item.result.replace(/^data:image\/[^;]+;base64,/, ''), 'base64')
    else if (typeof item.savedPath === 'string') {
      let savedPath = item.savedPath
      if (input.hostWorkspace) {
        const providerRel = relative(s.workspace, savedPath)
        if (providerRel.startsWith('..') || isAbsolute(providerRel)) throw new Error('Generated image is outside the workspace')
        savedPath = join(input.hostWorkspace, providerRel)
      }
      const workspace = await realpath(input.hostWorkspace ?? s.workspace)
      const path = await realpath(savedPath)
      const rel = relative(workspace, path)
      if (rel.startsWith('..') || isAbsolute(rel) || !rel || (await stat(path)).size > 12_000_000) throw new Error('Generated image path is outside this workspace')
      bytes = await readFile(path)
    } else throw new Error('Provider did not return image bytes')
    if (!bytes.length || bytes.length > 12_000_000) throw new Error('Generated image exceeds byte limit')
    const inputImages = Array.isArray(item.inputImages) ? item.inputImages.map((row: any) => { const index = input.images.findIndex(image => image.path === row.path); if (index < 0 || typeof row.sha256 !== 'string') throw new Error('Image input evidence is outside this turn'); return { index, sha256: row.sha256 } }) : undefined
    input.artifact({ base64: bytes.toString('base64'), mediaType: bytes[0] === 137 ? 'image/png' : bytes[0] === 255 ? 'image/jpeg' : 'image/webp', ...(item.revisedPrompt ? { revisedPrompt: item.revisedPrompt } : {}), ...(item.model ? { imageModel: item.model } : {}), ...(inputImages ? { inputImages } : {}) })
  }
  const seenDeltas = new Set<string>(), early: RpcMessage[] = []
  let resolve!: (text: string) => void, reject!: (error: Error) => void
  const result = new Promise<string>((yes, no) => { resolve = yes; reject = no })
  // Attach immediately, including initialization errors, to avoid unhandled rejection.
  void result.catch(() => {})
  const fail = (error: Error) => { if (!settled) { settled = true; reject(error) } }
  const handle = (message: RpcMessage) => {
    const params = object(message.params), item = object(params.item)
    if (message.id !== undefined && message.method) {
      if (params.threadId !== threadId || turnId && params.turnId !== turnId || input.task === 'image' || p.policy !== 'workspace') {
        rpc.respondError(message.id, -32601, 'Host capability is not permitted'); return
      }
      const elicitation = message.method === 'mcpServer/elicitation/request'
      // This approval surface handles binary confirmation. Data-entry and
      // authentication flows must stay with the MCP service's own client.
      const simpleConfirmation = params.mode === 'form'
        && params.requestedSchema?.type === 'object'
        && Object.keys(params.requestedSchema.properties ?? {}).length === 0
        && plugins.some(plugin => plugin.id === params.serverName)
      if (!(elicitation ? simpleConfirmation : message.method.endsWith('/requestApproval'))) {
        rpc.respondError(message.id, -32601, 'Host capability is not permitted'); return
      }
      const id = crypto.randomUUID()
      input.approval(id, decision => {
        rpc.respond(message.id!, elicitation ? { action: decision, content: decision === 'accept' ? {} : null } : { decision })
        input.emit('approval.resolved', { approvalId: id, decision })
      })
      const reason = elicitation ? `${params.serverName}: ${params.message}` : params.reason ?? params.command ?? 'Provider requests permission'
      input.emit('approval.requested', { approvalId: id, reason: String(reason) })
      return
    }
    if (settled || params.threadId !== threadId) return
    const eventTurn = params.turnId ?? object(params.turn).id
    if (!eventTurn) return
    if (!turnId) { if (early.length >= 10_000) fail(new Error('Provider event buffer exceeded')); else early.push(message); return }
    if (eventTurn !== turnId) return
    if (input.task === 'image' && message.method === 'item/started') {
      if (item.type === 'imageGeneration' && ++imageCalls > 1) { fail(new Error('Only one image generation is allowed per turn')); void rpc.stop(); return }
      if (['commandExecution','fileChange','mcpToolCall','dynamicToolCall','collabAgentToolCall'].includes(item.type)) { fail(new Error('Image tasks forbid other tools')); void rpc.stop(); return }
    }
    if (input.task === 'image' && message.method === 'item/completed' && item.type === 'imageGeneration') {
      if (imageResult) { fail(new Error('Duplicate generated image')); return }
      imageResult = captureImage(item); void imageResult.catch(fail)
    }
    if (message.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      seenDeltas.add(String(params.itemId)); output += params.delta; input.emit('assistant.delta', { text: params.delta })
    }
    if (message.method === 'item/completed' && item.type === 'agentMessage' && typeof item.text === 'string') {
      if (item.phase === 'final_answer') finalAnswer = item.text
      if (!seenDeltas.has(String(item.id))) { output += item.text; input.emit('assistant.delta', { text: item.text }) }
    }
    if (message.method === 'item/started' && item.type !== 'agentMessage') {
      input.emit('activity', { kind: item.type, title: item.type === 'mcpToolCall' ? `${item.server}/${item.tool}` : item.command ?? item.type })
    }
    if (message.method === 'error' && params.willRetry === false) fail(new Error(String(object(params.error).message ?? 'Codex failed')))
    if (message.method === 'turn/completed') {
      const turn = object(params.turn)
      if (turn.status === 'failed') fail(new Error(String(object(turn.error).message ?? 'Codex failed')))
      else if (turn.status === 'interrupted') fail(new DOMException('Cancelled', 'AbortError'))
      else if (input.task === 'image') { if (!imageResult) fail(new Error('Provider did not generate an image')); else void imageResult.then(() => { settled = true; resolve(finalAnswer ?? output) }, fail) }
      else { settled = true; resolve(finalAnswer ?? output) }
    }
  }
  const abort = () => { fail(new DOMException('Cancelled', 'AbortError')); void rpc.stop() }
  rpc.onMessage(handle); rpc.onExit(fail)
  input.signal.addEventListener('abort', abort, { once: true })
  try {
    input.signal.throwIfAborted(); rpc.start()
    await rpc.request('initialize', { clientInfo: { name: 'fastharness', version: '1.0.0' } }); rpc.notify('initialized')
    const thread = object(await rpc.request(s.providerId ? 'thread/resume' : 'thread/start', {
      ...(s.providerId ? { threadId: s.providerId } : {}), cwd: s.workspace, ...model,
      approvalPolicy: p.policy === 'review' ? 'never' : 'on-request', sandbox: input.isolated ? 'danger-full-access' : p.policy === 'review' && input.task !== 'image' ? 'read-only' : 'workspace-write',
    }))
    threadId = object(thread.thread).id
    if (!threadId) throw new Error('Codex did not return a thread ID')
    input.bind(threadId); input.signal.throwIfAborted()
    const turn = object(await rpc.request('turn/start', { threadId, ...model, cwd: s.workspace,
      ...(p.reasoningEffort ? { effort: p.reasoningEffort } : {}),
      approvalPolicy: p.policy === 'review' ? 'never' : 'on-request',
      sandboxPolicy: input.isolated ? {type:'externalSandbox',networkAccess:'restricted'} : p.policy === 'review' && input.task !== 'image' ? { type: 'readOnly', networkAccess: false } : { type: 'workspaceWrite', writableRoots: [s.workspace], networkAccess: false, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
      input: [{ type: 'text', text: input.content, text_elements: [] }, ...input.images.map(image => ({ type: 'localImage', path: image.path })), ...input.skills.map(id => ({ type: 'skill', name: p.skills[id].name, path: p.skills[id].path }))],
    }))
    turnId = object(turn.turn).id
    if (!turnId) throw new Error('Codex did not return a turn ID')
    for (const message of early) handle(message)
    return await result
  } finally { input.signal.removeEventListener('abort', abort); await rpc.stop() }
}

async function claude(input: ProviderInput): Promise<string> {
  const { profile: p, session: s } = input
  if (p.policy !== 'review' || input.skills.length) throw new Error('Claude supports review mode without native skills; use a Codex workspace profile for file tools')
  const id = s.providerId ?? crypto.randomUUID()
  const plugins = input.mcp ?? []
  const env = input.launch ? undefined : environment(p, plugins)
  const settings = input.historyHome && env ? await prepareProviderHistory(input.historyHome, p, env) : []
  const servers = Object.fromEntries(mcpServers(plugins, s.workspace, input.catalogCommand).map(server => [server.id, 'url' in server
    ? { type: 'http', url: server.url, ...(server.bearerTokenEnv ? { headers: { Authorization: 'Bearer ${' + server.bearerTokenEnv + '}' } } : {}) }
    : { type: 'stdio', command: server.command, args: server.args }]))
  const allowedTools = plugins.flatMap(plugin => (plugin.tools ?? ['*']).map(tool => `mcp__${plugin.id}__${tool}`))
  const args = [...p.args, ...settings, '--bare', '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers }), ...(allowedTools.length ? ['--allowedTools', ...allowedTools] : []), '--permission-mode', 'dontAsk', ...(p.model === LOCAL_DEFAULT_MODEL ? [] : ['--model', p.model]), ...(p.reasoningEffort ? ['--effort', p.reasoningEffort] : []), s.providerId ? '--resume' : '--session-id', id]
  const launch=input.launch?.('claude',args)??{command:p.command??'claude',args,env,cwd:s.workspace}
  const child = Bun.spawn([launch.command,...launch.args], { ...launch, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' })
  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => { child.kill('SIGTERM'); timer = setTimeout(() => child.kill('SIGKILL'), 1000) }
  input.signal.addEventListener('abort', abort, { once: true })
  let output = '', partial = false, final: any, buffer = ''
  const parse = (line: string) => {
    if (!line.trim()) return
    const m = JSON.parse(line)
    if (m.session_id && m.session_id !== id) throw new Error('Claude session mismatch')
    if (m.parent_tool_use_id) return
    if (m.type === 'system' && m.subtype === 'init') input.bind(id)
    if (m.type === 'stream_event' && m.event?.type === 'content_block_start') {
      const block = m.event.content_block
      if (block?.type === 'tool_use' && typeof block.name === 'string') input.emit('activity', { kind: 'mcpToolCall', title: block.name })
    }
    const emit = (text: string) => { output += text; input.emit('assistant.delta', { text }) }
    if (m.type === 'stream_event' && m.event?.delta?.type === 'text_delta') { partial = true; emit(m.event.delta.text) }
    if (m.type === 'assistant' && !partial) for (const b of m.message?.content ?? []) if (b.type === 'text') emit(b.text)
    if (m.type === 'result') final = m
  }
  try {
    input.signal.throwIfAborted()
    child.stdin.write(JSON.stringify({ type: 'user', session_id: id, message: { role: 'user', content: [{ type: 'text', text: input.content }, ...input.images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } }))] } }) + '\n'); child.stdin.end()
    const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
    try { for (;;) {
      const { value, done } = await reader.read(); if (done) break
      buffer += value
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); if (line.length > 16_000_000) throw new Error('Claude frame too large'); parse(line) }
      if (buffer.length > 16_000_000) throw new Error('Claude frame too large')
    } } finally { reader.releaseLock() }
    if (buffer.trim()) parse(buffer)
    const code = await child.exited
    input.signal.throwIfAborted()
    if (code !== 0 || !final || final.is_error) throw new Error('Claude exited without a successful result')
    input.bind(id)
    if (typeof final.result !== 'string') return output
    if (!output) input.emit('assistant.delta', { text: final.result })
    return final.result
  } finally { input.signal.removeEventListener('abort', abort); child.kill('SIGKILL'); await child.exited; clearTimeout(timer) }
}
