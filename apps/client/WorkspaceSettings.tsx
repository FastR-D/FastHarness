import { Button, Input, Label, Modal, Tabs, TextField } from '@heroui/react'
import { ArrowUpRight, Cloud, Link2, Monitor, X } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { ProductPairings } from './ProductPairings.tsx'
import { errorMessage, modelLabel, requestJson, type useWorkbench } from './useWorkbench.ts'
import { WorkspaceSelect } from './WorkspaceSelect.tsx'

import type { Profile } from '../../packages/protocol/src/index.ts'

const profileFields = [
  { id: 'id', label: '配置 ID', placeholder: 'local-codex' },
  { id: 'name', label: '显示名称', placeholder: '本机 Codex' },
  { id: 'model', label: '模型名称', placeholder: 'gpt-5.4' },
  { id: 'workspaceRoot', label: '工作区根目录', placeholder: '/absolute/path/to/workspace' },
] as const
const loginLabels = { 'signed-out': '未登录', starting: '正在请求授权', pending: '等待 FastCAS 授权', restoring: '正在恢复 FastCAS 连接', connected: '已登录', expired: '登录已过期', failed: '登录失败' }

type SettingsProps = Pick<ReturnType<typeof useWorkbench>, 'cloud' | 'refreshCloud' | 'requestRefresh'> & { onClose: () => void; initialTab?: 'local' | 'cloud'; profiles?: Profile[] }

