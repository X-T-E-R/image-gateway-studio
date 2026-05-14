import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStore } from '../store'
import { DEFAULT_IMAGES_MODEL } from '../lib/apiProfiles'
import { adminApi, adminApiUrl, type AuthMeResponse, type ManagedInvite, type ManagedOidcConfig, type ManagedProvider, type ManagedQueueSnapshot, type ManagedStats, type ManagedUser } from '../lib/adminApi'
import { buildManagedGatewaySettings, isManagedGatewayProfileActive } from '../lib/managedGatewayProfile'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

type AdminPanelProps = {
  surface?: 'admin' | 'user'
}

type AdminSection = 'overview' | 'providers' | 'queue' | 'users' | 'invites' | 'oidc' | 'stats'

type ProviderDraft = {
  name: string
  baseUrl: string
  model: string
  apiMode: ManagedProvider['apiMode']
  priority: string
  timeout: string
  maxConcurrentRequests: string
  forceResponsesStream: boolean
  responsesStreamPartialImages: string
}

type KeyDraft = {
  name: string
  secret: string
  maxConcurrentRequests: string
}

function Field(props: {
  label: string
  value: string
  onChange: (value: string) => void
  type?: string
  placeholder?: string
  className?: string
  helper?: string
  id?: string
  name?: string
  autoComplete?: string
  required?: boolean
}) {
  return (
    <label className={`block ${props.className ?? ''}`}>
      <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">{props.label}</span>
      <input
        id={props.id}
        name={props.name}
        type={props.type ?? 'text'}
        value={props.value}
        placeholder={props.placeholder}
        autoComplete={props.autoComplete}
        required={props.required}
        onChange={(event) => props.onChange(event.target.value)}
        className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 outline-none transition focus:border-blue-300 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100 dark:focus:border-blue-500/60"
      />
      {props.helper && <span className="mt-1 block text-xs leading-relaxed text-gray-400 dark:text-gray-500">{props.helper}</span>}
    </label>
  )
}

function Card(props: { title: string, description?: string, children: React.ReactNode, action?: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-gray-200/70 bg-white/70 p-4 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.04]">
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-gray-800 dark:text-gray-100">{props.title}</h3>
          {props.description && (
            <p className="mt-1 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{props.description}</p>
          )}
        </div>
        {props.action}
      </div>
      {props.children}
    </section>
  )
}

function StandaloneAdminState(props: { children: React.ReactNode }) {
  return (
    <div className="safe-area-x mx-auto flex min-h-screen max-w-2xl items-center px-4 py-8">
      <div className="w-full">{props.children}</div>
    </div>
  )
}

function PrimaryButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`rounded-xl bg-blue-500 px-3 py-2 text-sm font-medium text-white shadow-sm shadow-blue-500/20 transition hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-50 ${props.className ?? ''}`}
    />
  )
}

function SecondaryButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-200 dark:hover:bg-white/[0.08] ${props.className ?? ''}`}
    />
  )
}

function DangerButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-600 transition hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300 dark:hover:bg-red-500/15 ${props.className ?? ''}`}
    />
  )
}

function toOptionalNumber(value: string): number | null {
  if (!value.trim()) return null
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : null
}

function formatQuota(user: ManagedUser) {
  return user.quotaLimit == null ? `${user.quotaUsed} / ∞` : `${user.quotaUsed} / ${user.quotaLimit}`
}

function providerToDraft(provider: ManagedProvider): ProviderDraft {
  return {
    name: provider.name,
    baseUrl: provider.baseUrl,
    model: provider.model,
    apiMode: provider.apiMode,
    priority: String(provider.priority),
    timeout: String(provider.timeout),
    maxConcurrentRequests: provider.maxConcurrentRequests == null ? '' : String(provider.maxConcurrentRequests),
    forceResponsesStream: provider.forceResponsesStream,
    responsesStreamPartialImages: String(provider.responsesStreamPartialImages),
  }
}

function providerManagedApiMode(provider: ManagedProvider): 'images' | 'responses' {
  if (provider.apiMode === 'responses') return 'responses'
  if (provider.forceResponsesStream && provider.apiMode !== 'images') return 'responses'
  return 'images'
}

function emptyKeyDraft(name = 'default', maxConcurrentRequests = '1'): KeyDraft {
  return { name, secret: '', maxConcurrentRequests }
}

function buildOidcStartUrl(inviteCode: string) {
  const params = new URLSearchParams()
  const normalizedInviteCode = inviteCode.trim()
  if (normalizedInviteCode) params.set('invite', normalizedInviteCode)
  const query = params.toString()
  return adminApiUrl(`/api/auth/oidc/start${query ? `?${query}` : ''}`)
}

const adminSections: Array<{ id: AdminSection, label: string, description: string }> = [
  { id: 'overview', label: 'Overview', description: '会话状态与服务启用' },
  { id: 'providers', label: 'Providers & Keys', description: '生成服务与密钥容量' },
  { id: 'queue', label: 'Queue & Capacity', description: '全局并发与队列状态' },
  { id: 'users', label: 'Users & Quotas', description: '成员状态与额度' },
  { id: 'invites', label: 'Invites', description: '邀请分发与使用状态' },
  { id: 'oidc', label: 'OIDC/Auth', description: '单点登录与注册策略' },
  { id: 'stats', label: 'Stats', description: '请求、额度与分发统计' },
]

function sectionTitle(section: AdminSection) {
  return adminSections.find((item) => item.id === section) ?? adminSections[0]
}

