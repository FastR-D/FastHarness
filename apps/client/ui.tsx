import { Button } from '@heroui/react'
import { initColorMode, type ColorModeState } from '@fastrd/ui-foundation'
// Use HeroUI's compiled stylesheet, since Bun does not expand Tailwind's @apply.
import '../../node_modules/@heroui/styles/dist/heroui.min.css'
import { ArrowUp, Cloud, Menu, MessageSquare, Monitor, Moon, Paperclip, Plus, RefreshCw, Search, Settings2, Square, Sun, X } from 'lucide-react'
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { Conversation } from './Conversation.tsx'
import { WorkspaceSettings } from './WorkspaceSettings.tsx'
import { WorkspaceSelect } from './WorkspaceSelect.tsx'
import { errorMessage, modelLabel, useWorkbench, type Environment, type TaskImage } from './useWorkbench.ts'
import './ui.css'

const theme = initColorMode({ storageKey: 'fastharness.theme' })
const applyTheme = ({ resolved }: ColorModeState) => { document.documentElement.dataset.theme = resolved }
applyTheme(theme)
theme.subscribe(applyTheme)

const fileTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
type Attachment = { id: string; name: string; size: number; image: TaskImage }
const dateLabel = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' })
const appLabels = { fastharness: '工作台', fastppt: 'FastPPT', fastwrite: 'FastWrite', fastfigure: 'FastFigure' }

function readAttachment(file: File): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve({ id: crypto.randomUUID(), name: file.name, size: file.size,
      image: { mediaType: file.type as TaskImage['mediaType'], base64: String(reader.result).split(',')[1] ?? '' } })
    reader.onerror = () => reject(new Error('无法读取图片。'))
    reader.readAsDataURL(file)
  })
}

