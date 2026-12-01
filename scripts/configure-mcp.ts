import { access, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpConfiguration, mcpConfigPath } from '../packages/runtime/src/mcp.ts'

const checkout = resolve(process.argv[2] ?? fileURLToPath(new URL('../..', import.meta.url)))
const data = resolve(process.env.FASTHARNESS_DATA ?? join(homedir(), '.fastharness'))
const path = mcpConfigPath(data)
if (await Bun.file(path).exists()) {
  McpConfiguration.parse(await Bun.file(path).json())
  console.log(`Preserved MCP configuration at ${path}`)
  process.exit(0)
}

const products = [
  { name: 'FastWrite', apps: ['fastwrite'], profiles: ['local-codex'], id: 'fastwrite_catalog' },
  { name: 'FastPPT', apps: ['fastppt'], profiles: ['fastppt-codex'], id: 'fastppt_catalog' },
  { name: 'FastFigure', apps: ['fastfigure'], profiles: ['fastfigure-codex', 'local-claude'], id: 'fastfigure_catalog' },
]
const catalogs = products.map(({ name, ...scope }) => ({
  ...scope, transport: 'catalog', manifest: join(checkout, name, 'mcp.catalog.json'),
}))
const ppt = join(checkout, 'FastPPT')
const pptMcp = join(ppt, 'packages/fastppt-mcp/src/cli.ts')
await Promise.all([...catalogs.map(plugin => access(plugin.manifest)), access(pptMcp)])
const config = McpConfiguration.parse({ plugins: [
  ...catalogs,
  {
    id: 'fastppt_workspace', transport: 'stdio', command: process.execPath, profiles: ['fastppt-codex'], apps: ['fastppt'],
    args: [pptMcp, '--workspace-only', '--workspace', '${workspace}', '--themes-root', join(ppt, 'themes'), '--common-skill-root', join(ppt, 'packages/fastppt-skill')],
  },
] })
await mkdir(dirname(path), { recursive: true, mode: 0o700 })
await writeFile(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
console.log(`Configured ${config.plugins.length} MCP plugins at ${path}`)
