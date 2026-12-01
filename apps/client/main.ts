import { fileURLToPath } from 'node:url'
import { startClient } from './server.ts'

const build = await Bun.build({
  entrypoints: [fileURLToPath(new URL('./ui.tsx', import.meta.url))],
  target: 'browser',
  minify: true,
})
if (!build.success) throw new AggregateError(build.logs)
const js = build.outputs.find(output => output.kind === 'entry-point')
const css = build.outputs.find(output => output.path.endsWith('.css'))
if (!js || !css) throw new Error('FastHarness UI build is missing JavaScript or CSS')
await startClient({
  html: Bun.file(new URL('./index.html', import.meta.url)),
  icon: Bun.file(new URL('./icon.svg', import.meta.url)),
  bootstrap: Bun.file(new URL('./bootstrap.js', import.meta.url)),
  js, css,
})
