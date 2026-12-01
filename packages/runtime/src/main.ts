import { resolve } from 'node:path'
import { Runtime } from './server.ts'
const dataDir = resolve(process.env.FASTHARNESS_DATA ?? '.fastharness')
const mode = process.env.FASTHARNESS_MODE === 'cloud' ? 'cloud' : 'local'
const token = process.env.FASTHARNESS_TOKEN ?? ''
const runtime = new Runtime({ dataDir, mode, token, privateProviderHistory: mode === 'local' && process.env.FASTHARNESS_HIDE_PROVIDER_HISTORY !== 'false', maxConcurrentRuns: Number(process.env.FASTHARNESS_MAX_CONCURRENT_RUNS ?? 32), ...(process.env.FASTHARNESS_RUNNER_IMAGE ? {container:{image:process.env.FASTHARNESS_RUNNER_IMAGE,...(process.env.FASTHARNESS_DOCKER_SOCKET?{socket:process.env.FASTHARNESS_DOCKER_SOCKET}:{})}} : {}), ...(process.env.FASTCAS_ISSUER ? { cas: { issuer: process.env.FASTCAS_ISSUER, clientId: process.env.FASTCAS_CLIENT_ID ?? 'fastharness', clientIds: (process.env.FASTCAS_CLIENT_IDS ?? process.env.FASTCAS_CLIENT_ID ?? 'fastharness').split(',').map(id => id.trim()).filter(Boolean), scope: 'harness:use' } } : {}) })
if (process.env.FASTHARNESS_PROFILES) {
  const profiles = await Bun.file(process.env.FASTHARNESS_PROFILES).json()
  for (const profile of profiles) if (!runtime.store.profiles().some(existing => existing.id === profile.id)) await runtime.saveProfile(profile)
}
const server = Bun.serve({ hostname: process.env.FASTHARNESS_HOST ?? '127.0.0.1', port: Number(process.env.FASTHARNESS_PORT ?? 4781), maxRequestBodySize: 24_000_000, fetch: request => runtime.fetch(request) })
console.log(`FastHarness runtime: ${server.url} (${mode})`)
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await server.stop(true); await runtime.close(); process.exit(0) })
