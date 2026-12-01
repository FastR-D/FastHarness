import { open, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const Entry = z.strictObject({
  id: z.string(),
  kind: z.enum(['skill', 'reference']),
  title: z.string(),
  summary: z.string(),
  path: z.string().optional(),
  url: z.url().optional(),
})
export async function startCatalog(manifestPath: string | undefined) {
  if (!manifestPath) throw new Error('Usage: fastharness mcp-catalog <manifest>')
  const manifest = await realpath(manifestPath)
  const root = dirname(manifest)
  const catalog = z.strictObject({ name: z.string(), publications: z.boolean().default(false), entries: z.array(Entry) })
    .parse(await Bun.file(manifest).json())
  const server = new McpServer({ name: catalog.name, version: '1.0.0' })
  const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })
  const metadata = ({ path, ...entry }: z.infer<typeof Entry>) => ({ ...entry, hasContent: Boolean(path) })

  server.registerTool('list_skills', {
    description: 'List versioned instructions and workflows from this product’s local catalog.',
    annotations: { readOnlyHint: true },
  }, () => result(catalog.entries.filter(entry => entry.kind === 'skill').map(metadata)))

  server.registerTool('search_catalog', {
    description: 'Search this product’s local skill and reference catalog by name, topic, or ID.',
    inputSchema: { query: z.string().trim().min(1).max(200), kind: Entry.shape.kind.optional() },
    annotations: { readOnlyHint: true },
  }, ({ query, kind }) => {
    const words = query.toLowerCase().split(/\s+/)
    return result(catalog.entries.filter(entry => {
      const text = `${entry.id} ${entry.title} ${entry.summary}`.toLowerCase()
      return (!kind || entry.kind === kind) && words.every(word => text.includes(word))
    }).slice(0, 20).map(metadata))
  })

  server.registerTool('read_catalog_entry', {
    description: 'Read an allowlisted local skill or reference by catalog ID. Paths cannot be supplied.',
    inputSchema: { id: z.string().max(100), offset: z.number().int().min(0).default(0) },
    annotations: { readOnlyHint: true },
  }, async ({ id, offset }) => {
    const entry = catalog.entries.find(item => item.id === id)
    if (!entry) return { ...result({ error: 'Unknown catalog ID' }), isError: true }
    if (!entry.path) return result(metadata(entry))
    const path = await realpath(resolve(root, entry.path))
    const rel = relative(root, path)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw new Error('Catalog entry is outside the product root')
    const file = await open(path, 'r')
    try {
      if (!(await file.stat()).isFile()) throw new Error('Catalog entry must be a file')
      const bytes = Buffer.alloc(20_001)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset)
      let end = Math.min(bytesRead, 20_000)
      if (end < bytesRead) while ((bytes[end]! & 0xc0) === 0x80) end--
      return result({ ...metadata(entry), text: bytes.subarray(0, end).toString('utf8'), nextOffset: bytesRead > end ? offset + end : null })
    } finally {
      await file.close()
    }
  })

  if (catalog.publications) server.registerTool('search_publications', {
    description: 'Search public bibliographic metadata on Crossref. Send published titles, DOI, or public topic keywords only. Never send private manuscript text, project contents, or credentials.',
    inputSchema: { query: z.string().trim().min(3).max(200), limit: z.number().int().min(1).max(8).default(5) },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ query, limit }) => {
    const doi = /^10\.\d{4,9}\/\S+$/i.test(query)
    const target = new URL(doi ? `https://api.crossref.org/works/${encodeURIComponent(query)}` : 'https://api.crossref.org/works')
    if (!doi) target.search = new URLSearchParams({ 'query.bibliographic': query, rows: String(limit), select: 'DOI,title,URL,published' }).toString()
    const response = await fetch(target, {
      headers: { Accept: 'application/json', 'User-Agent': 'FastHarness/1.0 (public bibliography lookup)' },
      signal: AbortSignal.timeout(12_000), redirect: 'error',
    })
    if (!response.ok) return { ...result({ provider: 'Crossref', error: `HTTP ${response.status}` }), isError: true }
    type Reference = { DOI?: string; title?: string[]; URL?: string; published?: { 'date-parts'?: number[][] } }
    const payload = await response.json() as { message?: Reference & { items?: Reference[] } }
    const references = doi && payload.message ? [payload.message] : payload.message?.items ?? []
    return result({ provider: 'Crossref', references: references.map(({ DOI, title, URL, published }) => ({ DOI, title, URL, published })) })
  })

  await server.connect(new StdioServerTransport())
}
