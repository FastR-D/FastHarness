import { homedir } from 'node:os'
import { join } from 'node:path'
import { LOCAL_DEFAULT_MODEL, type ProfileConfig } from '../../packages/protocol/src/index.ts'
import type { Runtime } from '../../packages/runtime/src/server.ts'

async function machineModel(provider: ProfileConfig['provider']) {
  const home = homedir()
  const override = provider === 'codex' ? process.env.FASTHARNESS_LOCAL_CODEX_MODEL : process.env.FASTHARNESS_LOCAL_CLAUDE_MODEL
  let model: unknown = override
  if (!model) {
    try {
      model = provider === 'codex'
        ? (Bun.TOML.parse(await Bun.file(join(process.env.CODEX_HOME ?? join(home, '.codex'), 'config.toml')).text()) as { model?: unknown }).model
        : (await Bun.file(join(process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'settings.json')).json() as { model?: unknown }).model
    } catch { /* The CLI can choose its own model when its settings do not name one. */ }
  }
  return typeof model === 'string' && model.trim() && model.trim().length <= 200 ? model.trim() : LOCAL_DEFAULT_MODEL
}

export async function loadMachineProfiles(runtime: Runtime, dataDir: string) {
  const installed = runtime.store.all<ProfileConfig>('profile')
  for (const provider of ['codex', 'claude'] as const) {
    const id = `workbench-${provider}`
    if (installed.some(profile => profile.id === id || profile.provider === provider && profile.apps.includes('fastharness'))) continue
    const command = Bun.which(provider)
    if (!command) continue
    await runtime.saveProfile({
      id, provider, command, name: provider === 'codex' ? '本机 Codex' : '本机 Claude',
      model: await machineModel(provider), policy: 'review',
      workspaceRoot: join(dataDir, 'workspaces', id), apps: ['fastharness'], subjects: ['local'],
    }, 0)
  }
}
