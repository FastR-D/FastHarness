import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const target = process.env.FASTHARNESS_BUN_TARGET
const windows = target ? target.startsWith('bun-windows-') : process.platform === 'win32'
const output = resolve(process.argv[2] ?? join(root, 'dist', windows ? 'fastharness.exe' : 'fastharness'))
const dist = join(root, 'dist')
await Promise.all([mkdir(dist, { recursive: true }), mkdir(dirname(output), { recursive: true })])
const stage = await mkdtemp(join(dist, 'client-build-'))
try {
  const browser = await Bun.build({
    entrypoints: [join(root, 'apps/client/ui.tsx')],
    outdir: stage,
    target: 'browser',
    minify: true,
  })
  if (!browser.success) throw new AggregateError(browser.logs)
  for (const file of ['ui.js', 'ui.css']) {
    if (!await Bun.file(join(stage, file)).exists()) throw new Error(`FastHarness browser build is missing ${file}`)
  }
  const { version } = await Bun.file(join(root, 'package.json')).json()
  const entry = join(stage, 'client.ts')
  await Bun.write(entry, `
import html from '../../apps/client/index.html' with { type: 'file' }
import icon from '../../apps/client/icon.svg' with { type: 'file' }
import bootstrap from '../../apps/client/bootstrap.js' with { type: 'file' }
import js from './ui.js' with { type: 'file' }
import css from './ui.css' with { type: 'file' }
import { startClient } from '../../apps/client/server.ts'
import { startCatalog } from '../../packages/runtime/src/mcp-catalog.ts'

const argument = process.argv[2]
if (argument === '--version') console.log(${JSON.stringify(version)})
else if (argument === 'mcp-catalog') await startCatalog(process.argv[3])
else if (!argument) await startClient({
  html: Bun.file(html), icon: Bun.file(icon), bootstrap: Bun.file(bootstrap), js: Bun.file(js), css: Bun.file(css),
}, { command: process.execPath, args: ['mcp-catalog'] })
else throw new Error('Usage: fastharness [--version | mcp-catalog <manifest>]')
`)
  const args = [process.execPath, 'build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--outfile', output, entry]
  if (target) args.push('--target', target)
  const compiler = Bun.spawn(args, { cwd: root, stdout: 'inherit', stderr: 'inherit' })
  if (await compiler.exited) throw new Error('FastHarness executable compilation failed')
} finally {
  await rm(stage, { recursive: true, force: true })
}
