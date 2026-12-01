import { useEffect, useState } from 'react'
import { Button } from '@heroui/react'

const names = { fastppt: 'FastPPT', fastfigure: 'FastFigure', fastwrite: 'FastWrite' }
type Product = keyof typeof names
type Pairing = { product: Product; connected: boolean }

export function ProductPairings() {
  const [pairs, setPairs] = useState<Pairing[]>([])
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const refresh = async () => {
      try {
        const response = await fetch('/api/product-pairings', { signal: controller.signal })
        if (response.ok) setPairs(await response.json())
      } catch { /* Keep the last visible state. */ }
    }
    void refresh()
    const timer = setInterval(refresh, 3000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [])

  async function disconnect(target: Product) {
    setBusy(true); setMessage('')
    try {
      const response = await fetch('/api/product-pairings?product=' + target, { method: 'DELETE' })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error ?? '无法断开连接')
      setPairs(result)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '无法断开连接')
    } finally { setBusy(false) }
  }

  return <section aria-labelledby="product-connection-title">
    <h3 id="product-connection-title">产品连接</h3>
    <p>启动 FastHarness 后，在 FastPPT、FastFigure 或 FastWrite 中选用本机 FastHarness，即可自动连接。</p>
    {pairs.length ? <ul className="product-list">{pairs.map(pair => <li key={pair.product}>
      <div><strong>{names[pair.product]}</strong><small><span className={pair.connected ? 'status-dot online' : 'status-dot'} />{pair.connected ? '已连接' : '连接中'}</small></div>
      <Button variant="outline" size="sm" isDisabled={busy} onPress={() => void disconnect(pair.product)}>断开连接</Button>
    </li>)}</ul> : <p className="product-empty">暂无已配对的产品。</p>}
    {message ? <p className="alert" role="alert">{message}</p> : null}
  </section>
}
