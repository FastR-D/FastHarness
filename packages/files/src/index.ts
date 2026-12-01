import { readdir, realpath, lstat, readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { join, dirname, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { HarnessError } from '@fastrd/harness-protocol'

export interface WorkspaceFile { path: string; base64: string; sha256: string }
export const hash = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex')
const allowed = /\.(md|mdx|txt|tex|bib|json|yaml|yml|ts|tsx|js|mjs|css|html|vue|svg|png|jpe?g|webp|gif|csv)$/i
export function safeName(path: string) {
  return path.length < 1024 && !isAbsolute(path) && !path.includes('\\') && path.split('/').every(part => /^[^./][^/]*$/.test(part) && !['node_modules', 'dist', 'private'].includes(part)) && allowed.test(path)
}
export async function contained(root: string, path: string, create = false) {
  if (!safeName(path)) throw new HarnessError(400, 'UNSAFE_FILE', 'File path is not an allowed project file')
  const canonicalRoot = await realpath(root)
  const full = join(canonicalRoot, path)
  let dir = canonicalRoot
  for (const component of path.split('/').slice(0, -1)) {
    dir = join(dir, component)
    if (create) await mkdir(dir, { recursive: true })
    const canonical = await realpath(dir)
    if (relative(canonicalRoot, canonical).startsWith('..') || (await lstat(dir)).isSymbolicLink()) throw new HarnessError(403, 'UNSAFE_FILE', 'Symlink directories cannot be synchronized')
  }
  try { if ((await lstat(full)).isSymbolicLink()) throw new HarnessError(403, 'UNSAFE_FILE', 'Symlinks cannot be synchronized') } catch (error: any) { if (error.code !== 'ENOENT') throw error }
  return full
}
export async function snapshot(root: string): Promise<{ revision: string; files: WorkspaceFile[] }> {
  const files: WorkspaceFile[] = []; let size = 0
  async function visit(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || ['node_modules', 'dist', 'private'].includes(entry.name) || entry.isSymbolicLink()) continue
      const path = prefix + entry.name
      if (entry.isDirectory()) await visit(join(dir, entry.name), path + '/')
      else if (entry.isFile() && safeName(path)) {
        const data = await readFile(await contained(root, path)); size += data.length
        if (size > 16_000_000 || files.length >= 1000) throw new HarnessError(413, 'WORKSPACE_TOO_LARGE', 'Project snapshot exceeds 16 MB or 1000 files')
        files.push({ path, base64: data.toString('base64'), sha256: hash(data) })
      }
    }
  }
  await visit(root, ''); files.sort((a,b) => a.path.localeCompare(b.path))
  return { revision: hash(JSON.stringify(files.map(f => [f.path, f.sha256]))), files }
}
export async function importFiles(root: string, input: { revision: string; files: WorkspaceFile[] }) {
  if (!input || typeof input.revision !== 'string' || !Array.isArray(input.files) || input.files.length > 1000) throw new HarnessError(400, 'INVALID_SNAPSHOT', 'Invalid workspace snapshot')
  const baseline = await snapshot(root)
  if (baseline.revision !== input.revision) throw new HarnessError(409, 'WORKSPACE_CONFLICT', 'Workspace changed; reload before uploading')
  let size = 0
  const paths = new Set<string>(), writes: { path: string; data: Buffer }[] = []
  for (const file of input.files) {
    if (typeof file.path !== 'string' || typeof file.base64 !== 'string' || paths.has(file.path)) throw new HarnessError(400, 'INVALID_SNAPSHOT', 'Invalid or duplicated file')
    paths.add(file.path); const data = Buffer.from(file.base64, 'base64'); size += data.length
    if (hash(data) !== file.sha256 || size > 16_000_000) throw new HarnessError(400, 'INVALID_SNAPSHOT', 'File digest mismatch or snapshot too large')
    writes.push({ path: await contained(root, file.path, true), data })
  }
  // Upload is additive: deletions require an application-specific review workflow.
  for (const item of writes) { const temp = item.path + '.' + crypto.randomUUID() + '.tmp'; await writeFile(temp, item.data, { mode: 0o600 }); await rename(temp, item.path) }
  return snapshot(root)
}
