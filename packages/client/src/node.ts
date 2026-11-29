import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { HarnessClient } from './index.js'
import type { WorkspaceSnapshot } from './index.js'
import { snapshot, importFiles } from '../../files/src/index.ts'
export { snapshot as snapshotWorkspace } from '../../files/src/index.ts'

/** Only import changed project files after checking the caller's original hashes. */
export async function applyWorkspaceResult(root: string, before: WorkspaceSnapshot, result: WorkspaceSnapshot): Promise<string[]> {
  const current = await snapshot(root), old = new Map(before.files.map(f => [f.path, f.sha256])), now = new Map(current.files.map(f => [f.path, f.sha256]))
  const changed = result.files.filter(f => old.get(f.path) !== f.sha256)
  for (const f of changed) if (now.get(f.path) !== old.get(f.path)) throw new Error(`Workspace conflict: ${f.path}. Cloud result is retained; local edits were not overwritten.`)
  const removed = before.files.filter(f => !result.files.some(r => r.path === f.path))
  if (removed.length) throw new Error('Cloud result contains deletions; review the remote workspace before applying')
  await importFiles(root, { revision: current.revision, files: changed })
  return changed.map(f => f.path)
}

/** Pins a product server to one explicit environment. There is no remote-to-local fallback. */
export function applicationClient(env = process.env): HarnessClient {
  return new HarnessClient({ url: env.FASTHARNESS_URL ?? 'http://127.0.0.1:4780/api/harness/v1', token: async () => {
    const token = env.FASTHARNESS_TOKEN ?? (await readFile(env.FASTHARNESS_TOKEN_FILE ?? join(homedir(), '.fastharness', 'client-token'), 'utf8')).trim()
    if (!token) throw new Error('FastHarness credential is missing')
    return token
  } })
}
export function profileFor(kind: 'codex' | 'claude', env = process.env) { return env[`FASTHARNESS_${kind.toUpperCase()}_PROFILE`] ?? `local-${kind}` }