export function WorkspaceSettings({ cloud, refreshCloud, requestRefresh, onClose, initialTab = 'local', profiles }: SettingsProps) {
  const [localProfiles, setLocalProfiles] = useState<Profile[]>()
  const connectedProfiles = profiles ?? localProfiles
  const canDisconnect = ['connected', 'pending', 'starting', 'restoring'].includes(cloud.login.status)
  const loginLabel = cloud.login.status === 'connected'
    ? cloud.login.persistent ? '已连接 · 自动续期' : '已临时连接'
    : loginLabels[cloud.login.status]
  useEffect(() => {
    if (profiles) return
    const controller = new AbortController()
    void requestJson<Profile[]>('/api/harness/v1/profiles', { signal: controller.signal }).then(items => {
      if (!controller.signal.aborted) setLocalProfiles(items.filter(item => item.apps.includes('fastharness')))
    }).catch(() => {})
    return () => controller.abort()
  }, [profiles])
  const [profile, setProfile] = useState({ id: 'local-codex', name: '本机 Codex', provider: 'codex', model: '', workspaceRoot: '', policy: 'review', reasoningEffort: '' })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function update(operation: () => Promise<void>) {
    setError('')
    setNotice('')
    setPending(true)
    try { await operation() } catch (problem) { setError(errorMessage(problem)) } finally { setPending(false) }
  }

  function signIn(event: FormEvent) {
    event.preventDefault()
    void update(async () => {
      await requestJson('/api/connection/login', { method: 'POST' })
      await refreshCloud()
    })
  }

  function saveProfile(event: FormEvent) {
    event.preventDefault()
    void update(async () => {
      await requestJson('/api/harness/v1/profiles', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion: 0, profile: {
          ...profile, reasoningEffort: profile.reasoningEffort || undefined,
          apps: ['fastharness', 'fastppt', 'fastwrite', 'fastfigure'], subjects: ['local'],
        } }),
      })
      requestRefresh()
      if (!profiles) setLocalProfiles((await requestJson<Profile[]>('/api/harness/v1/profiles')).filter(item => item.apps.includes('fastharness')))
      setNotice('本机配置已创建。')
    })
  }

  return <Modal.Backdrop isOpen onOpenChange={open => { if (!open) onClose() }} isDismissable={!pending} isKeyboardDismissDisabled={pending} className="settings-overlay">
    <Modal.Container placement="center" size="lg" scroll="inside" className="settings-container">
      <Modal.Dialog className="settings-dialog">
        <Modal.Header className="settings-header">
          <div><Modal.Heading>连接与配置</Modal.Heading><p>管理本机 Agent、云端登录和产品连接。</p></div>
          <Button variant="ghost" isIconOnly size="sm" aria-label="关闭设置" isDisabled={pending} onPress={onClose}><X size={18} /></Button>
        </Modal.Header>
        <Modal.Body className="settings-body">
          {error && <p className="alert" role="alert">{error}</p>}
          {notice && <p className="notice" role="status">{notice}</p>}
          <Tabs defaultSelectedKey={initialTab} onSelectionChange={() => { setError(''); setNotice('') }} className="settings-tabs">
            <Tabs.ListContainer><Tabs.List aria-label="设置分类">
              <Tabs.Tab id="local"><Monitor size={16} />本机配置<Tabs.Indicator /></Tabs.Tab>
              <Tabs.Tab id="cloud"><Cloud size={16} />FastCAS 云端<Tabs.Indicator /></Tabs.Tab>
              <Tabs.Tab id="products"><Link2 size={16} />产品连接<Tabs.Indicator /></Tabs.Tab>
            </Tabs.List></Tabs.ListContainer>
            <Tabs.Panel id="local">
              <section className="settings-form local-defaults" aria-label="本机执行配置">
                <div><h3>本机默认连接</h3><p>自动使用本机 Codex 或 Claude 的配置，可在工作台切换。</p></div>
                {connectedProfiles?.length ? <ul className="product-list">{connectedProfiles.map(item => <li key={item.id}>
                  <strong>{item.name}</strong><small>{modelLabel(item.model)} · {item.policy === 'workspace' ? '工作区' : '审阅'}</small>
                </li>)}</ul> : <p className="muted">{connectedProfiles ? '未找到本机执行配置。' : '正在读取本机配置…'}</p>}
              </section>
              <details className="advanced-settings">
                <summary>手动添加配置</summary>
                <form className="settings-form" onSubmit={saveProfile}>
                <div><h3>添加本机配置</h3><p>选择 Agent 和执行权限，工作区根目录使用绝对路径。</p></div>
                <div className="field-grid">
                  {profileFields.map(field => <TextField key={field.id} className={field.id === 'workspaceRoot' ? 'wide-field' : undefined} isRequired value={profile[field.id]} onChange={value => setProfile(previous => ({ ...previous, [field.id]: value }))}>
                    <Label>{field.label}</Label><Input placeholder={field.placeholder} />
                  </TextField>)}
                  <WorkspaceSelect field label="Agent" value={profile.provider}
                    options={[{ value: 'codex', label: 'Codex' }, { value: 'claude', label: 'Claude' }]}
                    onChange={provider => setProfile(previous => ({ ...previous, provider, policy: 'review' }))} />
                  <WorkspaceSelect field label="默认思考等级" value={profile.reasoningEffort || 'default'}
                    options={[{ value: 'default', label: '模型默认' }, { value: 'low', label: '低' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }, { value: 'xhigh', label: '很高' }]}
                    onChange={value => setProfile(previous => ({ ...previous, reasoningEffort: value === 'default' ? '' : value }))} />
                  <WorkspaceSelect field label="权限" className="wide-field" value={profile.policy}
                    options={[{ value: 'review', label: '审阅 · 禁止工具执行' }, ...(profile.provider === 'codex' ? [{ value: 'workspace', label: '工作区 · 受控文件操作' }] : [])]}
                    onChange={policy => setProfile(previous => ({ ...previous, policy }))} />
                </div>
                <div className="settings-actions"><Button variant="primary" type="submit" isPending={pending}>创建本机配置</Button></div>
                </form>
              </details>
            </Tabs.Panel>
            <Tabs.Panel id="cloud">
              <form className="settings-form" onSubmit={signIn}>
                <div><h3>连接 FastCAS</h3><p>授权后同步 AgentHost 分配的执行配置。持久连接可在 FastCAS 安全中心撤销。</p></div>
                <div className="connection-status"><span className={cloud.login.status === 'connected' ? 'status-dot online' : 'status-dot'} />{loginLabel}</div>
                {cloud.login.status === 'connected' && !cloud.login.persistent && <p className="muted">当前 FastCAS 尚未启用自动续期。</p>}
                {cloud.login.verificationUri && <div className="device-approval">
                  <span>设备验证码 <code>{cloud.login.userCode}</code></span>
                  <a href={cloud.login.verificationUri} target="_blank" rel="noreferrer">打开 FastCAS 授权 <ArrowUpRight size={15} /></a>
                </div>}
                {cloud.login.error && <p className="alert" role="alert">{cloud.login.error}</p>}
                <div className="settings-actions">
                  {canDisconnect && <Button variant="outline" isDisabled={pending} onPress={() => void update(async () => { await requestJson('/api/connection/logout', { method: 'POST' }); await refreshCloud() })}>断开登录</Button>}
                  {!canDisconnect && <Button variant="primary" type="submit" isPending={pending}>通过 FastCAS 登录</Button>}
                </div>
              </form>
            </Tabs.Panel>
            <Tabs.Panel id="products"><div className="product-settings"><ProductPairings /></div></Tabs.Panel>
          </Tabs>
        </Modal.Body>
      </Modal.Dialog>
    </Modal.Container>
  </Modal.Backdrop>
}
