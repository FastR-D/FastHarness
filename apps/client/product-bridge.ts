import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Runtime } from '../../packages/runtime/src/server.ts'

export const productOrigins = {
  fastppt: 'https://ppt.fastrd.io',
  fastfigure: 'https://figure.fastrd.io',
  fastwrite: 'https://write.fastrd.io',
} as const
export type BridgeProduct = keyof typeof productOrigins
type Pairing = { product: BridgeProduct; token: string; account: string }
type Job = { id: string; method: string; path: string; body?: unknown }

export class ProductBridge {
  private readonly devices = new Map<BridgeProduct, { pair: Pairing; stop: AbortController; connected: boolean }>()
  private saveQueue = Promise.resolve()
  constructor(private runtime: Runtime, private dataDir: string, private origins: Record<BridgeProduct, string> = productOrigins) {}

  async load() {
    try {
      const saved: unknown = JSON.parse(await readFile(join(this.dataDir, 'product-pairings.json'), 'utf8'))
      if (!Array.isArray(saved)) return
      for (const pair of saved) {
        if (pair && this.isProduct(pair.product) && this.validToken(pair.token) && this.validAccount(pair.account)) this.start(pair)
      }
    } catch { /* The product will establish a new connection when requested. */ }
  }

  list() {
    return [...this.devices.values()].map(({ pair, connected }) => ({ product: pair.product, connected }))
  }

  status(product: BridgeProduct) {
    const device = this.devices.get(product)
    return device ? {
      connected: device.connected,
      bindingId: createHash('sha256').update(device.pair.token).digest('hex'),
    } : { connected: false }
  }

  async pair(product: unknown, code: unknown) {
    if (!this.isProduct(product) || !this.validToken(code)) throw new Error('连接授权无效')
    const response = await this.post(product, 'connect', { code })
    if (!response.ok) throw new Error('连接授权无效或已过期')
    const pair = await response.json() as Partial<Pairing>
    if (!this.validToken(pair.token) || !this.validAccount(pair.account)) throw new Error('产品返回的连接信息无效')
    this.start({ product, token: pair.token, account: pair.account })
    await this.save()
  }

  async remove(product: unknown, notify = true) {
    if (!this.isProduct(product)) return
    const device = this.devices.get(product)
    device?.stop.abort()
    this.devices.delete(product)
    await this.save()
    if (device && notify) await this.post(product, 'disconnect', {}, device.pair.token).catch(() => {})
  }

  close() {
    for (const { stop } of this.devices.values()) stop.abort()
  }

  private isProduct(value: unknown): value is BridgeProduct {
    return typeof value === 'string' && Object.hasOwn(this.origins, value)
  }

  private validToken(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
  }

  private validAccount(value: unknown): value is string {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
  }

  private start(pair: Pairing) {
    this.devices.get(pair.product)?.stop.abort()
    const device = { pair, stop: new AbortController(), connected: false }
    this.devices.set(pair.product, device)
    for (let i = 0; i < 3; i++) void this.work(device)
  }

  private async work(device: { pair: Pairing; stop: AbortController; connected: boolean }) {
    const { pair, stop } = device
    while (!stop.signal.aborted) {
      try {
        const response = await this.post(pair.product, 'poll', {}, pair.token, stop.signal)
        if (response.status === 401) {
          if (this.devices.get(pair.product) === device) await this.remove(pair.product, false)
          return
        }
        if (!response.ok) throw new Error('产品桥接暂不可用')
        device.connected = true
        if (response.status === 204) continue
        const job = await response.json() as Job
        if (!this.validToken(job.id)) throw new Error('产品桥接消息无效')
        const reply = await this.runtime.pairedRequest(pair.product, pair.account, job.method, job.path, job.body)
        const body = await reply.json()
        await this.post(pair.product, 'reply', { id: job.id, status: reply.status, body }, pair.token, stop.signal)
      } catch {
        device.connected = false
        if (!stop.signal.aborted) await Bun.sleep(1500)
      }
    }
  }

  private post(product: BridgeProduct, action: string, body: unknown, token?: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(15_000)
    return fetch(this.origins[product] + '/api/harness-bridge/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body), redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    })
  }

  private save() {
    this.saveQueue = this.saveQueue.catch(() => {}).then(async () => {
      const path = join(this.dataDir, 'product-pairings.json')
      const temporary = path + '.' + crypto.randomUUID()
      await writeFile(temporary, JSON.stringify([...this.devices.values()].map(({ pair }) => pair)), { mode: 0o600, flag: 'wx' })
      await rename(temporary, path)
    })
    return this.saveQueue
  }
}
