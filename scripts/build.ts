import { mkdir, cp } from 'node:fs/promises'
const output = await Bun.build({ entrypoints: ['packages/client/src/index.ts'], outdir: 'packages/client/dist', target: 'browser', minify: false })
if (!output.success) throw new AggregateError(output.logs)
const node = await Bun.build({ entrypoints: ['packages/client/src/node.ts'], outdir: 'packages/client/dist', target: 'node' })
if (!node.success) throw new AggregateError(node.logs)
// Emit self-contained declarations; consumers do not need the runtime or protocol package.
const proc = Bun.spawn(['bunx', 'tsc', '--declaration', '--emitDeclarationOnly', '--skipLibCheck', '--target', 'ES2022', '--moduleResolution', 'Bundler', '--module', 'ESNext', '--outDir', '.types', 'packages/client/src/index.ts'])
if (await proc.exited) throw new Error('Declaration build failed')
await mkdir('packages/client/dist/protocol', { recursive: true })
let declarations = await Bun.file('.types/client/src/index.d.ts').text()
await Bun.write('packages/client/dist/index.d.ts', declarations.replaceAll('../../protocol/src/index.js', './protocol/index.js'))
// Protocol declarations refer to zod; export only DTO declarations, not validators.
const source = await Bun.file('packages/protocol/src/index.ts').text()
const start = source.indexOf('export interface Capabilities')
const end = source.indexOf('export interface Principal')
await Bun.write('packages/client/dist/protocol/index.d.ts', source.slice(start, end).replaceAll("z.infer<typeof Provider>", "'codex' | 'claude'").replaceAll("z.infer<typeof App>", "('fastharness' | 'fastppt' | 'fastwrite' | 'fastfigure')"))
await Bun.write('packages/client/dist/node.d.ts', "import { HarnessClient, WorkspaceSnapshot } from './index.js';\nexport declare function applicationClient(env?: Record<string, string | undefined>): HarnessClient;\nexport declare function profileFor(kind: 'codex' | 'claude', env?: Record<string, string | undefined>): string;\nexport declare function snapshotWorkspace(root: string): Promise<WorkspaceSnapshot>;\nexport declare function applyWorkspaceResult(root: string, before: WorkspaceSnapshot, result: WorkspaceSnapshot): Promise<string[]>;\n")
console.log('Built @fastrd/harness-client')
