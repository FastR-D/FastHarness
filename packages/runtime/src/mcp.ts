import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { App, ID, type ProfileConfig } from '@fastrd/harness-protocol'
import type { StoredSession } from './store.ts'

const scope = {
  id: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  apps: z.array(App).min(1),
  profiles: z.array(ID).optional(),
  projectId: z.string().min(1).max(256).optional(),
  tools: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)).min(1).max(128).optional(),
}
const absolutePath = z.string().refine(isAbsolute, 'expected an absolute path')
const httpsURL = z.url().refine(value => {
  const url = new URL(value)
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search
}, 'expected HTTPS without embedded credentials, a query, or a fragment')

const McpPlugin = z.discriminatedUnion('transport', [
  z.strictObject({ ...scope, transport: z.literal('catalog'), manifest: absolutePath }),
  z.strictObject({ ...scope, transport: z.literal('stdio'), command: absolutePath, args: z.array(z.string()).default([]) }),
  z.strictObject({ ...scope, transport: z.literal('http'), url: httpsURL, bearerTokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional() }),
])
export type McpPlugin = z.infer<typeof McpPlugin>
export const McpConfiguration = z.strictObject({ plugins: z.array(McpPlugin).max(64) }).refine(
  config => new Set(config.plugins.map(plugin => plugin.id)).size === config.plugins.length,
  'MCP plugin IDs must be unique',
)

export function matchesMcp(plugin: McpPlugin, profile: ProfileConfig, session?: Pick<StoredSession, 'app' | 'projectId'>) {
  return (!plugin.profiles || plugin.profiles.includes(profile.id))
    && (session
      ? plugin.apps.includes(session.app) && (!plugin.projectId || plugin.projectId === session.projectId)
      : plugin.apps.some(app => profile.apps.includes(app)))
}

export function mcpBearerToken(plugin: McpPlugin, profile: ProfileConfig) {
  if (plugin.transport !== 'http' || !plugin.bearerTokenEnv) return undefined
  return profile.env[plugin.bearerTokenEnv] ?? process.env[plugin.bearerTokenEnv]
}

export type CatalogCommand = { command: string; args: string[] }

export function mcpServers(plugins: McpPlugin[], workspace: string, catalogCommand: CatalogCommand = {
  command: process.execPath, args: [fileURLToPath(new URL('./mcp-catalog-entry.ts', import.meta.url))],
}) {
  return plugins.map(plugin => ({
    id: plugin.id,
    tools: plugin.tools,
    ...(plugin.transport === 'http'
      ? { url: plugin.url, bearerTokenEnv: plugin.bearerTokenEnv }
      : plugin.transport === 'catalog'
        ? { command: catalogCommand.command, args: [...catalogCommand.args, plugin.manifest] }
        : { command: plugin.command, args: plugin.args.map(arg => arg === '${workspace}' ? workspace : arg) }),
  }))
}

export function mcpConfigPath(dataDir: string) {
  return process.env.FASTHARNESS_MCP_CONFIG ?? join(dataDir, 'mcp.json')
}
