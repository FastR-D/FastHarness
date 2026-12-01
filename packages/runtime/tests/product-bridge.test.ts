import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runtime } from '../src/server.ts'

test('a product pairing uses an app-scoped identity and executes the requested reasoning effort', async () => {
  const path = await mkdtemp(join(tmpdir(), 'fastharness-product-pairing-'))
  let effort: string | undefined
  const runtime = new Runtime({
    dataDir: path, mode: 'local', token: 'testing-not-a-real-credential-000',
    execute: async input => { effort = input.profile.reasoningEffort; return 'Test response' },
  })
  const request = (method: string, route: string, body?: unknown, account = 'one') =>
    runtime.pairedRequest('fastwrite', account, method, route, body)
  try {
    await runtime.saveProfile({
      id: 'write-review', name: 'Review', provider: 'codex', policy: 'review', model: 'test-model',
      workspaceRoot: join(path, 'write'), apps: ['fastwrite'], subjects: ['local'], allowedReasoningEfforts: ['low', 'high'],
    })
    await runtime.saveProfile({
      id: 'figure-review', name: 'Other app', provider: 'codex', policy: 'review', model: 'test-model',
      workspaceRoot: join(path, 'figure'), apps: ['fastfigure'], subjects: ['local'],
    })
    const profiles = await (await request('GET', 'profiles')).json()
    expect(profiles.map((profile: { id: string }) => profile.id)).toEqual(['write-review'])
    expect((await request('PUT', 'profiles', {})).status).toBe(403)
    expect((await request('POST', 'sessions', {
      app: 'fastwrite', projectId: 'paper', profileId: 'write-review', reasoningEffort: 'medium',
    })).status).toBe(403)
    expect((await request('POST', 'sessions', {
      app: 'fastfigure', projectId: 'paper', profileId: 'figure-review',
    })).status).toBe(403)
    const created = await request('POST', 'sessions', {
      app: 'fastwrite', projectId: 'paper', profileId: 'write-review', reasoningEffort: 'high',
    })
    expect(created.status).toBe(201)
    const session = await created.json()
    expect((await request('GET', 'sessions/' + session.id, undefined, 'two')).status).toBe(404)
    const started = await request('POST', 'sessions/' + session.id + '/runs', { requestId: 'turn1', content: 'Test' })
    const run = await started.json()
    expect(started.ok).toBe(true)
    let cursor = 0
    for (let attempt = 0; attempt < 4; attempt++) {
      const events = await request('GET', 'runs/' + run.id + '/events?after=' + cursor + '&wait=1000')
      expect(events.ok).toBe(true)
      const batch = await events.json() as { events: Array<{ sequence: number }>; terminal: boolean }
      cursor = batch.events.at(-1)?.sequence ?? cursor
      if (batch.terminal) break
    }
    expect(effort).toBe('high')
    expect(run.profile.reasoningEffort).toBe('high')
  } finally {
    await runtime.close()
    await rm(path, { recursive: true, force: true })
  }
})
