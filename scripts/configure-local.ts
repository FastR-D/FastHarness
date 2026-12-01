import { access, readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { applicationClient } from '../packages/client/src/node'
import { ProfileInput } from '../packages/protocol/src/index'

const checkout = resolve(process.argv[2] ?? fileURLToPath(new URL('../..', import.meta.url)))
const data = resolve(process.env.FASTHARNESS_DATA ?? join(homedir(), '.fastharness'))
const url = new URL(process.env.FASTHARNESS_URL ?? `http://127.0.0.1:${process.env.FASTHARNESS_PORT ?? 4780}/api/harness/v1`)
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Connect to the FastHarness local client at 127.0.0.1')
const client = applicationClient({
  ...process.env,
  FASTHARNESS_URL: url.href,
  FASTHARNESS_TOKEN_FILE: process.env.FASTHARNESS_TOKEN_FILE ?? join(data, 'client-token'),
})
if ((await client.info()).mode !== 'local') throw new Error('Start the FastHarness local client before configuring products')

const fastPpt = join(checkout, 'FastPPT')
const baseSkill = join(fastPpt, 'packages/fastppt-skill')
const baseVersion: string = (await Bun.file(join(baseSkill, 'package.json')).json()).version
await access(join(baseSkill, 'SKILL.md'))
const skills = { fastppt: { name: 'fastppt', path: join(baseSkill, 'SKILL.md'), version: baseVersion } } as Record<string, { name: string; path: string; version: string }>
const themes = join(fastPpt, 'themes')
for (const entry of await readdir(themes, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const agent = join(themes, entry.name, 'agent')
  const manifest = Bun.file(join(agent, 'theme-manifest.json'))
  if (!(await manifest.exists())) continue
  const { id, version } = (await manifest.json()).skill
  const path = join(agent, 'SKILL.md')
  await access(path)
  skills[id] = { name: id, path, version }
}

const codexConfig = await readFile(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'config.toml'), 'utf8')
  .catch(error => { if (error.code === 'ENOENT') return ''; throw error })
const configuredModel = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(codexConfig.split(/^\s*\[/m, 1)[0] ?? '')?.[1]
const codexModel = process.env.FASTHARNESS_LOCAL_CODEX_MODEL ?? configuredModel ?? 'gpt-5.6'
const claudeModel = process.env.FASTHARNESS_LOCAL_CLAUDE_MODEL ?? 'sonnet'
type Seed = Pick<ReturnType<typeof ProfileInput.parse>, 'id' | 'name' | 'provider' | 'policy' | 'apps'> & { skills?: typeof skills; imageGeneration?: boolean }
const seeds: Seed[] = [
  { id: 'local-codex', name: 'Codex · FastWrite 工作区', provider: 'codex', policy: 'workspace', apps: ['fastwrite', 'fastharness'] },
  { id: 'fastwrite-codex-review', name: 'Codex · FastWrite 写作', provider: 'codex', policy: 'review', apps: ['fastwrite'] },
  { id: 'fastppt-codex', name: 'Codex · FastPPT', provider: 'codex', policy: 'workspace', apps: ['fastppt'], skills },
  { id: 'fastfigure-codex', name: 'Codex · FastFigure', provider: 'codex', policy: 'review', apps: ['fastfigure'], imageGeneration: true },
  { id: 'local-claude', name: 'Claude · 本地审阅', provider: 'claude', policy: 'review', apps: ['fastwrite', 'fastfigure', 'fastharness'] },
]
const installed = new Map((await client.profiles()).map(profile => [profile.id, profile]))
const credential = process.env.FASTHARNESS_TOKEN ?? (await Bun.file(process.env.FASTHARNESS_TOKEN_FILE ?? join(data, 'client-token')).text()).trim()
for (const seed of seeds) {
  const previous = installed.get(seed.id)
  if (previous) {
    if (previous.provider !== seed.provider || previous.policy !== seed.policy || seed.apps.some(app => !previous.apps.includes(app))) {
      throw new Error(`Existing profile ${seed.id} has a conflicting provider, policy, or app list. Review it in the FastHarness client.`)
    }
    console.log(`Preserved ${seed.id}`)
    continue
  }
  const profile = ProfileInput.parse({
    ...seed,
    model: seed.provider === 'codex' ? codexModel : claudeModel,
    workspaceRoot: join(data, 'workspaces', seed.id),
    subjects: ['local'],
  })
  const response = await fetch(client.url + '/configuration/profiles', {
    method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile, expectedVersion: 0 }),
  })
  if (!response.ok) throw new Error(`Could not create ${seed.id} (HTTP ${response.status})`)
  console.log(`Created ${seed.id}`)
}
