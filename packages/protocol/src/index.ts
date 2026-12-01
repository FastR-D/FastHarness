import { z } from 'zod'

export const VERSION = 1 as const
export const App = z.enum(['fastharness', 'fastppt', 'fastwrite', 'fastfigure'])
export const Provider = z.enum(['codex', 'claude'])
export const ID = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
export const ImageInput = z.object({ mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']), base64: z.string().min(1).max(14_000_000) }).strict()
export const CreateSession = z.object({ app: App, projectId: z.string().min(1).max(256), profileId: ID, title: z.string().max(160).default('新会话'), workspace: z.string().max(4096).optional() }).strict()
export const StartRun = z.object({ requestId: ID, task: z.enum(['text', 'image']).default('text'), content: z.string().min(1).max(1_000_000), images: z.array(ImageInput).max(8).default([]), skills: z.array(ID).max(32).default([]) }).strict()
export const ProfileInput = z.object({
  imageGeneration: z.boolean().default(false), id: ID, name: z.string().min(1).max(120), provider: Provider, model: z.string().min(1).max(200),
  policy: z.enum(['review', 'workspace']), workspaceRoot: z.string().min(1),
  apps: z.array(App).min(1), subjects: z.array(z.string().min(1)).min(1),
  maxConcurrentRuns: z.number().int().min(1).max(32).default(2),
  timeoutMs: z.number().int().min(1000).max(3_600_000).default(600_000),
  command: z.string().min(1).optional(), args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  skills: z.record(ID, z.object({ name: z.string().min(1), path: z.string().min(1), version: z.string().min(1) }).strict()).default({}),
}).strict()
export type ProfileConfig = z.infer<typeof ProfileInput> & { version: number }
export interface Capabilities { imageGeneration: boolean; images: boolean; approvals: boolean; skills: boolean; workspace: boolean; resume: boolean; fork: boolean; mcp?: boolean }
export interface Profile { id: string; name: string; provider: z.infer<typeof Provider>; model: string; policy: 'review' | 'workspace'; version: number; apps: z.infer<typeof App>[]; capabilities: Capabilities; skills: string[]; skillVersions: Record<string, string> }
export interface Session { id: string; app: z.infer<typeof App>; projectId: string; profileId: string; title: string; createdAt: string; updatedAt: string }
export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export interface Run { id: string; sessionId: string; requestId: string; status: RunStatus; content: string; output: string; profile: Profile; createdAt: string; error?: string }
export interface HarnessEvent { sequence: number; sessionId: string; runId: string; timestamp: string; type: 'run.started' | 'assistant.delta' | 'activity' | 'artifact.created' | 'approval.requested' | 'approval.resolved' | 'run.completed' | 'run.failed' | 'run.cancelled' | 'run.interrupted'; data: Record<string, unknown> }
export interface Principal { subject: string; admin: boolean; local: boolean }
export class HarnessError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); this.name = 'HarnessError' }
}
export function publicProfile(p: ProfileConfig): Profile {
  return { id: p.id, name: p.name, provider: p.provider, model: p.model, policy: p.policy, version: p.version, apps: p.apps,
    skills: Object.keys(p.skills), skillVersions: Object.fromEntries(Object.entries(p.skills).map(([id, skill]) => [id, skill.version])), capabilities: { imageGeneration: p.provider === 'codex' && p.imageGeneration, images: true, approvals: p.provider === 'codex' && p.policy === 'workspace', skills: p.provider === 'codex', workspace: p.policy === 'workspace', resume: true, fork: false } }
}