export default function AdminPanel({ surface = 'admin' }: AdminPanelProps) {
  const settings = useStore((state) => state.settings)
  const setSettings = useStore((state) => state.setSettings)
  const showToast = useStore((state) => state.showToast)
  const [loadState, setLoadState] = useState<LoadState>('idle')
  const [error, setError] = useState<string | null>(null)
  const [auth, setAuth] = useState<AuthMeResponse | null>(null)
  const [providers, setProviders] = useState<ManagedProvider[]>([])
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [invites, setInvites] = useState<ManagedInvite[]>([])
  const [oidc, setOidc] = useState<ManagedOidcConfig | null>(null)
  const [stats, setStats] = useState<ManagedStats | null>(null)
  const [queue, setQueue] = useState<ManagedQueueSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [lastInviteCode, setLastInviteCode] = useState<string | null>(null)

  const [bootstrapForm, setBootstrapForm] = useState({ email: '', name: 'Admin', password: '' })
  const [loginForm, setLoginForm] = useState({ email: '', password: '' })
  const [registerForm, setRegisterForm] = useState({ email: '', name: '', password: '', inviteCode: '' })
  const [providerForm, setProviderForm] = useState({
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: DEFAULT_IMAGES_MODEL,
    apiMode: 'both' as ManagedProvider['apiMode'],
    priority: '100',
    timeout: '600',
    maxConcurrentRequests: '',
    forceResponsesStream: false,
    responsesStreamPartialImages: '0',
  })
  const [providerDrafts, setProviderDrafts] = useState<Record<string, ProviderDraft>>({})
  const [keyDrafts, setKeyDrafts] = useState<Record<string, KeyDraft>>({})
  const [keyEditDrafts, setKeyEditDrafts] = useState<Record<string, KeyDraft>>({})
  const [inviteForm, setInviteForm] = useState({ note: '', maxUses: '1', quotaLimit: '', expiresAt: '' })
  const [oidcInviteCode, setOidcInviteCode] = useState('')
  const [oidcSecret, setOidcSecret] = useState('')
  const [clearOidcSecret, setClearOidcSecret] = useState(false)
  const [queueForm, setQueueForm] = useState({ concurrency: '0', maxAttempts: '3' })
  const [activeSection, setActiveSection] = useState<AdminSection>('overview')

  const loadAdminData = useCallback(async () => {
    const [providerData, userData, inviteData, oidcData, statsData, queueData] = await Promise.all([
      adminApi.providers(),
      adminApi.users(),
      adminApi.invites(),
      adminApi.oidc(),
      adminApi.stats(),
      adminApi.queue(),
    ])
    setProviders(providerData.providers)
    setUsers(userData.users)
    setInvites(inviteData.invites)
    setOidc(oidcData.oidc)
    setStats(statsData.stats)
    setQueue(queueData.queue)
    setQueueForm({
      concurrency: String(queueData.queue.settings.concurrency),
      maxAttempts: String(queueData.queue.settings.maxAttempts),
    })
  }, [])

  const clearOwnerData = useCallback(() => {
    setProviders([])
    setUsers([])
    setInvites([])
    setStats(null)
    setQueue(null)
    setLastInviteCode(null)
  }, [])

  const refresh = useCallback(async () => {
    setLoadState('loading')
    setError(null)
    try {
      const nextAuth = await adminApi.me()
      setAuth(nextAuth)
      setOidc(nextAuth.oidc)
      if (nextAuth.user?.role === 'admin') {
        await loadAdminData()
      } else {
        clearOwnerData()
      }
      setLoadState('ready')
    } catch (err) {
      setLoadState('error')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [clearOwnerData, loadAdminData])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const managedProfileActive = useMemo(() => {
    return isManagedGatewayProfileActive(settings)
  }, [settings])

  function setActiveManagedGatewayProfile() {
    const primaryProvider = [...providers].sort((a, b) => a.priority - b.priority)[0]
    const result = buildManagedGatewaySettings(settings, {
      model: primaryProvider?.model || DEFAULT_IMAGES_MODEL,
      timeout: primaryProvider?.timeout || 600,
      apiMode: primaryProvider ? providerManagedApiMode(primaryProvider) : 'images',
    })
    setSettings(result.settings)
    showToast('生成服务已准备好', 'success')
  }

  async function runAction(action: () => Promise<void>, success?: string) {
    setBusy(true)
    setError(null)
    try {
      await action()
      if (success) showToast(success, 'success')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      showToast(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function afterAuth(action: () => Promise<unknown>) {
    await runAction(async () => {
      await action()
      await refresh()
    })
  }

  if ((loadState === 'idle' || loadState === 'loading') && !auth) {
    return (
      <StandaloneAdminState>
        <div className="rounded-2xl bg-gray-50 p-4 text-sm text-gray-500 dark:bg-white/[0.04] dark:text-gray-400">正在连接托管后端...</div>
      </StandaloneAdminState>
    )
  }

  if (loadState === 'error' && !auth) {
    return (
      <StandaloneAdminState>
        <Card title="托管后端不可用" description="托管网关需要运行 Node + SQLite 后端；静态部署仍可继续使用浏览器本地 API 配置。">
          <div className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">{error}</div>
          <SecondaryButton type="button" onClick={() => void refresh()} className="mt-3">重试连接</SecondaryButton>
        </Card>
      </StandaloneAdminState>
    )
  }

  if (auth?.bootstrapRequired) {
    return (
      <StandaloneAdminState>
        <Card title="初始化管理员账号" description="首次运行时创建部署管理员，用于完成服务连接、邀请和额度配置。">
          <form onSubmit={(event) => {
            event.preventDefault()
            void afterAuth(() => adminApi.bootstrap(bootstrapForm))
          }}>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field
                id="admin-bootstrap-email"
                name="email"
                label="管理员邮箱"
                type="email"
                autoComplete="username"
                required
                value={bootstrapForm.email}
                onChange={(email) => setBootstrapForm((form) => ({ ...form, email }))}
              />
              <Field
                id="admin-bootstrap-name"
                name="name"
                label="显示名"
                autoComplete="name"
                value={bootstrapForm.name}
                onChange={(name) => setBootstrapForm((form) => ({ ...form, name }))}
              />
              <Field
                id="admin-bootstrap-password"
                name="new-password"
                label="密码（至少 8 位）"
                type="password"
                autoComplete="new-password"
                required
                value={bootstrapForm.password}
                onChange={(password) => setBootstrapForm((form) => ({ ...form, password }))}
              />
            </div>
            <PrimaryButton type="submit" disabled={busy} className="mt-4">
              创建管理员账号
            </PrimaryButton>
          </form>
          {error && <div className="mt-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">{error}</div>}
        </Card>
      </StandaloneAdminState>
    )
  }

  if (!auth?.user) {
    return (
      <StandaloneAdminState>
        <div className="space-y-4">
          <Card title={surface === 'admin' ? '管理员登录' : '登录'} description={surface === 'admin' ? '登录后进入管理员控制台。' : '登录后即可进入 playground。'}>
            <form onSubmit={(event) => {
              event.preventDefault()
              void afterAuth(() => adminApi.login(loginForm))
            }}>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field
                  id="admin-login-email"
                  name="email"
                  label="邮箱"
                  type="email"
                  autoComplete="username"
                  required
                  value={loginForm.email}
                  onChange={(email) => setLoginForm((form) => ({ ...form, email }))}
                />
                <Field
                  id="admin-login-password"
                  name="password"
                  label="密码"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={loginForm.password}
                  onChange={(password) => setLoginForm((form) => ({ ...form, password }))}
                />
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <PrimaryButton type="submit" disabled={busy}>登录</PrimaryButton>
              </div>
            </form>
            {auth?.oidc.enabled && (
              <div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
                <Field
                  id="admin-oidc-invite"
                  name="oidc-invite"
                  label="OIDC 注册邀请码（可空）"
                  value={oidcInviteCode}
                  placeholder="关闭自动注册时请填写邀请码"
                  autoComplete="one-time-code"
                  onChange={setOidcInviteCode}
                />
                <div className="flex items-end">
                  <SecondaryButton type="button" onClick={() => { window.location.href = buildOidcStartUrl(oidcInviteCode) }}>
                    使用 OIDC 登录 / 注册
                  </SecondaryButton>
                </div>
              </div>
            )}
          </Card>
          {surface !== 'admin' && (
            <Card title="邀请码注册" description="普通用户可以用管理员分发的邀请码注册。">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="邮箱" value={registerForm.email} onChange={(email) => setRegisterForm((form) => ({ ...form, email }))} />
                <Field label="显示名" value={registerForm.name} onChange={(name) => setRegisterForm((form) => ({ ...form, name }))} />
                <Field label="密码" type="password" value={registerForm.password} onChange={(password) => setRegisterForm((form) => ({ ...form, password }))} />
                <Field label="邀请码" value={registerForm.inviteCode} onChange={(inviteCode) => setRegisterForm((form) => ({ ...form, inviteCode }))} />
              </div>
              <PrimaryButton type="button" disabled={busy} onClick={() => void afterAuth(() => adminApi.register(registerForm))} className="mt-4">注册并登录</PrimaryButton>
            </Card>
          )}
          {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">{error}</div>}
        </div>
      </StandaloneAdminState>
    )
  }

  const isAdmin = auth.user.role === 'admin'
  if (surface === 'admin' && !isAdmin) {
    return (
      <StandaloneAdminState>
        <Card title="没有管理员权限" description="这个页面用于管理员配置生成服务、邀请、登录方式、用户额度和统计。">
          <div className="space-y-3 text-sm text-gray-600 dark:text-gray-300">
            <p>当前登录账号：{auth.user.email}</p>
            <p>请回到首页继续生成图片。</p>
            <div className="flex flex-wrap gap-2">
              <SecondaryButton type="button" onClick={() => { window.location.href = '/' }}>返回首页</SecondaryButton>
              <SecondaryButton type="button" disabled={busy} onClick={() => void afterAuth(() => adminApi.logout())}>退出登录</SecondaryButton>
            </div>
          </div>
        </Card>
      </StandaloneAdminState>
    )
  }
  const ordinaryUsers = users.filter((user) => user.role === 'user')
  const ownerUser = users.find((user) => user.role === 'admin')
  const activeSectionInfo = sectionTitle(activeSection)
  const enabledProviders = providers.filter((provider) => provider.enabled).length
  const enabledKeys = providers.reduce((count, provider) => count + provider.keys.filter((key) => key.enabled).length, 0)

  const adminContent = (
    <div className="space-y-4">
      {(!isAdmin || activeSection === 'overview') && <Card
        title={isAdmin ? '生成服务配置' : '我的会话'}
        description={isAdmin
          ? `已登录管理员：${auth.user.email}。在这里配置 Provider、API Key、邀请、OIDC、用户额度和统计。`
          : `已登录：${auth.user.email} · 额度：${formatQuota(auth.user)}。`}
        action={<SecondaryButton type="button" disabled={busy} onClick={() => void afterAuth(() => adminApi.logout())}>退出</SecondaryButton>}
      >
        <div className="flex flex-wrap gap-2">
          <PrimaryButton type="button" disabled={busy} onClick={setActiveManagedGatewayProfile}>
            {managedProfileActive ? '生成服务已启用' : '使用托管生成服务'}
          </PrimaryButton>
          <SecondaryButton type="button" disabled={busy} onClick={() => void refresh()}>
            {isAdmin ? '刷新配置数据' : '刷新会话状态'}
          </SecondaryButton>
        </div>
      </Card>}

      {!isAdmin && (
        <Card title="我的额度" description="如果额度不足，请联系管理员调整。">
          <div className="text-sm text-gray-600 dark:text-gray-300">当前额度：{formatQuota(auth.user)}</div>
        </Card>
      )}

      {isAdmin && (
        <>
          {activeSection === 'providers' && <Card title="共享 Provider 与 API Key 池" description="管理员在这里维护生成服务连接。优先级数字越小越先使用；同一 Provider 下多个 Key 会按可用容量轮询。">
            <div className="grid gap-3 md:grid-cols-7">
              <Field label="名称" value={providerForm.name} onChange={(name) => setProviderForm((form) => ({ ...form, name }))} />
              <Field
                label="接口基础地址"
                value={providerForm.baseUrl}
                placeholder="https://api.openai.com/v1"
                helper="填写兼容 OpenAI 的服务根地址，例如 https://api.openai.com/v1。"
                onChange={(baseUrl) => setProviderForm((form) => ({ ...form, baseUrl }))}
                className="md:col-span-2"
              />
              <Field label="模型" value={providerForm.model} onChange={(model) => setProviderForm((form) => ({ ...form, model }))} />
              <Field label="优先级" type="number" helper="数字越小越先分配；同级按可用容量轮询。" value={providerForm.priority} onChange={(priority) => setProviderForm((form) => ({ ...form, priority }))} />
              <Field label="上游超时（秒）" type="number" helper="后端等待上游生成服务响应的最长秒数。" value={providerForm.timeout} onChange={(timeout) => setProviderForm((form) => ({ ...form, timeout }))} />
              <Field label="Provider 并发上限" type="number" placeholder="空=按 Key 汇总" helper="限制这个 Provider 同时运行的请求数；留空时按 Key 容量汇总。" value={providerForm.maxConcurrentRequests} onChange={(maxConcurrentRequests) => setProviderForm((form) => ({ ...form, maxConcurrentRequests }))} />
            </div>
            <div className="mt-3 flex items-center gap-3">
              <select
                value={providerForm.apiMode}
                onChange={(event) => setProviderForm((form) => ({ ...form, apiMode: event.target.value as ManagedProvider['apiMode'] }))}
                className="rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
              >
                <option value="both">Images + Responses</option>
                <option value="images">Images only</option>
                <option value="responses">Responses only</option>
              </select>
              <label className="inline-flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={providerForm.forceResponsesStream}
                  onChange={(event) => setProviderForm((form) => ({ ...form, forceResponsesStream: event.target.checked }))}
                />
                Responses 强制 SSE
              </label>
              <Field
                label="部分图片事件数"
                type="number"
                helper="仅强制 Responses SSE 时生效，0-3。"
                value={providerForm.responsesStreamPartialImages}
                onChange={(responsesStreamPartialImages) => setProviderForm((form) => ({ ...form, responsesStreamPartialImages }))}
              />
              <PrimaryButton
                type="button"
                disabled={busy}
                onClick={() => void runAction(async () => {
                  await adminApi.createProvider({
                    name: providerForm.name,
                    baseUrl: providerForm.baseUrl,
                    model: providerForm.model,
                    apiMode: providerForm.apiMode,
                    priority: Number(providerForm.priority),
                    timeout: Number(providerForm.timeout),
                    maxConcurrentRequests: toOptionalNumber(providerForm.maxConcurrentRequests),
                    forceResponsesStream: providerForm.forceResponsesStream,
                    responsesStreamPartialImages: Number(providerForm.responsesStreamPartialImages),
                    enabled: true,
                  })
                  await loadAdminData()
                }, 'Provider 已创建')}
              >
                新增 Provider
              </PrimaryButton>
            </div>

            <div className="mt-5 space-y-3">
              {providers.map((provider) => {
                const providerDraft = providerDrafts[provider.id] ?? providerToDraft(provider)
                const keyDraft = keyDrafts[provider.id] ?? emptyKeyDraft()
                return (
                  <div key={provider.id} className="rounded-2xl border border-gray-200/70 bg-gray-50/70 p-3 dark:border-white/[0.08] dark:bg-black/10">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-sm font-semibold text-gray-800 dark:text-gray-100">{provider.name}</div>
                        <div className="text-xs text-gray-500 dark:text-gray-400">{provider.baseUrl} · {provider.model} · 优先级 {provider.priority}</div>
                      </div>
                      <div className="flex gap-2">
                        <SecondaryButton
                          type="button"
                          disabled={busy}
                          onClick={() => void runAction(async () => {
                            await adminApi.updateProvider(provider.id, { enabled: !provider.enabled })
                            await loadAdminData()
                          })}
                        >
                          {provider.enabled ? '停用' : '启用'}
                        </SecondaryButton>
                        <DangerButton
                          type="button"
                          disabled={busy}
                          onClick={() => void runAction(async () => {
                            await adminApi.deleteProvider(provider.id)
                            await loadAdminData()
                          }, 'Provider 已删除')}
                        >
                          删除
                        </DangerButton>
                      </div>
                    </div>
                    <div className="mt-3 grid gap-3 md:grid-cols-7">
                      <Field
                        label="名称"
                        value={providerDraft.name}
                        onChange={(name) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), name },
                        }))}
                      />
                      <Field
                        label="接口基础地址"
                        value={providerDraft.baseUrl}
                        className="md:col-span-2"
                        placeholder="https://api.openai.com/v1"
                        helper="填写兼容 OpenAI 的服务根地址，例如 https://api.openai.com/v1。"
                        onChange={(baseUrl) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), baseUrl },
                        }))}
                      />
                      <Field
                        label="模型"
                        value={providerDraft.model}
                        onChange={(model) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), model },
                        }))}
                      />
                      <Field
                        label="优先级"
                        type="number"
                        helper="数字越小越先分配；同级按可用容量轮询。"
                        value={providerDraft.priority}
                        onChange={(priority) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), priority },
                        }))}
                      />
                      <Field
                        label="上游超时（秒）"
                        type="number"
                        helper="后端等待上游生成服务响应的最长秒数。"
                        value={providerDraft.timeout}
                        onChange={(timeout) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), timeout },
                        }))}
                      />
                      <Field
                        label="Provider 并发上限"
                        type="number"
                        placeholder="空=按 Key 汇总"
                        helper="限制这个 Provider 同时运行的请求数；留空时按 Key 容量汇总。"
                        value={providerDraft.maxConcurrentRequests}
                        onChange={(maxConcurrentRequests) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), maxConcurrentRequests },
                        }))}
                      />
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-3">
                      <select
                        value={providerDraft.apiMode}
                        onChange={(event) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: {
                            ...(drafts[provider.id] ?? providerToDraft(provider)),
                            apiMode: event.target.value as ManagedProvider['apiMode'],
                          },
                        }))}
                        className="rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                      >
                        <option value="both">Images + Responses</option>
                        <option value="images">Images only</option>
                        <option value="responses">Responses only</option>
                      </select>
                      <label className="inline-flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                        <input
                          type="checkbox"
                          checked={providerDraft.forceResponsesStream}
                          onChange={(event) => setProviderDrafts((drafts) => ({
                            ...drafts,
                            [provider.id]: {
                              ...(drafts[provider.id] ?? providerToDraft(provider)),
                              forceResponsesStream: event.target.checked,
                            },
                          }))}
                        />
                        Responses 强制 SSE
                      </label>
                      <Field
                        label="部分图片事件数"
                        type="number"
                        helper="仅强制 Responses SSE 时生效，0-3。"
                        value={providerDraft.responsesStreamPartialImages}
                        onChange={(responsesStreamPartialImages) => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), responsesStreamPartialImages },
                        }))}
                      />
                      <PrimaryButton
                        type="button"
                        disabled={busy}
                        onClick={() => void runAction(async () => {
                          const result = await adminApi.updateProvider(provider.id, {
                            name: providerDraft.name,
                            baseUrl: providerDraft.baseUrl,
                            model: providerDraft.model,
                            apiMode: providerDraft.apiMode,
                            priority: Number(providerDraft.priority),
                            timeout: Number(providerDraft.timeout),
                            maxConcurrentRequests: toOptionalNumber(providerDraft.maxConcurrentRequests),
                            forceResponsesStream: providerDraft.forceResponsesStream,
                            responsesStreamPartialImages: Number(providerDraft.responsesStreamPartialImages),
                          })
                          setProviderDrafts((drafts) => ({
                            ...drafts,
                            [provider.id]: providerToDraft(result.provider),
                          }))
                          await loadAdminData()
                        }, 'Provider 已更新')}
                      >
                        保存 Provider
                      </PrimaryButton>
                      <SecondaryButton
                        type="button"
                        disabled={busy}
                        onClick={() => setProviderDrafts((drafts) => ({
                          ...drafts,
                          [provider.id]: providerToDraft(provider),
                        }))}
                      >
                        重置
                      </SecondaryButton>
                    </div>
                    <div className="mt-4 grid gap-2 md:grid-cols-[1fr_2fr_1fr_auto]">
                      <Field label="Key 名称" value={keyDraft.name} onChange={(name) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), name } }))} />
                      <Field label="API Key" type="password" value={keyDraft.secret} onChange={(secret) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), secret } }))} />
                      <Field label="Key 并发上限" type="number" helper="限制这个 Key 同时运行的请求数，用于避免单个 Key 过载。" value={keyDraft.maxConcurrentRequests} onChange={(maxConcurrentRequests) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), maxConcurrentRequests } }))} />
                      <div className="flex items-end">
                        <PrimaryButton
                          type="button"
                          disabled={busy || !keyDraft.secret.trim()}
                          onClick={() => void runAction(async () => {
                            await adminApi.createKey(provider.id, {
                              ...keyDraft,
                              maxConcurrentRequests: Number(keyDraft.maxConcurrentRequests),
                              enabled: true,
                            })
                            setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: emptyKeyDraft() }))
                            await loadAdminData()
                          }, 'API Key 已添加')}
                        >
                          添加 Key
                        </PrimaryButton>
                      </div>
                    </div>
                    <div className="mt-3 grid gap-2">
                      {provider.keys.length === 0 && <div className="text-xs text-amber-600 dark:text-amber-300">还没有可用 Key，这个 Provider 不会参与分发。</div>}
                      {provider.keys.map((key) => {
                        const keyEditDraft = keyEditDrafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))
                        return (
                        <div key={key.id} className="rounded-xl bg-white px-3 py-3 text-xs text-gray-600 dark:bg-white/[0.04] dark:text-gray-300">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>{key.secretPreview} · 并发 {key.maxConcurrentRequests} · 请求 {key.requestCount} · 失败 {key.failureCount}{key.lastUsedAt ? ` · 最近使用 ${new Date(key.lastUsedAt).toLocaleString()}` : ''}</span>
                            <SecondaryButton
                              type="button"
                              disabled={busy}
                              onClick={() => void runAction(async () => {
                                await adminApi.updateKey(key.id, { enabled: !key.enabled })
                                await loadAdminData()
                              })}
                            >
                              {key.enabled ? '停用' : '启用'}
                            </SecondaryButton>
                            <DangerButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                              await adminApi.deleteKey(key.id)
                              await loadAdminData()
                            })}>删除</DangerButton>
                          </div>
                          <div className="mt-3 grid gap-2 md:grid-cols-[1fr_2fr_1fr_auto]">
                            <Field
                              label="Key 名称"
                              value={keyEditDraft.name}
                              onChange={(name) => setKeyEditDrafts((drafts) => ({
                                ...drafts,
                                [key.id]: { ...(drafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))), name },
                              }))}
                            />
                            <Field
                              label="替换 API Key（留空保持原值）"
                              type="password"
                              value={keyEditDraft.secret}
                              onChange={(secret) => setKeyEditDrafts((drafts) => ({
                                ...drafts,
                                [key.id]: { ...(drafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))), secret },
                              }))}
                            />
                            <Field
                              label="Key 并发上限"
                              type="number"
                              helper="限制这个 Key 同时运行的请求数。"
                              value={keyEditDraft.maxConcurrentRequests}
                              onChange={(maxConcurrentRequests) => setKeyEditDrafts((drafts) => ({
                                ...drafts,
                                [key.id]: { ...(drafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))), maxConcurrentRequests },
                              }))}
                            />
                            <div className="flex items-end gap-2">
                              <PrimaryButton
                                type="button"
                                disabled={busy}
                                onClick={() => void runAction(async () => {
                                  await adminApi.updateKey(key.id, {
                                    name: keyEditDraft.name,
                                    secret: keyEditDraft.secret || undefined,
                                    maxConcurrentRequests: Number(keyEditDraft.maxConcurrentRequests),
                                  })
                                  setKeyEditDrafts((drafts) => ({
                                    ...drafts,
                                    [key.id]: emptyKeyDraft(keyEditDraft.name, keyEditDraft.maxConcurrentRequests),
                                  }))
                                  await loadAdminData()
                                }, 'API Key 已更新')}
                              >
                                保存 Key
                              </PrimaryButton>
                            </div>
                          </div>
                        </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          </Card>}

          {activeSection === 'queue' && <Card title="队列与并发" description="全局并发为 0 时按启用 Provider/Key 容量自动推导；正数会限制同时运行的生成请求。">
            {queue ? (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-5">
                  <Metric label="全局有效并发" value={queue.capacity.effectiveConcurrency} />
                  <Metric label="自动容量" value={queue.capacity.autoCapacity} />
                  <Metric label="运行中" value={queue.capacity.active} />
                  <Metric label="排队中" value={queue.summary.queued} />
                  <Metric label="失败历史" value={queue.summary.failed} />
                </div>
                <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto]">
                  <Field label="全局并发上限（0=自动）" type="number" value={queueForm.concurrency} onChange={(concurrency) => setQueueForm((form) => ({ ...form, concurrency }))} />
                  <Field label="最大路由尝试次数" type="number" value={queueForm.maxAttempts} onChange={(maxAttempts) => setQueueForm((form) => ({ ...form, maxAttempts }))} />
                  <div className="flex items-end">
                    <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                      const result = await adminApi.updateQueue({
                        concurrency: Number(queueForm.concurrency),
                        maxAttempts: Number(queueForm.maxAttempts),
                      })
                      setQueue(result.queue)
                      setQueueForm({
                        concurrency: String(result.queue.settings.concurrency),
                        maxAttempts: String(result.queue.settings.maxAttempts),
                      })
                    }, '队列设置已保存')}>
                      保存队列设置
                    </PrimaryButton>
                  </div>
                </div>
                <MiniTable
                  title="Provider 容量"
                  rows={queue.capacity.routes.map((route) => [
                    route.providerName,
                    `${route.active}/${route.capacity} 运行`,
                    `上限 ${route.maxConcurrentRequests ?? 'Key 汇总'}`,
                  ])}
                />
              </div>
            ) : (
              <div className="text-sm text-gray-500 dark:text-gray-400">暂无队列状态。</div>
            )}
          </Card>}

          {activeSection === 'users' && <Card title="用户与额度" description="这里仅调整普通用户状态和额度；quotaLimit 留空代表不限量。">
            <div className="space-y-2">
              {ownerUser && (
                <div className="rounded-xl border border-blue-100 bg-blue-50/70 p-3 text-sm text-blue-700 dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-200">
                  管理员账号：{ownerUser.email}。
                </div>
              )}
              {ordinaryUsers.length === 0 && (
                <div className="rounded-xl bg-gray-50/80 p-3 text-sm text-gray-500 dark:bg-white/[0.03] dark:text-gray-400">还没有普通用户。创建邀请码或配置 OIDC 后，用户登录即可使用共享网关。</div>
              )}
              {ordinaryUsers.map((user) => (
                <div key={user.id} className="grid gap-2 rounded-xl bg-gray-50/80 p-3 text-sm dark:bg-white/[0.03] md:grid-cols-[1fr_auto_auto_auto]">
                  <div>
                    <div className="font-medium text-gray-800 dark:text-gray-100">{user.email}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">普通用户 · {user.status} · {formatQuota(user)}</div>
                  </div>
                  <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                    const next = window.prompt('设置额度；留空表示不限量', user.quotaLimit == null ? '' : String(user.quotaLimit))
                    if (next === null) return
                    await adminApi.updateUser(user.id, { quotaLimit: toOptionalNumber(next) })
                    await loadAdminData()
                    await refresh()
                  }, '额度已更新')}>改额度</SecondaryButton>
                  <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                    await adminApi.updateUser(user.id, { status: user.status === 'active' ? 'disabled' : 'active' })
                    await loadAdminData()
                  })}>{user.status === 'active' ? '禁用' : '启用'}</SecondaryButton>
                </div>
              ))}
            </div>
          </Card>}

          {activeSection === 'invites' && <Card title="邀请码分发" description="邀请码只在创建时显示完整值；后续只保存哈希和预览。">
            <div className="grid gap-3 md:grid-cols-4">
              <Field label="备注" value={inviteForm.note} onChange={(note) => setInviteForm((form) => ({ ...form, note }))} />
              <Field label="最大使用次数" type="number" value={inviteForm.maxUses} onChange={(maxUses) => setInviteForm((form) => ({ ...form, maxUses }))} />
              <Field label="注册后额度" type="number" value={inviteForm.quotaLimit} onChange={(quotaLimit) => setInviteForm((form) => ({ ...form, quotaLimit }))} />
              <Field label="过期时间 ISO（可空）" value={inviteForm.expiresAt} onChange={(expiresAt) => setInviteForm((form) => ({ ...form, expiresAt }))} />
            </div>
            <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
              const result = await adminApi.createInvite({
                note: inviteForm.note,
                maxUses: toOptionalNumber(inviteForm.maxUses),
                quotaLimit: toOptionalNumber(inviteForm.quotaLimit),
                expiresAt: inviteForm.expiresAt.trim() || null,
              })
              setLastInviteCode(result.invite.code ?? null)
              await loadAdminData()
            }, '邀请码已创建')} className="mt-3">创建邀请码</PrimaryButton>
            {lastInviteCode && (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                <span>新邀请码：<code>{lastInviteCode}</code></span>
                <SecondaryButton type="button" onClick={() => void navigator.clipboard?.writeText(lastInviteCode)}>复制</SecondaryButton>
              </div>
            )}
            <div className="mt-3 space-y-2">
              {invites.map((invite) => (
                <div key={invite.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-gray-50/80 px-3 py-2 text-xs text-gray-600 dark:bg-white/[0.03] dark:text-gray-300">
                  <span>{invite.codePreview} · {invite.note || '无备注'} · {invite.usedCount}/{invite.maxUses ?? '∞'} · 额度 {invite.quotaLimit ?? '∞'}</span>
                  <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                    await adminApi.updateInvite(invite.id, { disabled: !invite.disabled })
                    await loadAdminData()
                  })}>{invite.disabled ? '启用' : '停用'}</SecondaryButton>
                </div>
              ))}
            </div>
          </Card>}

          {activeSection === 'oidc' && <Card title="OIDC 配置" description="支持标准 Authorization Code + PKCE；可设置自动注册或邀请码注册。">
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Issuer" value={oidc?.issuer ?? ''} onChange={(issuer) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), issuer }))} />
              <Field label="Client ID" value={oidc?.clientId ?? ''} onChange={(clientId) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), clientId }))} />
              <Field
                label={`Client Secret（留空保持原值，当前：${oidc?.hasClientSecret ? '已保存' : '未保存'}）`}
                type="password"
                value={oidcSecret}
                onChange={(value) => {
                  setClearOidcSecret(false)
                  setOidcSecret(value)
                }}
              />
              <Field label="Redirect URI（可空自动推断）" value={oidc?.redirectUri ?? ''} onChange={(redirectUri) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), redirectUri }))} />
              <Field label="Scopes" value={oidc?.scopes ?? 'openid email profile'} onChange={(scopes) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), scopes }))} />
              <Field label="默认额度" type="number" value={oidc?.defaultQuota == null ? '' : String(oidc.defaultQuota)} onChange={(value) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), defaultQuota: toOptionalNumber(value) }))} />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={Boolean(oidc?.enabled)} onChange={(event) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), enabled: event.target.checked }))} />
                启用 OIDC
              </label>
              <label className="inline-flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={Boolean(oidc?.allowAutoRegister)} onChange={(event) => setOidc((prev) => ({ ...(prev ?? defaultOidc()), allowAutoRegister: event.target.checked }))} />
                允许 OIDC 自动注册
              </label>
              <label className="inline-flex items-center gap-2 text-sm text-gray-600 dark:text-gray-300">
                <input type="checkbox" checked={clearOidcSecret} onChange={(event) => setClearOidcSecret(event.target.checked)} />
                清除已保存的 Client Secret
              </label>
              <PrimaryButton type="button" disabled={busy || !oidc} onClick={() => void runAction(async () => {
                if (!oidc) return
                await adminApi.updateOidc({ ...oidc, clientSecret: clearOidcSecret ? '' : oidcSecret || undefined })
                setOidcSecret('')
                setClearOidcSecret(false)
                await loadAdminData()
              }, 'OIDC 配置已保存')}>保存 OIDC</PrimaryButton>
            </div>
          </Card>}

          {activeSection === 'stats' && <Card title="统计与分发" description="查看请求量、成功率、额度消耗、Provider/Key/User 分布。">
            {stats ? (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-4">
                  <Metric label="总请求" value={stats.totals.totalRequests} />
                  <Metric label="成功" value={stats.totals.successCount} />
                  <Metric label="额度消耗" value={stats.totals.totalUnits} />
                  <Metric label="平均耗时" value={`${Math.round(stats.totals.averageLatencyMs)}ms`} />
                </div>
                <MiniTable title="Provider 分布" rows={stats.byProvider.map((item) => [item.name, `${item.requests} 次`, `${item.units} 额度`])} />
                <MiniTable title="Key 分布" rows={stats.byKey.map((item) => [item.name, `${item.requests} 次`, `${item.units} 额度`])} />
                <MiniTable title="用户分布" rows={stats.byUser.map((item) => [item.email, `${item.requests} 次`, `${item.units} 额度`])} />
              </div>
            ) : (
              <div className="text-sm text-gray-500 dark:text-gray-400">暂无统计数据。</div>
            )}
          </Card>}
        </>
      )}

      {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">{error}</div>}
    </div>
  )

  if (surface === 'admin' && isAdmin) {
    return (
      <div className="flex min-h-screen flex-col bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100 lg:flex-row">
        <aside className="safe-area-x border-b border-gray-200/70 bg-white/85 px-4 py-4 shadow-sm backdrop-blur dark:border-white/[0.08] dark:bg-gray-950/85 lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-80 lg:flex-col lg:border-b-0 lg:border-r lg:px-5">
          <div className="flex items-start justify-between gap-4 lg:block">
            <div>
              <div className="text-xs font-semibold uppercase tracking-[0.22em] text-blue-500">Managed Gateway</div>
              <h1 className="mt-2 text-xl font-black tracking-tight text-gray-950 dark:text-white">管理员控制台</h1>
              <p className="mt-2 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                {auth.user.email} · {enabledProviders} 个启用 Provider · {enabledKeys} 个启用 Key
              </p>
            </div>
            <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
              Admin
            </span>
          </div>

          <nav className="mt-5 flex gap-2 overflow-x-auto pb-1 lg:block lg:space-y-1 lg:overflow-visible lg:pb-0" aria-label="管理员控制台导航">
            {adminSections.map((section) => {
              const active = activeSection === section.id
              return (
                <button
                  key={section.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setActiveSection(section.id)}
                  className={`min-w-max rounded-2xl px-3 py-2 text-left text-sm transition lg:w-full lg:min-w-0 ${
                    active
                      ? 'bg-blue-500 text-white shadow-sm shadow-blue-500/20'
                      : 'text-gray-600 hover:bg-gray-100 hover:text-gray-950 dark:text-gray-300 dark:hover:bg-white/[0.06] dark:hover:text-white'
                  }`}
                >
                  <span className="block font-bold">{section.label}</span>
                  <span className={`hidden text-xs leading-relaxed lg:block ${active ? 'text-blue-50/85' : 'text-gray-400 dark:text-gray-500'}`}>
                    {section.description}
                  </span>
                </button>
              )
            })}
          </nav>

          <div className="mt-4 flex flex-wrap gap-2 lg:mt-auto lg:grid">
            <SecondaryButton type="button" disabled={busy} onClick={() => void refresh()}>
              刷新
            </SecondaryButton>
            <SecondaryButton type="button" onClick={() => { window.location.href = '/' }}>
              返回 playground
            </SecondaryButton>
            <SecondaryButton type="button" disabled={busy} onClick={() => void afterAuth(() => adminApi.logout())}>
              退出登录
            </SecondaryButton>
          </div>
        </aside>

        <section className="safe-area-x flex-1 px-4 py-6 lg:px-8 lg:py-8">
          <div className="mx-auto max-w-6xl">
            <header className="mb-5">
              <div className="text-xs font-semibold uppercase tracking-[0.2em] text-gray-400 dark:text-gray-500">{activeSectionInfo.label}</div>
              <h2 className="mt-1 text-2xl font-black tracking-tight text-gray-950 dark:text-white">{activeSectionInfo.label}</h2>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{activeSectionInfo.description}</p>
            </header>
            {adminContent}
          </div>
        </section>
      </div>
    )
  }

  return adminContent
}

