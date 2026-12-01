import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Session, Run, HarnessEvent, ProfileConfig } from '@fastrd/harness-protocol'

export interface StoredSession extends Session { subject: string; workspace: string; providerId?: string; providerHistoryHome?: string }
export interface StoredRun extends Run { fingerprint: string }
export class Store {
  readonly db: Database
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true, strict: true })
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS documents (kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_run ON events(run_id,sequence);`)
    for (const run of this.all<StoredRun>('run')) if (run.status === 'running') {
      run.status = 'interrupted'; run.error = 'Runtime restarted; submit a new turn to resume the provider session'
      this.db.transaction(() => { this.put('run', run); this.event(run, 'run.interrupted', { error: run.error }) })()
    }
  }
  get<T>(kind: string, id: string): T | undefined {
    const row = this.db.query('SELECT value FROM documents WHERE kind=? AND id=?').get(kind, id) as { value: string } | null
    return row ? JSON.parse(row.value) as T : undefined
  }
  all<T>(kind: string): T[] { return (this.db.query('SELECT value FROM documents WHERE kind=? ORDER BY rowid DESC').all(kind) as { value: string }[]).map(row => JSON.parse(row.value)) }
  put(kind: string, value: { id: string }) { this.db.query('INSERT INTO documents(kind,id,value) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value').run(kind, value.id, JSON.stringify(value)) }
  event(run: Run, type: HarnessEvent['type'], data: Record<string, unknown>): HarnessEvent {
    const value = { sessionId: run.sessionId, runId: run.id, timestamp: new Date().toISOString(), type, data }
    const result = this.db.query('INSERT INTO events(run_id,value) VALUES(?,?)').run(run.id, JSON.stringify(value))
    return { ...value, sequence: Number(result.lastInsertRowid) }
  }
  events(id: string, after: number): HarnessEvent[] { return (this.db.query('SELECT sequence,value FROM events WHERE run_id=? AND sequence>? ORDER BY sequence LIMIT 500').all(id, after) as { sequence: number; value: string }[]).map(row => ({ ...JSON.parse(row.value), sequence: row.sequence })) }
  profiles() { return this.all<ProfileConfig>('profile') }
  close() { this.db.close() }
}
