import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { HarnessClient } from '../../packages/client/src/index.ts'
import { LOCAL_DEFAULT_MODEL, type HarnessEvent, type Profile, type Run, type Session } from '../../packages/protocol/src/index.ts'
import type { CloudConnection, CloudLogin } from './cloud-connection.ts'

export type Environment = 'local' | 'cloud'
export type TaskImage = NonNullable<Parameters<HarnessClient['start']>[1]['images']>[number]
type CloudState = { connection?: CloudConnection; login: CloudLogin }
type Sessions = { profiles: Profile[]; sessions: Session[] }
const EMPTY_SESSIONS: Sessions = { profiles: [], sessions: [] }

export function modelLabel(model?: string) {
  return !model || model === LOCAL_DEFAULT_MODEL ? 'CLI 默认模型' : model
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '请求未完成，请重试。'
}

export async function requestJson<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options)
  const body = await response.text()
  const data = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(body) : body
  if (!response.ok) throw new Error((data?.error?.message ?? (typeof data?.error === 'string' ? data.error : '')) || (typeof data === 'string' && data ? data : `请求失败（${response.status}）`))
  return data as T
}

export function useWorkbench() {
  const [environment, setEnvironment] = useState<Environment>('local')
  const client = useMemo(() => new HarnessClient({
    url: location.origin + (environment === 'local' ? '/api/harness/v1' : '/api/connections/cloud/v1'),
  }), [environment])
  const [library, setLibrary] = useState(EMPTY_SESSIONS)
  const [cloud, setCloud] = useState<CloudState>({ login: { status: 'signed-out' } })
  const [profileId, setProfileId] = useState('')
  const [selected, setSelected] = useState('')
  const [runs, setRuns] = useState<Run[]>([])
  const [events, setEvents] = useState<HarnessEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [threadLoading, setThreadLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [revision, reload] = useState(0)
  const inFlight = useRef(false)
  const cloudAccess = cloud.login.status === 'connected' ? 'ready' : cloud.login.status === 'restoring' ? 'restoring' : 'signed-out'
  const selectedSession = library.sessions.find(session => session.id === selected)
  const selectedProfile = library.profiles.find(profile => profile.id === (selectedSession?.profileId ?? profileId)) ?? runs.at(-1)?.profile

  useEffect(() => {
    let current = true
    if (environment === 'cloud' && cloudAccess === 'restoring') return
    if (environment === 'cloud' && cloudAccess === 'signed-out') {
      setLibrary(EMPTY_SESSIONS)
      setProfileId('')
      setSelected('')
      setRuns([])
      setEvents([])
      setThreadLoading(false)
      setLoading(false)
      return
    }
    setLoading(true)
    void Promise.all([client.profiles(), client.sessions()]).then(([profiles, sessions]) => {
      if (!current) return
      const available = profiles.filter(profile => profile.apps.includes('fastharness'))
      if (environment === 'local') available.sort((left, right) => Number(right.provider === 'codex') - Number(left.provider === 'codex'))
      setLibrary({ profiles: available, sessions })
      setProfileId(id => available.some(profile => profile.id === id) ? id : available[0]?.id ?? '')
    }, problem => { if (current) setError(errorMessage(problem)) }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [client, environment, cloudAccess, revision])

  const refreshCloud = useCallback(async (signal?: AbortSignal) => {
    const result = await requestJson<CloudState>('/api/connection', { signal })
    if (!signal?.aborted) setCloud(result)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const poll = () => { void refreshCloud(controller.signal).catch(() => {}) }
    poll()
    const timer = setInterval(poll, 3000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [refreshCloud])

  useEffect(() => {
    if (!selected) return
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        const state = await client.session(selected)
        if (signal.aborted) return
        setRuns(state.runs)
        setThreadLoading(false)
        const current = state.runs.find(run => run.status === 'running')
        if (!current) return
        for await (const event of client.events(current.id, { signal })) {
          setEvents(previous => previous.some(item => item.runId === event.runId && item.sequence === event.sequence) ? previous : [...previous, event])
        }
        const finished = await client.session(selected)
        if (!signal.aborted) setRuns(finished.runs)
      } catch (problem) {
        if (!signal.aborted) {
          setError(errorMessage(problem))
          setThreadLoading(false)
        }
      }
    })()
    return () => controller.abort()
  }, [client, selected, revision])

  function openSession(id: string) {
    if (inFlight.current || id === selected) return
    setSelected(id)
    setRuns([])
    setEvents([])
    setError('')
    setThreadLoading(Boolean(id))
  }

  function switchEnvironment(next: Environment) {
    if (inFlight.current || next === environment) return
    openSession('')
    setLibrary(EMPTY_SESSIONS)
    setProfileId('')
    setError('')
    setLoading(next === 'local' || cloud.login.status === 'connected')
    setEnvironment(next)
  }

  async function action(operation: () => Promise<void>): Promise<boolean> {
    if (inFlight.current) return false
    inFlight.current = true
    setError('')
    setBusy(true)
    try {
      await operation()
      return true
    } catch (problem) {
      setError(errorMessage(problem))
      return false
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  async function send(content: string, images: TaskImage[]) {
    if (!content.trim() || (!selected && !profileId) || runs.some(run => run.status === 'running')) return false
    return action(async () => {
      let id = selected
      if (!id) {
        const session = await client.createSession({ app: 'fastharness', projectId: 'workbench', profileId, title: content.trim().slice(0, 60) })
        id = session.id
        setLibrary(previous => ({ ...previous, sessions: [session, ...previous.sessions] }))
        setSelected(id)
      }
      const run = await client.start(id, { content: content.trim(), images })
      setRuns(previous => previous.some(item => item.id === run.id) ? previous : [...previous, run])
      reload(value => value + 1)
    })
  }

  function requestRefresh() {
    setError('')
    reload(value => value + 1)
  }

  return {
    environment, switchEnvironment, library, loading, cloud, refreshCloud, profileId, setProfileId, selected, selectedSession, selectedProfile,
    runs, events, threadLoading, openSession, error, setError, busy, send, requestRefresh,
    cancel: (id: string) => action(async () => { const run = await client.cancel(id); setRuns(previous => previous.map(item => item.id === id ? run : item)) }),
    approve: (runId: string, id: string, decision: 'accept' | 'decline') => action(async () => { await client.approve(runId, id, decision) }),
  }
}