function defaultOidc(): ManagedOidcConfig {
  return {
    enabled: false,
    issuer: '',
    clientId: '',
    redirectUri: '',
    scopes: 'openid email profile',
    allowAutoRegister: false,
    defaultQuota: null,
    hasClientSecret: false,
  }
}

function Metric(props: { label: string, value: React.ReactNode }) {
  return (
    <div className="rounded-xl bg-gray-50/80 p-3 dark:bg-white/[0.03]">
      <div className="text-xs text-gray-500 dark:text-gray-400">{props.label}</div>
      <div className="mt-1 text-lg font-bold text-gray-800 dark:text-gray-100">{props.value}</div>
    </div>
  )
}

function MiniTable(props: { title: string, rows: string[][] }) {
  return (
    <div>
      <div className="mb-2 text-xs font-bold text-gray-500 dark:text-gray-400">{props.title}</div>
      <div className="overflow-hidden rounded-xl border border-gray-200/70 dark:border-white/[0.08]">
        {props.rows.length === 0 ? (
          <div className="px-3 py-2 text-xs text-gray-500 dark:text-gray-400">暂无数据</div>
        ) : props.rows.map((row, index) => (
          <div key={`${row.join('-')}-${index}`} className="grid grid-cols-3 gap-2 border-b border-gray-200/70 px-3 py-2 text-xs text-gray-600 last:border-b-0 dark:border-white/[0.08] dark:text-gray-300">
            {row.map((cell) => <span key={cell} className="truncate">{cell}</span>)}
          </div>
        ))}
      </div>
    </div>
  )
}
