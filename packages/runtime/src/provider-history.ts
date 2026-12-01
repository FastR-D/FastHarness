import { createHash } from 'node:crypto'
import { mkdir, stat, symlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ProfileConfig } from '@fastrd/harness-protocol'

function sourceHome(profile: ProfileConfig) {
  const name = profile.provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
  return resolve(profile.env[name] || process.env[name] || join(profile.env.HOME || homedir(), `.${profile.provider}`))
}

export function providerHistoryHome(dataDir: string, profile: ProfileConfig) {
  const source = sourceHome(profile)
  const defaultSource = join(homedir(), `.${profile.provider}`)
  const suffix = source === defaultSource ? [] : [createHash('sha256').update(source).digest('hex').slice(0, 16)]
  return join(dataDir, 'providers', profile.provider, ...suffix)
}

async function isFile(path: string) {
  try { return (await stat(path)).isFile() }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

async function linkIfAbsent(source: string, target: string) {
  try { await symlink(source, target, 'file') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
}

export async function prepareProviderHistory(home: string, profile: ProfileConfig, env: Record<string, string>) {
  const source = sourceHome(profile)
  if (home === source) throw new Error('FastHarness provider history must use a separate directory')
  await mkdir(home, { recursive: true, mode: 0o700 })
  if (profile.provider === 'codex') {
    env.CODEX_HOME = home
    const config = join(source, 'config.toml')
    if (await isFile(config)) await linkIfAbsent(config, join(home, 'config.toml'))
    const auth = join(source, 'auth.json')
    if (await isFile(auth)) {
      // Use the same file-backed native sign-in and its locks without copying credentials.
      for (const file of ['auth.lock', 'auth.json.lock', 'auth.json']) await linkIfAbsent(join(source, file), join(home, file))
    }
    return []
  }
  env.CLAUDE_CONFIG_DIR = home
  const settings = join(source, 'settings.json')
  if (profile.args.some(arg => arg === '--settings' || arg.startsWith('--settings='))) return []
  return await isFile(settings) ? ['--settings', settings] : []
}
