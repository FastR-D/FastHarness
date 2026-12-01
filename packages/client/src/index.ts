// The client has no Bun/Node dependencies and can also run in application servers.
export type { Profile, Session, Run, HarnessEvent, Capabilities, ReasoningEffort } from '../../protocol/src/index.js'
import type { Profile, Session, Run, HarnessEvent, ReasoningEffort } from '../../protocol/src/index.js'

export class HarnessClientError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}
export interface ClientOptions { url: string; token?: () => string | Promise<string>; fetch?: typeof fetch }
export interface WorkspaceFile { path: string; base64: string; sha256: string }
export interface WorkspaceSnapshot { revision: string; files: WorkspaceFile[] }
export class HarnessClient {
  readonly url: string
  private fetcher: typeof fetch
  constructor(private options: ClientOptions) {
    const url = new URL(options.url)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('Harness requires HTTPS or loopback HTTP')
    if (url.username || url.password || url.search || url.hash) throw new Error('Credentials and query parameters are not allowed in the Harness URL')
    this.url = url.href.replace(/\/$/, ''); this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis)
  }
  private async request<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal): Promise<T> {
    const headers = new Headers({ Accept: 'application/json' })
    if (this.options.token) headers.set('Authorization', `Bearer ${await this.options.token()}`)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await this.fetcher(this.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000), redirect: 'error' })
    const data = await response.json() as any
    if (!response.ok) throw new HarnessClientError(response.status, data.error?.code ?? 'HTTP_ERROR', data.error?.message ?? `Harness HTTP ${response.status}`)
    return data as T
  }
  async info() { return this.request<{ protocolVersion: number; mode: string }>('/info') }
  async profiles() { return this.request<Profile[]>('/profiles') }
  async sessions() { return this.request<Session[]>('/sessions') }
  async createSession(input: { app: 'fastharness' | 'fastppt' | 'fastwrite' | 'fastfigure'; projectId: string; profileId: string; reasoningEffort?: ReasoningEffort; title?: string; workspace?: string }) { return this.request<Session>('/sessions', input) }
  async session(id: string) { return this.request<{ session: Session; runs: Run[] }>(`/sessions/${encodeURIComponent(id)}`) }
  async start(sessionId: string, input: { content: string; task?: 'text' | 'image'; requestId?: string; images?: { mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; base64: string }[]; skills?: string[] }) {
    return this.request<Run>(`/sessions/${encodeURIComponent(sessionId)}/runs`, { ...input, requestId: input.requestId ?? crypto.randomUUID() })
  }
  async run(id: string) { return this.request<Run>(`/runs/${encodeURIComponent(id)}`) }
  async files(id: string) { return this.request<WorkspaceSnapshot>(`/sessions/${encodeURIComponent(id)}/files`) }
  async uploadFiles(id: string, input: WorkspaceSnapshot) { return this.request<WorkspaceSnapshot>(`/sessions/${encodeURIComponent(id)}/files`, input, 'PUT') }
  async artifact(runId: string, id: string) { return this.request<{ base64: string; mediaType: string; revisedPrompt?: string; imageModel?: string; inputImages?: { index: number; sha256: string }[] }>(`/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(id)}`) }
  async cancel(id: string) { return this.request<Run>(`/runs/${encodeURIComponent(id)}/cancel`, {}) }
  async approve(runId: string, approvalId: string, decision: 'accept' | 'decline') { return this.request(`/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, { decision }) }
  async *events(runId: string, options: { after?: number; signal?: AbortSignal } = {}): AsyncGenerator<HarnessEvent> {
    // Long polling uses the same durable cursor contract as SSE and works behind buffering proxies.
    let after = options.after ?? 0
    for (;;) {
      options.signal?.throwIfAborted()
      const page = await this.request<{ events: HarnessEvent[]; terminal: boolean }>(`/runs/${encodeURIComponent(runId)}/events?after=${after}&wait=1000`, undefined, 'GET', options.signal)
      for (const event of page.events) {
        if (event.runId !== runId || event.sequence <= after) throw new HarnessClientError(502, 'PROTOCOL_ERROR', 'Invalid event scope or cursor')
        after = event.sequence; yield event
      }
      if (page.terminal) return
    }
  }
}