function App() {
  const state = useWorkbench()
  const { environment, library, selected, selectedSession, selectedProfile, loading, threadLoading, busy } = state
  const [settings, setSettings] = useState<'local' | 'cloud' | null>(() => new URLSearchParams(location.search).get('settings') === '1' ? 'local' : null)
  const [sidebar, setSidebar] = useState(false)
  const [search, setSearch] = useState('')
  const [content, setContent] = useState('')
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [reading, setReading] = useState(false)
  const [dark, setDark] = useState(() => theme.resolved === 'dark')
  const textarea = useRef<HTMLTextAreaElement>(null)
  const upload = useRef<HTMLInputElement>(null)
  const menu = useRef<HTMLButtonElement>(null)
  const attachmentVersion = useRef(0)
  const running = state.runs.find(run => run.status === 'running')
  const restoringCloud = environment === 'cloud' && state.cloud.login.status === 'restoring'
  const blocked = environment === 'cloud' && state.cloud.login.status !== 'connected'
  const filteredSessions = library.sessions.filter(session => session.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
  const canSend = !busy && !reading && !threadLoading && !blocked && !running && !!content.trim() && (!!selected || !!state.profileId)

  useEffect(() => theme.subscribe(({ resolved }) => setDark(resolved === 'dark')), [])
  useEffect(() => {
    if (!sidebar) return
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { setSidebar(false); menu.current?.focus() }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [sidebar])

  function resetDraft() {
    attachmentVersion.current++
    setReading(false)
    setContent('')
    setAttachments([])
  }

  function chooseSession(id: string) {
    if (busy) return
    if (id !== selected) { state.openSession(id); resetDraft() }
    setSidebar(false)
  }

  async function attach(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (!files.length) return
    const version = ++attachmentVersion.current
    state.setError('')
    setReading(true)
    try {
      if (files.some(file => !fileTypes.has(file.type))) throw new Error('请选择 PNG、JPEG、WebP 或 GIF 图片。')
      if (files.some(file => file.size > 10_000_000)) throw new Error('单张图片上限为 10 MB。')
      if (attachments.length + files.length > 8) throw new Error('最多可以添加 8 张图片。')
      if (attachments.reduce((total, item) => total + item.size, 0) + files.reduce((total, file) => total + file.size, 0) > 16_000_000) throw new Error('图片总大小上限为 16 MB。')
      const loaded = await Promise.all(files.map(readAttachment))
      if (version === attachmentVersion.current) setAttachments(previous => [...previous, ...loaded])
    } catch (problem) {
      if (version === attachmentVersion.current) state.setError(errorMessage(problem))
    } finally {
      if (version === attachmentVersion.current) setReading(false)
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!canSend || !await state.send(content, attachments.map(item => item.image))) return
    resetDraft()
    textarea.current?.focus()
  }

  function usePrompt(text: string) {
    setContent(text)
    requestAnimationFrame(() => {
      textarea.current?.focus()
      textarea.current?.setSelectionRange(text.length, text.length)
    })
  }

  return <div className="workbench" data-sidebar={sidebar ? 'open' : undefined}>
    {sidebar && <button type="button" className="sidebar-scrim" aria-label="关闭侧栏" onClick={() => setSidebar(false)} />}
    <aside className="sidebar" id="session-sidebar" aria-label="FastHarness 会话">
      <div className="brand"><img src="/icon.svg" alt="" width="38" height="38" /><div><strong>FastHarness</strong><span>研究执行工作台</span></div></div>
      <div className="sidebar-controls">
        <Button variant="primary" className="new-session" fullWidth isDisabled={busy} onPress={() => { chooseSession(''); resetDraft(); textarea.current?.focus() }}><Plus size={18} />新会话</Button>
        <div className="session-search"><Search size={16} aria-hidden="true" /><input type="search" aria-label="搜索会话" placeholder="搜索会话" value={search} onChange={event => setSearch(event.target.value)} /></div>
      </div>
      <div className="session-history">
        <h2>会话记录</h2>
        {loading && !library.sessions.length ? <p className="sidebar-empty" role="status">正在加载会话…</p> :
          !filteredSessions.length ? <p className="sidebar-empty">{search.trim() ? '没有找到匹配的会话' : restoringCloud ? '正在恢复云端连接' : blocked ? '登录后查看云端会话' : '暂无会话'}</p> :
            <nav aria-label="会话记录">{filteredSessions.map(session => <Button key={session.id} variant="ghost" className="session-row" aria-current={selected === session.id ? 'true' : undefined} isDisabled={busy} onPress={() => chooseSession(session.id)}>
              <MessageSquare size={16} aria-hidden="true" />
              <span className="session-info"><strong>{session.title}</strong><small>{appLabels[session.app]} · {dateLabel.format(new Date(session.updatedAt))}</small></span>
            </Button>)}</nav>}
      </div>
      <div className="sidebar-footer">
        <Button variant="ghost" className="settings-trigger" onPress={() => { setSettings(environment); setSidebar(false) }}><Settings2 size={18} />连接与配置</Button>
        <Button variant="ghost" isIconOnly size="sm" aria-label={dark ? '切换浅色主题' : '切换深色主题'} onPress={() => theme.setMode(dark ? 'light' : 'dark')}>{dark ? <Sun size={17} /> : <Moon size={17} />}</Button>
      </div>
    </aside>
    <main className="main">
      <header className="topbar">
        <Button ref={menu} className="mobile-menu" variant="ghost" isIconOnly size="sm" aria-label="打开会话侧栏" aria-expanded={sidebar} aria-controls="session-sidebar" onPress={() => setSidebar(value => !value)}><Menu size={19} /></Button>
        <h1>{selectedSession?.title ?? (selected ? '会话' : '工作台')}</h1>
        <div className="topbar-actions">
          <WorkspaceSelect label="执行环境" value={environment} disabled={busy}
            startIcon={environment === 'local' ? <Monitor size={15} aria-hidden="true" /> : <Cloud size={15} aria-hidden="true" />}
            options={[{ value: 'local', label: '本机 Harness' }, { value: 'cloud', label: '云端 AgentHost' }]}
            onChange={value => { state.switchEnvironment(value as Environment); setSearch(''); resetDraft() }} />
          <Button variant="ghost" isIconOnly size="sm" aria-label="刷新会话" isDisabled={busy || loading} onPress={state.requestRefresh}><RefreshCw size={17} /></Button>
        </div>
      </header>
      {state.error && <div className="global-alert alert" role="alert"><span>{state.error}</span><Button variant="ghost" size="sm" isIconOnly aria-label="关闭错误提示" onPress={() => state.setError('')}><X size={16} /></Button></div>}
      <Conversation runs={state.runs} events={state.events} loading={threadLoading} blocked={blocked} restoring={restoringCloud} busy={busy} onFill={usePrompt} onSettings={() => setSettings('cloud')} onSend={text => state.send(text, [])} onApprove={state.approve} />
      <footer className="composer-region">
        <form className="composer" onSubmit={event => void submit(event)}>
          {attachments.length > 0 && <div className="attachments" aria-label="已添加图片">{attachments.map(({ id, name, image }) => <div className="attachment" key={id}>
            <img src={`data:${image.mediaType};base64,${image.base64}`} alt="" /><span title={name}>{name}</span>
            <Button variant="ghost" isIconOnly size="sm" aria-label={`移除 ${name}`} isDisabled={busy} onPress={() => setAttachments(current => current.filter(item => item.id !== id))}><X size={14} /></Button>
          </div>)}</div>}
          <textarea ref={textarea} rows={2} aria-label="任务描述" placeholder={selected ? '继续当前会话…' : '描述你的任务，或附上一张图片…'} value={content} onChange={event => setContent(event.target.value)} readOnly={busy} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }} />
          <div className="composer-tools">
            <input ref={upload} type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" multiple onChange={event => void attach(event)} />
            <Button type="button" variant="ghost" isIconOnly size="sm" aria-label="添加图片" isDisabled={busy || reading || blocked} onPress={() => upload.current?.click()}><Paperclip size={18} /></Button>
            <div className="profile-picker">
              {selected ? <span title={selectedProfile?.model}>{selectedProfile?.name ?? '会话配置'}</span> :
                <WorkspaceSelect label="Harness 配置" value={state.profileId} onChange={state.setProfileId}
                  disabled={busy || blocked || !library.profiles.length} placeholder={restoringCloud ? '恢复云端连接中' : blocked ? '等待云端登录' : '暂无执行配置'}
                  options={library.profiles.map(profile => ({ value: profile.id, label: `${profile.name} · ${modelLabel(profile.model)}` }))} />}
            </div>
            <div className="composer-spacer" />
            {running ? <Button type="button" variant="secondary" size="sm" isIconOnly aria-label="停止运行" isDisabled={busy} onPress={() => void state.cancel(running.id)}><Square size={16} /></Button> :
              <Button type="submit" variant="primary" size="sm" isIconOnly aria-label="发送" isDisabled={!canSend}><ArrowUp size={19} /></Button>}
          </div>
        </form>
        <div className="composer-caption">
          <span>{selectedProfile?.policy === 'workspace' ? '工作区模式 · 文件操作可能需要审批' : selectedProfile ? '审阅模式 · 工具执行关闭' : environment === 'local' && !loading ? <button type="button" onClick={() => setSettings('local')}>添加本机配置以开始</button> : null}</span>
          <span className="keyboard-hint"><kbd>Enter</kbd> 发送 <span aria-hidden="true">·</span> <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行</span>
        </div>
      </footer>
    </main>
    {settings && <WorkspaceSettings initialTab={settings} profiles={environment === 'local' ? library.profiles : undefined} cloud={state.cloud} refreshCloud={state.refreshCloud} requestRefresh={state.requestRefresh} onClose={() => setSettings(null)} />}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
