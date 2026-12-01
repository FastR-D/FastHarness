import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useAuiState, useExternalStoreRuntime, type ThreadMessageLike } from '@assistant-ui/react'
import { Button } from '@heroui/react'
import { ArrowDown, ArrowDownRight, Braces, Check, Clipboard, FileSearch, Lightbulb, ShieldAlert } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { HarnessEvent, Run } from '../../packages/protocol/src/index.ts'
import { modelLabel } from './useWorkbench.ts'

const statuses: Record<Run['status'], string> = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已停止', interrupted: '已中断' }
const prompts = [
  { icon: Lightbulb, label: '规划执行步骤', detail: '把一个目标拆成可执行步骤', text: '请把以下目标拆解成可执行的步骤，并列出需要提前确认的事项：' },
  { icon: FileSearch, label: '审阅一份材料', detail: '提炼重点与待核实的问题', text: '请审阅以下材料，整理核心结论、支撑证据与待核实的问题：' },
  { icon: Braces, label: '梳理代码逻辑', detail: '理解结构、流程与关键依赖', text: '请帮我梳理以下代码的结构和执行流程，并标注关键依赖：' },
] as const

function UserMessage() {
  return <MessagePrimitive.Root className="turn-user"><MessagePrimitive.Parts /></MessagePrimitive.Root>
}

function AssistantMessage() {
  const { custom } = useAuiState(state => state.message.metadata)
  const text = useAuiState(state => state.message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''))
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState(false)
  const status = custom.status as Run['status']
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopyError(false)
      setCopied(true)
    } catch {
      setCopyError(true)
    }
  }
  return <MessagePrimitive.Root className="turn-assistant">
    <img src="/icon.svg" width="34" height="34" alt="" className="turn-avatar" />
    <div className="turn-body">
      <div className="turn-heading">
        <strong>{custom.provider === 'claude' ? 'Claude' : 'Codex'}</strong>
        <span className="turn-model">{modelLabel(typeof custom.model === 'string' ? custom.model : undefined)}</span>
        <span className={`run-state run-state--${status}`} role="status">{statuses[status]}</span>
      </div>
      {text ? <div className="turn-content"><MessagePrimitive.Parts /></div> : status === 'running' ?
        <div className="thinking"><i /><i /><i /><span>正在等待 Agent 响应</span></div> :
        <p className="muted">暂无输出</p>}
      {typeof custom.error === 'string' && <p className="alert" role="alert">{custom.error}</p>}
      {text && status !== 'running' && <div className="turn-actions">
        <Button variant="ghost" size="sm" onPress={() => void copy()}>
          {copied ? <Check size={14} /> : <Clipboard size={14} />}{copied ? '已复制' : '复制结果'}
        </Button>
        {copyError && <small role="status">复制失败，请手动选取文本。</small>}
      </div>}
    </div>
  </MessagePrimitive.Root>
}

type ConversationProps = {
  runs: Run[]
  events: HarnessEvent[]
  loading: boolean
  blocked: boolean
  restoring: boolean
  busy: boolean
  onFill: (text: string) => void
  onSettings: () => void
  onSend: (text: string) => Promise<boolean>
  onApprove: (runId: string, id: string, decision: 'accept' | 'decline') => Promise<boolean>
}

export function Conversation({ runs, events, loading, blocked, restoring, busy, onFill, onSettings, onSend, onApprove }: ConversationProps) {
  const messages = useMemo<ThreadMessageLike[]>(() => {
    const deltas = new Map<string, string[]>()
    for (const event of events) {
      if (event.type === 'assistant.delta' && typeof event.data.text === 'string') {
        const previous = deltas.get(event.runId)
        if (previous) previous.push(event.data.text)
        else deltas.set(event.runId, [event.data.text])
      }
    }
    return runs.flatMap(run => {
      const streamed = deltas.get(run.id)?.join('') ?? ''
      const text = run.status === 'running' && streamed.length >= run.output.length ? streamed : run.output
      return [
        { id: run.id + '-user', role: 'user', content: run.content, createdAt: new Date(run.createdAt) },
        { id: run.id + '-assistant', role: 'assistant', content: text, metadata: { custom: {
          provider: run.profile.provider, model: run.profile.model, status: run.status, error: run.error,
        } } },
      ]
    })
  }, [runs, events])
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: message => message,
    isRunning: runs.some(run => run.status === 'running'),
    async onNew(message) {
      await onSend(message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''))
    },
  })
  const resolved = new Set(events.filter(event => event.type === 'approval.resolved').map(event => `${event.runId}/${event.data.approvalId}`))
  const approvals = events.filter(event => event.type === 'approval.requested' && runs.some(run => run.id === event.runId && run.status === 'running') && !resolved.has(`${event.runId}/${event.data.approvalId}`))

  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="thread-root">
      <ThreadPrimitive.Viewport className="conversation" aria-label="对话记录">
        {restoring || loading ? <div className="thread-loading" role="status"><span className="spinner" />{restoring ? '正在恢复 FastCAS 连接…' : '正在读取会话…'}</div> :
          !runs.length ? <section className="welcome">
            <div className="welcome-mark"><img src="/icon.svg" width="64" height="64" alt="" /></div>
            <h2>{blocked ? '连接云端工作台' : '今天想做点什么？'}</h2>
            <p>{blocked ? '通过 FastCAS 登录，使用 AgentHost 提供的执行配置。' : '描述你的目标，让 Codex 或 Claude 参与规划、审阅和执行。'}</p>
            {blocked ? <Button variant="primary" onPress={onSettings}>配置云端连接 <ArrowDownRight size={16} /></Button> :
              <div className="prompt-grid" aria-label="任务示例">
                {prompts.map(({ icon: Icon, label, detail, text }) => <Button key={label} className="prompt-card" variant="outline" onPress={() => onFill(text)}>
                  <span className="prompt-icon"><Icon size={17} /></span>
                  <strong>{label}</strong><span className="prompt-description">{detail}</span>
                  <ArrowDownRight className="prompt-arrow" size={16} />
                </Button>)}
              </div>}
          </section> : <div className="turns">
            <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage }} />
            {approvals.map(event => <section className="approval" key={event.sequence} aria-label="待处理审批">
              <ShieldAlert size={20} aria-hidden="true" />
              <div><h3>等待你的确认</h3><p>{String(event.data.reason ?? '')}</p>
                <div className="approval-actions">
                  <Button size="sm" variant="outline" isDisabled={busy} onPress={() => void onApprove(event.runId, String(event.data.approvalId), 'decline')}>拒绝</Button>
                  <Button size="sm" variant="primary" isDisabled={busy} onPress={() => void onApprove(event.runId, String(event.data.approvalId), 'accept')}>允许本次</Button>
                </div>
              </div>
            </section>)}
          </div>}
      </ThreadPrimitive.Viewport>
      <ThreadPrimitive.ScrollToBottom className="button button--outline thread-bottom" aria-label="回到最新消息"><ArrowDown size={17} /></ThreadPrimitive.ScrollToBottom>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>
}
