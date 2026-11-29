import { test, expect } from 'bun:test'
import { HarnessClient } from '../src/index.ts'

test('default fetch retains the browser global receiver', async () => {
  const original = globalThis.fetch
  globalThis.fetch = function (this: unknown) {
    if (this !== globalThis) throw new TypeError('Illegal invocation')
    return Promise.resolve(Response.json([]))
  } as typeof fetch
  try {
    const client = new HarnessClient({ url: 'https://harness.example/api/harness/v1' })
    expect(await client.profiles()).toEqual([])
  } finally { globalThis.fetch = original }
})
