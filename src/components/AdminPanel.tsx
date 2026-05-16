import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '../store'
import { DEFAULT_IMAGES_MODEL } from '../lib/apiProfiles'
import { adminApi, adminApiUrl, type AuthMeResponse, type ManagedAnnouncement, type ManagedGenerationTask, type ManagedInvite, type ManagedOidcConfig, type ManagedPromptTemplate, type ManagedProvider, type ManagedProviderGroup, type ManagedQueueSnapshot, type ManagedStats, type ManagedStatsRange, type ManagedStorageSummary, type ManagedUser } from '../lib/adminApi'
import { buildManagedGatewaySettings, isManagedGatewayProfileActive } from '../lib/managedGatewayProfile'

type LoadState = 'idle' | 'loading' | 'ready' | 'error'

type AdminPanelProps = {
  surface?: 'admin' | 'user'
}

type AdminSection = 'overview' | 'providers' | 'templates' | 'queue' | 'tasks' | 'announcements' | 'users' | 'invites' | 'oidc' | 'stats'

type ProviderDetailTab = 'connection' | 'routing' | 'keys' | 'advanced'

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
  appendSizeToPrompt: boolean
  groupIds: string[]
}

type KeyDraft = {
  name: string
  secret: string
  maxConcurrentRequests: string
  batchSecrets?: string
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

function TextAreaField(props: {
  label: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
  helper?: string
}) {
  return (
    <label className={`block ${props.className ?? ''}`}>
      <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">{props.label}</span>
      <textarea
        value={props.value}
        placeholder={props.placeholder}
        rows={3}
        onChange={(event) => props.onChange(event.target.value)}
        className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 outline-none transition focus:border-blue-300 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100 dark:focus:border-blue-500/60"
      />
      {props.helper && <span className="mt-1 block text-xs leading-relaxed text-gray-400 dark:text-gray-500">{props.helper}</span>}
    </label>
  )
}

function InlineError(props: { children: React.ReactNode, className?: string }) {
  return (
    <div
      role="alert"
      aria-live="assertive"
      className={`rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300 ${props.className ?? ''}`}
    >
      {props.children}
    </div>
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
    appendSizeToPrompt: provider.appendSizeToPrompt,
    groupIds: provider.groupIds ?? [],
  }
}

function providerManagedApiMode(provider: ManagedProvider): 'images' | 'responses' {
  if (provider.apiMode === 'responses') return 'responses'
  if (provider.forceResponsesStream && provider.apiMode !== 'images') return 'responses'
  return 'images'
}

function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]
}

function emptyKeyDraft(name = 'default', maxConcurrentRequests = '1'): KeyDraft {
  return { name, secret: '', maxConcurrentRequests, batchSecrets: '' }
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
  { id: 'templates', label: 'Templates', description: '共享提示词模板' },
  { id: 'queue', label: 'Queue & Capacity', description: '全局并发与队列状态' },
  { id: 'tasks', label: 'Tasks & Storage', description: '服务端任务与资产占用' },
  { id: 'announcements', label: 'Announcements', description: '站内公告发布' },
  { id: 'users', label: 'Users & Quotas', description: '成员状态与额度' },
  { id: 'invites', label: 'Invites', description: '邀请分发与使用状态' },
  { id: 'oidc', label: 'OIDC/Auth', description: '单点登录与注册策略' },
  { id: 'stats', label: 'Stats', description: '请求、额度与分发统计' },
]

const statsRanges: Array<{ value: ManagedStatsRange, label: string }> = [
  { value: '1h', label: '最近 1 小时' },
  { value: '6h', label: '最近 6 小时' },
  { value: '24h', label: '最近 24 小时' },
  { value: '7d', label: '最近 7 天' },
  { value: '30d', label: '最近 30 天' },
  { value: 'all', label: '全部时间' },
]

const defaultTaskFilters = { status: '', userId: '', groupId: '', templateId: '' }

function isAdminSection(value: string | null): value is AdminSection {
  return Boolean(value && adminSections.some((section) => section.id === value))
}

function isStatsRange(value: string | null): value is ManagedStatsRange {
  return Boolean(value && statsRanges.some((range) => range.value === value))
}

function isProviderDetailTab(value: string | null): value is ProviderDetailTab {
  return value === 'connection' || value === 'routing' || value === 'keys' || value === 'advanced'
}

function readAdminQueryState() {
  if (typeof window === 'undefined') {
    return {
      section: 'overview' as AdminSection,
      statsRange: '24h' as ManagedStatsRange,
      taskFilters: defaultTaskFilters,
      selectedProviderId: null as string | null,
      providerDetailTab: 'connection' as ProviderDetailTab,
    }
  }
  const params = new URLSearchParams(window.location.search)
  const sectionParam = params.get('section')
  const rangeParam = params.get('range')
  const providerTabParam = params.get('providerTab')
  return {
    section: isAdminSection(sectionParam) ? sectionParam : 'overview',
    statsRange: isStatsRange(rangeParam) ? rangeParam : '24h',
    taskFilters: {
      status: params.get('status') ?? '',
      userId: params.get('user') ?? '',
      groupId: params.get('group') ?? '',
      templateId: params.get('template') ?? '',
    },
    selectedProviderId: params.get('provider') || null,
    providerDetailTab: isProviderDetailTab(providerTabParam) ? providerTabParam : 'connection',
  }
}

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
  const [groups, setGroups] = useState<ManagedProviderGroup[]>([])
  const [defaultGroupIds, setDefaultGroupIds] = useState<string[]>([])
  const [sharedTemplates, setSharedTemplates] = useState<ManagedPromptTemplate[]>([])
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [invites, setInvites] = useState<ManagedInvite[]>([])
  const [oidc, setOidc] = useState<ManagedOidcConfig | null>(null)
  const [stats, setStats] = useState<ManagedStats | null>(null)
  const [statsState, setStatsState] = useState<LoadState>('idle')
  const [statsError, setStatsError] = useState<string | null>(null)
  const initialQueryStateRef = useRef(readAdminQueryState())
  const [statsRange, setStatsRange] = useState<ManagedStatsRange>(initialQueryStateRef.current.statsRange)
  const statsRangeRef = useRef<ManagedStatsRange>(initialQueryStateRef.current.statsRange)
  const [queue, setQueue] = useState<ManagedQueueSnapshot | null>(null)
  const [storedTasks, setStoredTasks] = useState<ManagedGenerationTask[]>([])
  const [storageSummary, setStorageSummary] = useState<ManagedStorageSummary | null>(null)
  const [tasksState, setTasksState] = useState<LoadState>('idle')
  const [tasksError, setTasksError] = useState<string | null>(null)
  const [taskFilters, setTaskFilters] = useState(initialQueryStateRef.current.taskFilters)
  const taskFiltersRef = useRef(initialQueryStateRef.current.taskFilters)
  const [announcements, setAnnouncements] = useState<ManagedAnnouncement[]>([])
  const [announcementsState, setAnnouncementsState] = useState<LoadState>('idle')
  const [announcementsError, setAnnouncementsError] = useState<string | null>(null)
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
    appendSizeToPrompt: false,
    groupIds: [] as string[],
  })
  const [groupForm, setGroupForm] = useState({ name: '', description: '' })
  const [templateForm, setTemplateForm] = useState({ name: '', body: '{{prompt}}' })
  const [editingSharedTemplateId, setEditingSharedTemplateId] = useState<string | null>(null)
  const [editingSharedTemplateForm, setEditingSharedTemplateForm] = useState({ name: '', body: '' })
  const [providerDrafts, setProviderDrafts] = useState<Record<string, ProviderDraft>>({})
  const [keyDrafts, setKeyDrafts] = useState<Record<string, KeyDraft>>({})
  const [keyEditDrafts, setKeyEditDrafts] = useState<Record<string, KeyDraft>>({})
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(initialQueryStateRef.current.selectedProviderId)
  const [providerDetailTab, setProviderDetailTab] = useState<ProviderDetailTab>(initialQueryStateRef.current.providerDetailTab)
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [editingGroupForm, setEditingGroupForm] = useState({ name: '', description: '' })
  const [groupEditError, setGroupEditError] = useState<string | null>(null)
  const [editingQuotaUserId, setEditingQuotaUserId] = useState<string | null>(null)
  const [quotaDraft, setQuotaDraft] = useState('')
  const [quotaEditError, setQuotaEditError] = useState<string | null>(null)
  const [inviteForm, setInviteForm] = useState({ note: '', maxUses: '1', quotaLimit: '', expiresAt: '' })
  const [announcementForm, setAnnouncementForm] = useState({
    title: '',
    body: '',
    level: 'info' as ManagedAnnouncement['level'],
    enabled: true,
    startsAt: '',
    endsAt: '',
  })
  const [editingAnnouncementId, setEditingAnnouncementId] = useState<string | null>(null)
  const [oidcInviteCode, setOidcInviteCode] = useState('')
  const [oidcSecret, setOidcSecret] = useState('')
  const [clearOidcSecret, setClearOidcSecret] = useState(false)
  const [queueForm, setQueueForm] = useState({ concurrency: '0', maxAttempts: '3' })
  const [activeSection, setActiveSection] = useState<AdminSection>(initialQueryStateRef.current.section)

  useEffect(() => {
    statsRangeRef.current = statsRange
  }, [statsRange])

  useEffect(() => {
    taskFiltersRef.current = taskFilters
  }, [taskFilters])

  useEffect(() => {
    if (surface !== 'admin' || typeof window === 'undefined') return
    const onPopState = () => {
      const queryState = readAdminQueryState()
      setActiveSection(queryState.section)
      setStatsRange(queryState.statsRange)
      statsRangeRef.current = queryState.statsRange
      setTaskFilters(queryState.taskFilters)
      taskFiltersRef.current = queryState.taskFilters
      setSelectedProviderId(queryState.selectedProviderId)
      setProviderDetailTab(queryState.providerDetailTab)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [surface])

  useEffect(() => {
    if (surface !== 'admin' || typeof window === 'undefined') return
    const url = new URL(window.location.href)
    const params = url.searchParams
    params.set('section', activeSection)
    if (activeSection === 'stats' || statsRange !== '24h') params.set('range', statsRange)
    else params.delete('range')
    if (activeSection === 'tasks') {
      taskFilters.status ? params.set('status', taskFilters.status) : params.delete('status')
      taskFilters.userId ? params.set('user', taskFilters.userId) : params.delete('user')
      taskFilters.groupId ? params.set('group', taskFilters.groupId) : params.delete('group')
      taskFilters.templateId ? params.set('template', taskFilters.templateId) : params.delete('template')
    } else {
      params.delete('status')
      params.delete('user')
      params.delete('group')
      params.delete('template')
    }
    if (activeSection === 'providers') {
      selectedProviderId ? params.set('provider', selectedProviderId) : params.delete('provider')
      providerDetailTab !== 'connection' ? params.set('providerTab', providerDetailTab) : params.delete('providerTab')
    } else {
      params.delete('provider')
      params.delete('providerTab')
    }
    const next = `${url.pathname}${params.toString() ? `?${params.toString()}` : ''}${url.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (next !== current) window.history.replaceState(window.history.state, '', next)
  }, [activeSection, providerDetailTab, selectedProviderId, statsRange, surface, taskFilters])

  const loadStats = useCallback(async (range: ManagedStatsRange) => {
    setStatsState('loading')
    setStatsError(null)
    try {
      const statsData = await adminApi.stats(range)
      setStats(statsData.stats)
      setStatsState('ready')
    } catch (err) {
      setStats(null)
      setStatsState('error')
      setStatsError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const loadTaskAdminData = useCallback(async (filters: typeof taskFilters) => {
    setTasksState('loading')
    setTasksError(null)
    try {
      const normalizedFilters = {
        status: filters.status || undefined,
        userId: filters.userId || undefined,
        groupId: filters.groupId || undefined,
        templateId: filters.templateId || undefined,
      }
      const [taskData, storageData] = await Promise.all([
        adminApi.tasks(normalizedFilters),
        adminApi.storage(),
      ])
      setStoredTasks(taskData.tasks)
      setStorageSummary(storageData.storage)
      setTasksState('ready')
    } catch (err) {
      setStoredTasks([])
      setStorageSummary(null)
      setTasksState('error')
      setTasksError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const loadAnnouncements = useCallback(async () => {
    setAnnouncementsState('loading')
    setAnnouncementsError(null)
    try {
      const announcementData = await adminApi.announcements()
      setAnnouncements(announcementData?.announcements ?? [])
      setAnnouncementsState('ready')
    } catch (err) {
      setAnnouncements([])
      setAnnouncementsState('error')
      setAnnouncementsError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  const loadAdminData = useCallback(async () => {
    const [providerData, userData, inviteData, oidcData, queueData, groupData, defaultGroupData, templateData] = await Promise.all([
      adminApi.providers(),
      adminApi.users(),
      adminApi.invites(),
      adminApi.oidc(),
      adminApi.queue(),
      adminApi.groups(),
      adminApi.defaultGroups(),
      adminApi.templates(),
    ])
    setProviders(providerData.providers)
    setGroups(groupData.groups)
    setDefaultGroupIds(defaultGroupData.groupIds)
    setSharedTemplates(templateData.templates)
    setUsers(userData.users)
    setInvites(inviteData.invites)
    setOidc(oidcData.oidc)
    setQueue(queueData.queue)
    setQueueForm({
      concurrency: String(queueData.queue.settings.concurrency),
      maxAttempts: String(queueData.queue.settings.maxAttempts),
    })
  }, [])

  const clearOwnerData = useCallback(() => {
    setProviders([])
    setGroups([])
    setDefaultGroupIds([])
    setSharedTemplates([])
    setUsers([])
    setInvites([])
    setStats(null)
    setStatsState('idle')
    setStatsError(null)
    setQueue(null)
    setStoredTasks([])
    setStorageSummary(null)
    setTasksState('idle')
    setTasksError(null)
    setAnnouncements([])
    setAnnouncementsState('idle')
    setAnnouncementsError(null)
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
        void loadStats(statsRangeRef.current)
        void loadTaskAdminData(taskFiltersRef.current)
        void loadAnnouncements()
      } else {
        clearOwnerData()
      }
      setLoadState('ready')
    } catch (err) {
      setLoadState('error')
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [clearOwnerData, loadAdminData, loadStats, loadTaskAdminData, loadAnnouncements])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const managedProfileActive = useMemo(() => {
    return isManagedGatewayProfileActive(settings)
  }, [settings])

  const selectedProvider = useMemo(() => {
    return providers.find((provider) => provider.id === selectedProviderId) ?? providers[0] ?? null
  }, [providers, selectedProviderId])

  useEffect(() => {
    if (!providers.length) {
      if (selectedProviderId !== null) setSelectedProviderId(null)
      return
    }
    if (!selectedProviderId || !providers.some((provider) => provider.id === selectedProviderId)) {
      setSelectedProviderId(providers[0].id)
    }
  }, [providers, selectedProviderId])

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
          <InlineError>{error}</InlineError>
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
          {error && <InlineError className="mt-3">{error}</InlineError>}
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
          {error && <InlineError>{error}</InlineError>}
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
  const configuredProviders = providers.filter((provider) => provider.enabled && provider.baseUrl.trim() && provider.model.trim())
  const enabledKeys = providers.reduce((count, provider) => count + provider.keys.filter((key) => key.enabled).length, 0)
  const enabledUsableKeys = providers.reduce((count, provider) => count + (provider.enabled ? provider.keys.filter((key) => key.enabled).length : 0), 0)
  const enabledGroups = groups.filter((group) => group.enabled).length
  const enabledSharedTemplates = sharedTemplates.filter((template) => template.enabled).length
  const now = Date.now()
  const activeInvites = invites.filter((invite) => {
    const hasUsesLeft = invite.maxUses == null || invite.usedCount < invite.maxUses
    const notExpired = !invite.expiresAt || Date.parse(invite.expiresAt) > now
    return !invite.disabled && hasUsesLeft && notExpired
  }).length
  const hasAccessPath = activeInvites > 0 || Boolean(oidc?.enabled)
  const gatewayJobCount = queue
    ? queue.summary.queued + queue.summary.running + queue.summary.succeeded + queue.summary.failed + queue.summary.cancelled + queue.summary.expired
    : 0
  const hasGenerationSignal = storedTasks.length > 0 || gatewayJobCount > 0 || Boolean(stats && stats.totals.totalRequests > 0)
  const monitoringReady = Boolean(queue) && statsState === 'ready' && tasksState === 'ready'
  const ownerSetupSteps = [
    {
      id: 'owner-account',
      label: 'Create the Owner account',
      status: 'done',
      detail: ownerUser
        ? `${ownerUser.email} is the deployment Owner.`
        : `${auth.user.email} is signed in as the deployment Owner.`,
      actions: null,
    },
    {
      id: 'provider',
      label: 'Create and verify a Provider',
      status: configuredProviders.length > 0 ? 'done' : 'pending',
      detail: configuredProviders.length > 0
        ? `${configuredProviders.length} enabled Provider${configuredProviders.length === 1 ? '' : 's'} have a URL and model.`
        : 'Add an enabled Provider with a Base URL, model, API mode, timeout, and routing priority.',
      actions: (
        <SecondaryButton type="button" onClick={() => {
          setActiveSection('providers')
          setProviderDetailTab('connection')
        }}>
          Open Providers
        </SecondaryButton>
      ),
    },
    {
      id: 'keys',
      label: 'Add at least one enabled key',
      status: enabledUsableKeys > 0 ? 'done' : 'pending',
      detail: enabledUsableKeys > 0
        ? `${enabledUsableKeys} enabled key${enabledUsableKeys === 1 ? '' : 's'} can receive gateway traffic.`
        : 'Add one or more enabled API keys; batch paste is available after selecting a Provider.',
      actions: (
        <SecondaryButton type="button" onClick={() => {
          setActiveSection('providers')
          setProviderDetailTab('keys')
        }}>
          Open Keys
        </SecondaryButton>
      ),
    },
    {
      id: 'groups-templates',
      label: 'Configure channels and prompt templates if needed',
      status: enabledGroups > 0 || enabledSharedTemplates > 0 || defaultGroupIds.length > 0 ? 'done' : 'optional',
      detail: enabledGroups > 0 || enabledSharedTemplates > 0
        ? `${enabledGroups} enabled group${enabledGroups === 1 ? '' : 's'} · ${enabledSharedTemplates} enabled shared template${enabledSharedTemplates === 1 ? '' : 's'}.`
        : 'Optional: add user-facing channels, default registration groups, or reusable shared templates.',
      actions: (
        <div className="flex flex-wrap gap-2">
          <SecondaryButton type="button" onClick={() => setActiveSection('providers')}>Open Groups</SecondaryButton>
          <SecondaryButton type="button" onClick={() => setActiveSection('templates')}>Open Templates</SecondaryButton>
        </div>
      ),
    },
    {
      id: 'access',
      label: 'Create invites or enable OIDC',
      status: hasAccessPath ? 'done' : 'pending',
      detail: hasAccessPath
        ? `${activeInvites} active invite${activeInvites === 1 ? '' : 's'} · OIDC ${oidc?.enabled ? 'enabled' : 'disabled'}.`
        : 'Create an invite for the first tester, or configure OIDC/Auth for sign-in and registration.',
      actions: (
        <div className="flex flex-wrap gap-2">
          <SecondaryButton type="button" onClick={() => setActiveSection('invites')}>Open Invites</SecondaryButton>
          <SecondaryButton type="button" onClick={() => setActiveSection('oidc')}>Open OIDC/Auth</SecondaryButton>
        </div>
      ),
    },
    {
      id: 'test-generation',
      label: 'Run a test generation',
      status: hasGenerationSignal ? 'done' : 'pending',
      detail: hasGenerationSignal
        ? 'Gateway activity or stored tasks are visible, so the Owner has a test signal.'
        : 'Open the playground as the Owner, select the managed gateway, and submit a small test prompt.',
      actions: (
        <SecondaryButton type="button" disabled={enabledUsableKeys === 0} onClick={() => {
          setActiveManagedGatewayProfile()
          window.location.href = '/'
        }}>
          Open Playground
        </SecondaryButton>
      ),
    },
    {
      id: 'monitor',
      label: 'Monitor queue, stats, and storage',
      status: monitoringReady ? 'done' : 'pending',
      detail: monitoringReady
        ? 'Queue capacity, gateway stats, and storage summaries have loaded.'
        : 'Review capacity, recent upstream attempts, gateway jobs, and stored task/storage usage.',
      actions: (
        <div className="flex flex-wrap gap-2">
          <SecondaryButton type="button" onClick={() => setActiveSection('queue')}>Open Queue</SecondaryButton>
          <SecondaryButton type="button" onClick={() => setActiveSection('stats')}>Open Stats</SecondaryButton>
          <SecondaryButton type="button" onClick={() => setActiveSection('tasks')}>Open Storage</SecondaryButton>
        </div>
      ),
    },
  ]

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

      {isAdmin && activeSection === 'overview' && (
        <Card
          title="Owner setup checklist"
          description="首次部署后按这个顺序把网关从“已登录”推进到“普通用户可生成”。每一项都会链接到对应管理区。"
        >
          {(enabledProviders === 0 || enabledUsableKeys === 0) && (
            <div
              role="status"
              aria-live="polite"
              className="mb-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200"
            >
              {enabledProviders === 0
                ? 'No enabled Provider is available yet. Ordinary users cannot generate until a Provider and key are enabled.'
                : 'No enabled key is attached to an enabled Provider yet. Add or enable a key before inviting users.'}
            </div>
          )}
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_18rem]">
            <ol aria-label="Owner first-run checklist" className="space-y-3">
              {ownerSetupSteps.map((step, index) => (
                <li
                  key={step.id}
                  className="rounded-2xl border border-gray-200/70 bg-white/75 p-3 dark:border-white/[0.08] dark:bg-white/[0.03]"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 gap-3">
                      <span
                        className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                          step.status === 'done'
                            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-200'
                            : step.status === 'optional'
                              ? 'bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-200'
                              : 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-200'
                        }`}
                        aria-hidden="true"
                      >
                        {step.status === 'done' ? '✓' : index + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="text-sm font-bold text-gray-800 dark:text-gray-100">{step.label}</h4>
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                              step.status === 'done'
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300'
                                : step.status === 'optional'
                                  ? 'bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-300'
                                  : 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300'
                            }`}
                          >
                            {step.status === 'done' ? 'Done' : step.status === 'optional' ? 'Optional' : 'Pending'}
                          </span>
                        </div>
                        <p className="mt-1 text-sm leading-relaxed text-gray-500 dark:text-gray-400">{step.detail}</p>
                      </div>
                    </div>
                    {step.actions && <div className="shrink-0">{step.actions}</div>}
                  </div>
                </li>
              ))}
            </ol>
            <aside className="rounded-2xl border border-blue-100 bg-blue-50/70 p-4 text-sm text-blue-900 dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-100">
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-blue-500 dark:text-blue-300">Readiness</div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <Metric label="Enabled Providers" value={enabledProviders} />
                <Metric label="Enabled Keys" value={enabledUsableKeys} />
                <Metric label="Groups" value={enabledGroups} />
                <Metric label="Templates" value={enabledSharedTemplates} />
              </div>
              <p className="mt-3 leading-relaxed text-blue-700/85 dark:text-blue-200/75">
                The minimum usable path is one verified Provider, one enabled key, and either invites or OIDC for users.
                Groups, templates, stats, and storage make the gateway easier to operate once the first generation works.
              </p>
            </aside>
          </div>
        </Card>
      )}

      {!isAdmin && (
        <Card title="我的额度" description="如果额度不足，请联系管理员调整。">
          <div className="text-sm text-gray-600 dark:text-gray-300">当前额度：{formatQuota(auth.user)}</div>
        </Card>
      )}

      {isAdmin && (
        <>
          {activeSection === 'providers' && <Card
            title="渠道、Provider 与 Key"
            description="先理解用户可选渠道，再从清单选择一个 Provider 做连接、路由、Key 或高级兼容设置。"
            action={
              <PrimaryButton
                type="button"
                disabled={busy}
                onClick={() => void runAction(async () => {
                  const result = await adminApi.createProvider({
                    name: 'New Provider',
                    baseUrl: '',
                    model: DEFAULT_IMAGES_MODEL,
                    apiMode: 'both',
                    priority: 100,
                    timeout: 600,
                    maxConcurrentRequests: null,
                    forceResponsesStream: false,
                    responsesStreamPartialImages: 0,
                    appendSizeToPrompt: false,
                    enabled: true,
                  })
                  setSelectedProviderId(result.provider.id)
                  setProviderDetailTab('connection')
                  await loadAdminData()
                }, 'Provider 已创建，请在右侧详情里编辑')}
              >
                新增 Provider
              </PrimaryButton>
            }
          >
            <div className="grid gap-4 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
              <div className="space-y-4">
                <div className="rounded-2xl border border-blue-100 bg-blue-50/60 p-3 dark:border-blue-500/20 dark:bg-blue-500/10">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-bold text-blue-900 dark:text-blue-100">渠道 / 分组总览</div>
                      <p className="mt-1 text-xs leading-relaxed text-blue-700/80 dark:text-blue-200/75">
                        分组是用户选择的生成渠道；Provider 可以加入多个分组。没有分组时继续按全局 Provider 池分发。
                      </p>
                    </div>
                    <span className="rounded-full bg-white/80 px-3 py-1 text-xs font-semibold text-blue-700 dark:bg-white/[0.08] dark:text-blue-200">
                      {groups.filter((group) => group.enabled).length}/{groups.length} 启用
                    </span>
                  </div>
                  <div className="mt-3 grid gap-2 md:grid-cols-[1fr_1.4fr_auto]">
                    <Field label="分组名称" value={groupForm.name} onChange={(name) => setGroupForm((form) => ({ ...form, name }))} />
                    <Field label="说明" value={groupForm.description} onChange={(description) => setGroupForm((form) => ({ ...form, description }))} />
                    <div className="flex items-end">
                      <PrimaryButton type="button" disabled={busy || !groupForm.name.trim()} onClick={() => void runAction(async () => {
                        await adminApi.createGroup(groupForm)
                        setGroupForm({ name: '', description: '' })
                        await loadAdminData()
                      }, '分组已创建')}>新增分组</PrimaryButton>
                    </div>
                  </div>
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    {groups.map((group) => {
                      const memberCount = providers.filter((provider) => provider.groupIds?.includes(group.id)).length
                      const isEditing = editingGroupId === group.id
                      return (
                        <div key={group.id} className="rounded-xl bg-white/80 p-3 text-xs text-gray-600 shadow-sm dark:bg-white/[0.05] dark:text-gray-300">
                          {isEditing ? (
                            <form
                              className="space-y-3"
                              onSubmit={(event) => {
                                event.preventDefault()
                                const name = editingGroupForm.name.trim()
                                if (!name) {
                                  setGroupEditError('分组名称不能为空。')
                                  return
                                }
                                setGroupEditError(null)
                                void runAction(async () => {
                                  await adminApi.updateGroup(group.id, { name, description: editingGroupForm.description.trim() })
                                  setEditingGroupId(null)
                                  await loadAdminData()
                                }, '分组已更新')
                              }}
                            >
                              <Field label="分组名称" value={editingGroupForm.name} onChange={(name) => setEditingGroupForm((form) => ({ ...form, name }))} required />
                              <TextAreaField label="分组说明" value={editingGroupForm.description} onChange={(description) => setEditingGroupForm((form) => ({ ...form, description }))} />
                              {groupEditError && <InlineError>{groupEditError}</InlineError>}
                              <div className="flex flex-wrap gap-2">
                                <PrimaryButton type="submit" disabled={busy || !editingGroupForm.name.trim()}>
                                  {busy ? '保存中...' : '保存'}
                                </PrimaryButton>
                                <SecondaryButton type="button" disabled={busy} onClick={() => {
                                  setEditingGroupId(null)
                                  setEditingGroupForm({ name: '', description: '' })
                                  setGroupEditError(null)
                                }}>取消</SecondaryButton>
                              </div>
                            </form>
                          ) : (
                            <>
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="truncate font-bold text-gray-800 dark:text-gray-100">{group.name}</div>
                                  <div className="mt-1 line-clamp-2 text-gray-500 dark:text-gray-400">{group.description || '未填写说明'}</div>
                                </div>
                                <span className={`rounded-full px-2 py-0.5 ${group.enabled ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300' : 'bg-gray-100 text-gray-500 dark:bg-white/[0.06] dark:text-gray-400'}`}>
                                  {group.enabled ? '启用' : '停用'}
                                </span>
                              </div>
                              <div className="mt-2 text-gray-500 dark:text-gray-400">{memberCount} 个 Provider</div>
                              <div className="mt-3 flex flex-wrap gap-2">
                                <button type="button" disabled={busy} className="text-blue-600 disabled:opacity-50 dark:text-blue-300" onClick={() => {
                                  setEditingGroupId(group.id)
                                  setEditingGroupForm({ name: group.name, description: group.description ?? '' })
                                  setGroupEditError(null)
                                }}>编辑</button>
                                <button type="button" disabled={busy} className="text-blue-600 disabled:opacity-50 dark:text-blue-300" onClick={() => void runAction(async () => {
                                  await adminApi.updateGroup(group.id, { enabled: !group.enabled })
                                  await loadAdminData()
                                })}>{group.enabled ? '停用' : '启用'}</button>
                                <button type="button" disabled={busy} className="text-red-500 disabled:opacity-50" onClick={() => void runAction(async () => {
                                  await adminApi.deleteGroup(group.id)
                                  if (editingGroupId === group.id) setEditingGroupId(null)
                                  await loadAdminData()
                                }, '分组已删除')}>删除</button>
                              </div>
                            </>
                          )}
                        </div>
                      )
                    })}
                    {groups.length === 0 && (
                      <div className="rounded-xl bg-white/80 px-3 py-2 text-xs text-gray-500 dark:bg-white/[0.05] dark:text-gray-400">还没有渠道分组。</div>
                    )}
                  </div>
                </div>

                <div className="rounded-2xl border border-gray-200/70 bg-gray-50/70 p-3 dark:border-white/[0.08] dark:bg-black/10">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-bold text-gray-800 dark:text-gray-100">Provider 清单</div>
                      <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">{enabledProviders} 个启用 Provider · {enabledKeys} 个启用 Key</div>
                    </div>
                  </div>
                  <div className="mt-3 space-y-2">
                    {providers.map((provider) => {
                      const selected = selectedProvider?.id === provider.id
                      const providerGroups = groups.filter((group) => provider.groupIds?.includes(group.id))
                      return (
                        <button
                          key={provider.id}
                          type="button"
                          onClick={() => {
                            setSelectedProviderId(provider.id)
                            setProviderDetailTab('connection')
                          }}
                          className={`w-full rounded-2xl border p-3 text-left transition ${
                            selected
                              ? 'border-blue-300 bg-white shadow-sm dark:border-blue-500/50 dark:bg-white/[0.08]'
                              : 'border-transparent bg-white/70 hover:border-gray-200 dark:bg-white/[0.03] dark:hover:border-white/[0.08]'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="truncate text-sm font-bold text-gray-800 dark:text-gray-100">{provider.name}</div>
                              <div className="mt-1 truncate text-xs text-gray-500 dark:text-gray-400">{provider.model} · {provider.apiMode} · 优先级 {provider.priority}</div>
                            </div>
                            <span className={`rounded-full px-2 py-0.5 text-xs ${provider.enabled ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300' : 'bg-gray-100 text-gray-500 dark:bg-white/[0.06] dark:text-gray-400'}`}>
                              {provider.enabled ? '启用' : '停用'}
                            </span>
                          </div>
                          <div className="mt-2 flex flex-wrap gap-1">
                            <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] text-gray-500 dark:bg-white/[0.06] dark:text-gray-400">
                              {provider.keys.filter((key) => key.enabled).length}/{provider.keys.length} Key
                            </span>
                            {providerGroups.length ? providerGroups.map((group) => (
                              <span key={group.id} className="rounded-full bg-blue-50 px-2 py-0.5 text-[11px] text-blue-700 dark:bg-blue-500/10 dark:text-blue-200">{group.name}</span>
                            )) : (
                              <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">未分组</span>
                            )}
                          </div>
                        </button>
                      )
                    })}
                    {providers.length === 0 && (
                      <div className="rounded-xl bg-white/70 px-3 py-3 text-sm text-gray-500 dark:bg-white/[0.04] dark:text-gray-400">
                        还没有 Provider。点击“新增 Provider”后在右侧详情里补充连接信息和 Key。
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="rounded-2xl border border-gray-200/70 bg-white/80 p-4 dark:border-white/[0.08] dark:bg-white/[0.04]">
                {selectedProvider ? (() => {
                  const provider = selectedProvider
                  const providerDraft = providerDrafts[provider.id] ?? providerToDraft(provider)
                  const keyDraft = keyDrafts[provider.id] ?? emptyKeyDraft()
                  const saveProvider = async () => {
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
                      appendSizeToPrompt: providerDraft.appendSizeToPrompt,
                      groupIds: providerDraft.groupIds,
                    })
                    setProviderDrafts((drafts) => ({ ...drafts, [provider.id]: providerToDraft(result.provider) }))
                    await loadAdminData()
                  }
                  const setProviderDraftValue = (patch: Partial<ProviderDraft>) => {
                    setProviderDrafts((drafts) => ({
                      ...drafts,
                      [provider.id]: { ...(drafts[provider.id] ?? providerToDraft(provider)), ...patch },
                    }))
                  }
                  return (
                    <div>
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <div className="text-xs font-semibold uppercase tracking-[0.18em] text-gray-400 dark:text-gray-500">Provider Detail</div>
                          <h3 className="mt-1 text-lg font-black text-gray-950 dark:text-white">{provider.name}</h3>
                          <p className="mt-1 text-xs leading-relaxed text-gray-500 dark:text-gray-400">
                            {provider.baseUrl || 'Base URL 未配置'} · {provider.keys.length} 个 Key · {provider.appendSizeToPrompt ? '追加尺寸/比例' : '不改写提示词'}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                            await adminApi.updateProvider(provider.id, { enabled: !provider.enabled })
                            await loadAdminData()
                          })}>{provider.enabled ? '停用' : '启用'}</SecondaryButton>
                          <DangerButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                            await adminApi.deleteProvider(provider.id)
                            setSelectedProviderId(null)
                            await loadAdminData()
                          }, 'Provider 已删除')}>删除</DangerButton>
                        </div>
                      </div>

                      <div className="mt-4 flex gap-2 overflow-x-auto pb-1">
                        {([
                          ['connection', '连接'],
                          ['routing', '渠道与容量'],
                          ['keys', 'API Keys'],
                          ['advanced', '兼容高级项'],
                        ] as Array<[ProviderDetailTab, string]>).map(([id, label]) => (
                          <button
                            key={id}
                            type="button"
                            onClick={() => setProviderDetailTab(id)}
                            className={`min-w-max rounded-xl px-3 py-2 text-sm font-medium transition ${
                              providerDetailTab === id
                                ? 'bg-blue-500 text-white shadow-sm shadow-blue-500/20'
                                : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-white/[0.05] dark:text-gray-300 dark:hover:bg-white/[0.08]'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>

                      {providerDetailTab === 'connection' && (
                        <div className="mt-4 space-y-3">
                          <div className="grid gap-3 md:grid-cols-2">
                            <Field label="名称" value={providerDraft.name} onChange={(name) => setProviderDraftValue({ name })} />
                            <Field label="模型" value={providerDraft.model} onChange={(model) => setProviderDraftValue({ model })} />
                            <Field
                              label="上游根地址（Base URL）"
                              value={providerDraft.baseUrl}
                              className="md:col-span-2"
                              placeholder="https://api.openai.com/v1"
                              helper="通常包含 /v1；网关会拼接 Images 或 Responses 路径。"
                              onChange={(baseUrl) => setProviderDraftValue({ baseUrl })}
                            />
                            <label className="block">
                              <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">API 模式</span>
                              <select
                                value={providerDraft.apiMode}
                                onChange={(event) => setProviderDraftValue({ apiMode: event.target.value as ManagedProvider['apiMode'] })}
                                className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                              >
                                <option value="both">Images + Responses</option>
                                <option value="images">Images only（不可强制流式）</option>
                                <option value="responses">Responses only</option>
                              </select>
                            </label>
                            <Field label="上游超时（秒）" type="number" helper="后端等待上游生成服务响应的最长秒数。" value={providerDraft.timeout} onChange={(timeout) => setProviderDraftValue({ timeout })} />
                          </div>
                          <div className="flex flex-wrap justify-end gap-2">
                            <SecondaryButton type="button" disabled={busy} onClick={() => setProviderDrafts((drafts) => ({ ...drafts, [provider.id]: providerToDraft(provider) }))}>重置</SecondaryButton>
                            <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(saveProvider, 'Provider 已更新')}>保存连接</PrimaryButton>
                          </div>
                        </div>
                      )}

                      {providerDetailTab === 'routing' && (
                        <div className="mt-4 space-y-4">
                          <div className="grid gap-3 md:grid-cols-2">
                            <Field label="优先级" type="number" helper="数字越小越先分配；同级按可用容量轮询。" value={providerDraft.priority} onChange={(priority) => setProviderDraftValue({ priority })} />
                            <Field label="Provider 并发上限" type="number" placeholder="空=按 Key 汇总" helper="限制这个 Provider 同时运行的请求数；留空时按 Key 容量汇总。" value={providerDraft.maxConcurrentRequests} onChange={(maxConcurrentRequests) => setProviderDraftValue({ maxConcurrentRequests })} />
                          </div>
                          <div>
                            <div className="text-xs font-bold text-gray-500 dark:text-gray-400">加入渠道 / 分组</div>
                            {groups.length > 0 ? (
                              <div className="mt-2 flex flex-wrap gap-2">
                                {groups.map((group) => (
                                  <label key={group.id} className="inline-flex items-center gap-2 rounded-full bg-gray-100 px-3 py-1 text-xs text-gray-600 dark:bg-white/[0.06] dark:text-gray-300">
                                    <input
                                      type="checkbox"
                                      checked={providerDraft.groupIds.includes(group.id)}
                                      onChange={() => setProviderDraftValue({ groupIds: toggleId(providerDraft.groupIds, group.id) })}
                                    />
                                    {group.name}{!group.enabled ? '（停用）' : ''}
                                  </label>
                                ))}
                              </div>
                            ) : (
                              <div className="mt-2 rounded-xl bg-gray-50 px-3 py-2 text-xs text-gray-500 dark:bg-white/[0.03] dark:text-gray-400">暂无渠道；未分组 Provider 会继续参与旧版全局分发。</div>
                            )}
                          </div>
                          <label className="flex items-start gap-2 rounded-xl bg-gray-50 p-3 text-sm text-gray-600 dark:bg-white/[0.03] dark:text-gray-300">
                            <input
                              className="mt-1"
                              type="checkbox"
                              checked={providerDraft.appendSizeToPrompt}
                              onChange={(event) => setProviderDraftValue({ appendSizeToPrompt: event.target.checked })}
                            />
                            <span>
                              <span className="block font-medium text-gray-800 dark:text-gray-100">向上游提示词追加尺寸/比例说明</span>
                              <span className="mt-1 block text-xs text-gray-500 dark:text-gray-400">适合不稳定遵循 size/ratio 参数的上游；只影响发给该 Provider 的请求。</span>
                            </span>
                          </label>
                          <div className="flex flex-wrap justify-end gap-2">
                            <SecondaryButton type="button" disabled={busy} onClick={() => setProviderDrafts((drafts) => ({ ...drafts, [provider.id]: providerToDraft(provider) }))}>重置</SecondaryButton>
                            <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(saveProvider, 'Provider 路由已更新')}>保存路由</PrimaryButton>
                          </div>
                        </div>
                      )}

                      {providerDetailTab === 'advanced' && (
                        <div className="mt-4 space-y-4">
                          <div className="rounded-xl bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
                            Images API 请求保持非流式；Responses 强制 SSE 只影响 Responses 路由，适合规避部分上游空闲断开的长任务。
                          </div>
                          <label className="flex items-start gap-2 rounded-xl bg-gray-50 p-3 text-sm text-gray-600 dark:bg-white/[0.03] dark:text-gray-300">
                            <input
                              className="mt-1"
                              type="checkbox"
                              checked={providerDraft.forceResponsesStream}
                              onChange={(event) => setProviderDraftValue({ forceResponsesStream: event.target.checked })}
                            />
                            <span>
                              <span className="block font-medium text-gray-800 dark:text-gray-100">Responses 强制 SSE</span>
                              <span className="mt-1 block text-xs text-gray-500 dark:text-gray-400">仅在 Provider 允许 Responses 时生效，不会把 Images API 改成流式。</span>
                            </span>
                          </label>
                          <Field
                            label="部分图片事件数"
                            type="number"
                            helper="仅 Provider 走 Responses 且启用强制 SSE 时生效，0-3。"
                            value={providerDraft.responsesStreamPartialImages}
                            onChange={(responsesStreamPartialImages) => setProviderDraftValue({ responsesStreamPartialImages })}
                          />
                          <div className="flex flex-wrap justify-end gap-2">
                            <SecondaryButton type="button" disabled={busy} onClick={() => setProviderDrafts((drafts) => ({ ...drafts, [provider.id]: providerToDraft(provider) }))}>重置</SecondaryButton>
                            <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(saveProvider, 'Provider 高级设置已更新')}>保存高级设置</PrimaryButton>
                          </div>
                        </div>
                      )}

                      {providerDetailTab === 'keys' && (
                        <div className="mt-4 space-y-4">
                          <div className="grid gap-3 rounded-2xl bg-gray-50/80 p-3 dark:bg-white/[0.03] md:grid-cols-[1fr_1.5fr_1fr_auto]">
                            <Field label="Key 名称" value={keyDraft.name} onChange={(name) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), name } }))} />
                            <Field label="API Key" type="password" value={keyDraft.secret} onChange={(secret) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), secret } }))} />
                            <Field label="Key 并发上限" type="number" value={keyDraft.maxConcurrentRequests} onChange={(maxConcurrentRequests) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), maxConcurrentRequests } }))} />
                            <div className="flex items-end">
                              <PrimaryButton type="button" disabled={busy || !keyDraft.secret.trim()} onClick={() => void runAction(async () => {
                                await adminApi.createKey(provider.id, {
                                  name: keyDraft.name,
                                  secret: keyDraft.secret,
                                  maxConcurrentRequests: Number(keyDraft.maxConcurrentRequests || '1'),
                                  enabled: true,
                                })
                                setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: emptyKeyDraft() }))
                                await loadAdminData()
                              }, 'API Key 已添加')}>添加 Key</PrimaryButton>
                            </div>
                          </div>
                          <div className="grid gap-3 rounded-2xl bg-gray-50/80 p-3 dark:bg-white/[0.03] md:grid-cols-[minmax(0,1fr)_1fr_auto]">
                            <TextAreaField
                              label="批量添加 Key（一行一个）"
                              value={keyDraft.batchSecrets ?? ''}
                              helper="提交后只返回脱敏预览，不会显示明文。"
                              onChange={(batchSecrets) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), batchSecrets } }))}
                            />
                            <Field label="批量 Key 并发上限" type="number" value={keyDraft.maxConcurrentRequests} onChange={(maxConcurrentRequests) => setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: { ...(drafts[provider.id] ?? keyDraft), maxConcurrentRequests } }))} />
                            <div className="flex items-end">
                              <PrimaryButton type="button" disabled={busy || !(keyDraft.batchSecrets ?? '').trim()} onClick={() => void runAction(async () => {
                                await adminApi.createKeysBatch(provider.id, {
                                  secrets: keyDraft.batchSecrets ?? '',
                                  maxConcurrentRequests: Number(keyDraft.maxConcurrentRequests || '1'),
                                  enabled: true,
                                })
                                setKeyDrafts((drafts) => ({ ...drafts, [provider.id]: emptyKeyDraft() }))
                                await loadAdminData()
                              }, '批量 Key 已添加')}>批量添加</PrimaryButton>
                            </div>
                          </div>
                          <div className="space-y-2">
                            {provider.keys.length === 0 && <div className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">还没有可用 Key，这个 Provider 不会参与分发。</div>}
                            {provider.keys.map((key) => {
                              const keyEditDraft = keyEditDrafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))
                              return (
                                <details key={key.id} className="rounded-xl bg-gray-50/80 p-3 text-xs text-gray-600 open:ring-1 open:ring-blue-200 dark:bg-white/[0.03] dark:text-gray-300 dark:open:ring-blue-500/30">
                                  <summary className="cursor-pointer list-none">
                                    <div className="inline-flex w-full flex-wrap items-center justify-between gap-2">
                                      <span className="font-medium text-gray-800 dark:text-gray-100">{key.name} · {key.secretPreview}</span>
                                      <span>{key.enabled ? '启用' : '停用'} · 并发 {key.maxConcurrentRequests} · 请求 {key.requestCount} · 失败 {key.failureCount}</span>
                                    </div>
                                  </summary>
                                  <div className="mt-3 grid gap-2 md:grid-cols-[1fr_1.5fr_1fr_auto_auto]">
                                    <Field label="Key 名称" value={keyEditDraft.name} onChange={(name) => setKeyEditDrafts((drafts) => ({ ...drafts, [key.id]: { ...(drafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))), name } }))} />
                                    <Field label="替换 API Key（留空保持原值）" type="password" value={keyEditDraft.secret} onChange={(secret) => setKeyEditDrafts((drafts) => ({ ...drafts, [key.id]: { ...(drafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))), secret } }))} />
                                    <Field label="Key 并发上限" type="number" value={keyEditDraft.maxConcurrentRequests} onChange={(maxConcurrentRequests) => setKeyEditDrafts((drafts) => ({ ...drafts, [key.id]: { ...(drafts[key.id] ?? emptyKeyDraft(key.name, String(key.maxConcurrentRequests))), maxConcurrentRequests } }))} />
                                    <div className="flex items-end">
                                      <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                                        await adminApi.updateKey(key.id, {
                                          name: keyEditDraft.name,
                                          secret: keyEditDraft.secret || undefined,
                                          maxConcurrentRequests: Number(keyEditDraft.maxConcurrentRequests || '1'),
                                        })
                                        setKeyEditDrafts((drafts) => ({ ...drafts, [key.id]: emptyKeyDraft(keyEditDraft.name, keyEditDraft.maxConcurrentRequests) }))
                                        await loadAdminData()
                                      }, 'API Key 已更新')}>保存</PrimaryButton>
                                    </div>
                                    <div className="flex items-end gap-2">
                                      <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                                        await adminApi.updateKey(key.id, { enabled: !key.enabled })
                                        await loadAdminData()
                                      })}>{key.enabled ? '停用' : '启用'}</SecondaryButton>
                                      <DangerButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                                        await adminApi.deleteKey(key.id)
                                        await loadAdminData()
                                      })}>删除</DangerButton>
                                    </div>
                                  </div>
                                  {key.lastUsedAt && <div className="mt-2 text-gray-500 dark:text-gray-400">最近使用：{new Date(key.lastUsedAt).toLocaleString()}</div>}
                                </details>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })() : (
                  <div className="rounded-xl bg-gray-50 px-3 py-8 text-center text-sm text-gray-500 dark:bg-white/[0.03] dark:text-gray-400">
                    选择左侧 Provider，或先新增一个 Provider。
                  </div>
                )}
              </div>
            </div>
          </Card>}

          {activeSection === 'templates' && <Card title="共享提示词模板" description="管理员维护所有用户可选择的公共模板。模板只在提交前渲染，不会改写输入框里的原始提示词。">
            <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
              <Field label="模板名称" value={templateForm.name} onChange={(name) => setTemplateForm((form) => ({ ...form, name }))} />
              <TextAreaField
                label="模板内容"
                value={templateForm.body}
                onChange={(body) => setTemplateForm((form) => ({ ...form, body }))}
                helper="支持 {{prompt}}、{{size}}、{{ratio}}、{{quality}}、{{output_format}}、{{n}}；未知占位符会保留。"
              />
              <div className="flex items-end">
                <PrimaryButton type="button" disabled={busy || !templateForm.name.trim()} onClick={() => void runAction(async () => {
                  await adminApi.createSharedTemplate(templateForm)
                  setTemplateForm({ name: '', body: '{{prompt}}' })
                  await loadAdminData()
                }, '共享模板已创建')}>新增模板</PrimaryButton>
              </div>
            </div>
            <div className="mt-4 space-y-2">
              {sharedTemplates.map((template) => {
                const isEditing = editingSharedTemplateId === template.id
                return (
                  <div key={template.id} className="rounded-2xl border border-gray-200/70 bg-gray-50/70 p-3 text-xs text-gray-600 dark:border-white/[0.08] dark:bg-black/10 dark:text-gray-300">
                    {isEditing ? (
                      <div className="space-y-3">
                        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                          <Field
                            label="模板名称"
                            value={editingSharedTemplateForm.name}
                            onChange={(name) => setEditingSharedTemplateForm((form) => ({ ...form, name }))}
                          />
                          <TextAreaField
                            label="模板内容"
                            value={editingSharedTemplateForm.body}
                            onChange={(body) => setEditingSharedTemplateForm((form) => ({ ...form, body }))}
                          />
                        </div>
                        <div className="flex flex-wrap justify-end gap-2">
                          <SecondaryButton
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setEditingSharedTemplateId(null)
                              setEditingSharedTemplateForm({ name: '', body: '' })
                            }}
                          >
                            取消
                          </SecondaryButton>
                          <PrimaryButton type="button" disabled={busy || !editingSharedTemplateForm.name.trim()} onClick={() => void runAction(async () => {
                            await adminApi.updateSharedTemplate(template.id, {
                              name: editingSharedTemplateForm.name.trim(),
                              body: editingSharedTemplateForm.body,
                            })
                            setEditingSharedTemplateId(null)
                            setEditingSharedTemplateForm({ name: '', body: '' })
                            await loadAdminData()
                          }, '共享模板已更新')}>保存修改</PrimaryButton>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-semibold text-gray-800 dark:text-gray-100">{template.name} · {template.enabled ? '启用' : '停用'}</div>
                          <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap rounded-xl bg-white/70 p-2 font-mono text-[11px] leading-relaxed text-gray-500 dark:bg-white/[0.04] dark:text-gray-400">{template.body}</pre>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <SecondaryButton
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setEditingSharedTemplateId(template.id)
                              setEditingSharedTemplateForm({ name: template.name, body: template.body })
                            }}
                          >
                            编辑
                          </SecondaryButton>
                          <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                            await adminApi.updateSharedTemplate(template.id, { enabled: !template.enabled })
                            await loadAdminData()
                          })}>{template.enabled ? '停用' : '启用'}</SecondaryButton>
                          <DangerButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                            await adminApi.deleteSharedTemplate(template.id)
                            if (editingSharedTemplateId === template.id) {
                              setEditingSharedTemplateId(null)
                              setEditingSharedTemplateForm({ name: '', body: '' })
                            }
                            await loadAdminData()
                          }, '共享模板已删除')}>删除</DangerButton>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
              {sharedTemplates.length === 0 && (
                <div className="rounded-xl bg-gray-50 px-3 py-2 text-sm text-gray-500 dark:bg-white/[0.04] dark:text-gray-400">还没有共享模板。</div>
              )}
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

          {activeSection === 'tasks' && <Card
            title="服务端任务与存储"
            description="用于查看托管模式下已持久化的任务、渠道/模板来源和资产占用；后端未启用该 API 时会在这里显示降级状态。"
            action={<SecondaryButton type="button" disabled={tasksState === 'loading'} onClick={() => void loadTaskAdminData(taskFilters)}>{tasksState === 'loading' ? '刷新中...' : '刷新任务'}</SecondaryButton>}
          >
            {tasksError && (
              <div role="status" aria-live="polite" className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
                服务端任务/存储 API 暂不可用：{tasksError}。这不会影响 Provider、队列或用户管理。
              </div>
            )}
            <div className="grid gap-3 md:grid-cols-4">
              <Field label="状态过滤" value={taskFilters.status} placeholder="done / error / running" onChange={(status) => setTaskFilters((filters) => ({ ...filters, status }))} />
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">用户</span>
                <select
                  value={taskFilters.userId}
                  onChange={(event) => setTaskFilters((filters) => ({ ...filters, userId: event.target.value }))}
                  className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                >
                  <option value="">全部用户</option>
                  {ordinaryUsers.map((user) => <option key={user.id} value={user.id}>{user.email}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">渠道</span>
                <select
                  value={taskFilters.groupId}
                  onChange={(event) => setTaskFilters((filters) => ({ ...filters, groupId: event.target.value }))}
                  className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                >
                  <option value="">全部渠道</option>
                  {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">模板</span>
                <select
                  value={taskFilters.templateId}
                  onChange={(event) => setTaskFilters((filters) => ({ ...filters, templateId: event.target.value }))}
                  className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                >
                  <option value="">全部模板</option>
                  {sharedTemplates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
                </select>
              </label>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <PrimaryButton type="button" disabled={tasksState === 'loading'} onClick={() => void loadTaskAdminData(taskFilters)}>应用过滤</PrimaryButton>
              <SecondaryButton type="button" onClick={() => {
                const empty = { status: '', userId: '', groupId: '', templateId: '' }
                setTaskFilters(empty)
                void loadTaskAdminData(empty)
              }}>清空过滤</SecondaryButton>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-4">
              <Metric label="任务总数" value={storageSummary?.totals.tasks ?? storedTasks.length} />
              <Metric label="活跃任务" value={storedTasks.filter((task) => task.status === 'running' || task.status === 'queued').length || '—'} />
              <Metric label="资产数量" value={storageSummary?.totals.assets ?? '—'} />
              <Metric label="存储占用" value={formatBytes(storageSummary?.totals.bytes)} />
            </div>
            <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <MiniTable title="状态分布" rows={(storageSummary?.byStatus ?? []).map((row) => [row.status, `${row.count} 个任务`])} />
              <MiniTable title="用户分布" rows={(storageSummary?.byUser ?? []).map((row) => [row.email ?? row.userId ?? 'unknown', `${row.tasks} 个任务`])} />
            </div>
            <div className="mt-4 space-y-2">
              {storedTasks.map((task) => (
                <div key={task.id} className="rounded-xl bg-gray-50/80 p-3 text-sm dark:bg-white/[0.03]">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-gray-800 dark:text-gray-100">{task.id}</div>
                      <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {task.status} · {task.userEmail ?? task.userId ?? 'unknown user'} · 渠道 {task.gatewayGroupName ?? task.gateway_group_name ?? task.groupName ?? task.gatewayGroupId ?? task.gateway_group_id ?? task.groupId ?? '—'} · 模板 {task.promptTemplateName ?? task.prompt_template_name ?? task.templateName ?? task.promptTemplateId ?? task.prompt_template_id ?? task.templateId ?? '—'}
                      </div>
                      <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {task.createdAt ?? task.created_at ?? '—'} · {task.assets?.length ?? 0} 资产 · {formatBytes(task.assets?.reduce((sum, asset) => sum + (asset.bytes || 0), 0))}
                      </div>
                    </div>
                    <DangerButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                      await adminApi.deleteAdminTask(task.id)
                      await loadTaskAdminData(taskFilters)
                    }, '任务已删除')}>删除</DangerButton>
                  </div>
                </div>
              ))}
              {storedTasks.length === 0 && (
                <div className="rounded-xl bg-gray-50 px-3 py-3 text-sm text-gray-500 dark:bg-white/[0.03] dark:text-gray-400">
                  {tasksState === 'loading' ? '正在加载任务...' : '暂无服务端任务记录，或后端尚未启用任务存储 API。'}
                </div>
              )}
            </div>
          </Card>}

          {activeSection === 'announcements' && <Card
            title="公告管理"
            description="创建、发布或停用登录用户可见的站内公告。时间字段使用 ISO 字符串；留空表示不限制。"
            action={<SecondaryButton type="button" disabled={announcementsState === 'loading'} onClick={() => void loadAnnouncements()}>{announcementsState === 'loading' ? '刷新中...' : '刷新公告'}</SecondaryButton>}
          >
            {announcementsError && (
              <div role="status" aria-live="polite" className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
                公告 API 暂不可用：{announcementsError}。其他管理功能不受影响。
              </div>
            )}
            <div className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_auto]">
              <Field label="标题" value={announcementForm.title} onChange={(title) => setAnnouncementForm((form) => ({ ...form, title }))} />
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-500 dark:text-gray-400">等级</span>
                <select
                  value={announcementForm.level}
                  onChange={(event) => setAnnouncementForm((form) => ({ ...form, level: event.target.value as ManagedAnnouncement['level'] }))}
                  className="w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                >
                  <option value="info">info</option>
                  <option value="success">success</option>
                  <option value="warning">warning</option>
                  <option value="error">error</option>
                </select>
              </label>
              <label className="flex items-end gap-2 text-sm text-gray-600 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={announcementForm.enabled}
                  onChange={(event) => setAnnouncementForm((form) => ({ ...form, enabled: event.target.checked }))}
                />
                启用
              </label>
              <div className="flex items-end">
                <PrimaryButton type="button" disabled={busy || !announcementForm.title.trim()} onClick={() => void runAction(async () => {
                  const payload = {
                    title: announcementForm.title.trim(),
                    body: announcementForm.body,
                    level: announcementForm.level,
                    enabled: announcementForm.enabled,
                    startsAt: announcementForm.startsAt.trim() || null,
                    endsAt: announcementForm.endsAt.trim() || null,
                  }
                  if (editingAnnouncementId) {
                    await adminApi.updateAnnouncement(editingAnnouncementId, payload)
                  } else {
                    await adminApi.createAnnouncement(payload)
                  }
                  setAnnouncementForm({ title: '', body: '', level: 'info', enabled: true, startsAt: '', endsAt: '' })
                  setEditingAnnouncementId(null)
                  await loadAnnouncements()
                }, editingAnnouncementId ? '公告已更新' : '公告已创建')}>{editingAnnouncementId ? '保存公告' : '新增公告'}</PrimaryButton>
              </div>
              <TextAreaField label="正文" value={announcementForm.body} className="md:col-span-2" onChange={(body) => setAnnouncementForm((form) => ({ ...form, body }))} />
              <Field label="开始时间 ISO（可空）" value={announcementForm.startsAt} onChange={(startsAt) => setAnnouncementForm((form) => ({ ...form, startsAt }))} />
              <Field label="结束时间 ISO（可空）" value={announcementForm.endsAt} onChange={(endsAt) => setAnnouncementForm((form) => ({ ...form, endsAt }))} />
            </div>
            {editingAnnouncementId && (
              <SecondaryButton type="button" className="mt-3" onClick={() => {
                setEditingAnnouncementId(null)
                setAnnouncementForm({ title: '', body: '', level: 'info', enabled: true, startsAt: '', endsAt: '' })
              }}>取消编辑</SecondaryButton>
            )}
            <div className="mt-4 space-y-2">
              {announcements.map((announcement) => (
                <div key={announcement.id} className="rounded-xl bg-gray-50/80 p-3 text-sm dark:bg-white/[0.03]">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-semibold text-gray-800 dark:text-gray-100">{announcement.title} · {announcement.level} · {announcement.enabled ? '启用' : '停用'}</div>
                      <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-gray-500 dark:text-gray-400">{announcement.body || '无正文'}</p>
                      <div className="mt-1 text-xs text-gray-400 dark:text-gray-500">
                        {announcement.startsAt || '立即'} → {announcement.endsAt || '不限'} · 更新 {announcement.updatedAt}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <SecondaryButton type="button" disabled={busy} onClick={() => {
                        setEditingAnnouncementId(announcement.id)
                        setAnnouncementForm({
                          title: announcement.title,
                          body: announcement.body,
                          level: announcement.level,
                          enabled: announcement.enabled,
                          startsAt: announcement.startsAt ?? '',
                          endsAt: announcement.endsAt ?? '',
                        })
                      }}>编辑</SecondaryButton>
                      <SecondaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                        await adminApi.updateAnnouncement(announcement.id, { enabled: !announcement.enabled })
                        await loadAnnouncements()
                      })}>{announcement.enabled ? '停用' : '启用'}</SecondaryButton>
                      <DangerButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                        await adminApi.deleteAnnouncement(announcement.id)
                        if (editingAnnouncementId === announcement.id) {
                          setEditingAnnouncementId(null)
                          setAnnouncementForm({ title: '', body: '', level: 'info', enabled: true, startsAt: '', endsAt: '' })
                        }
                        await loadAnnouncements()
                      }, '公告已删除')}>删除</DangerButton>
                    </div>
                  </div>
                </div>
              ))}
              {announcements.length === 0 && (
                <div className="rounded-xl bg-gray-50 px-3 py-3 text-sm text-gray-500 dark:bg-white/[0.03] dark:text-gray-400">
                  {announcementsState === 'loading' ? '正在加载公告...' : '暂无公告，或后端尚未启用公告 API。'}
                </div>
              )}
            </div>
          </Card>}

          {activeSection === 'users' && <Card title="用户、额度与分组" description="这里仅调整普通用户状态、额度和可用网关分组；不会改变用户角色。">
            <div className="space-y-2">
              {ownerUser && (
                <div className="rounded-xl border border-blue-100 bg-blue-50/70 p-3 text-sm text-blue-700 dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-200">
                  管理员账号：{ownerUser.email}。
                </div>
              )}
              {groups.length > 0 && (
                <div className="rounded-xl bg-gray-50/80 p-3 text-sm dark:bg-white/[0.03]">
                  <div className="font-medium text-gray-800 dark:text-gray-100">新用户默认分组</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {groups.map((group) => (
                      <label key={group.id} className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-xs text-gray-600 dark:bg-white/[0.04] dark:text-gray-300">
                        <input
                          type="checkbox"
                          checked={defaultGroupIds.includes(group.id)}
                          onChange={() => setDefaultGroupIds((ids) => toggleId(ids, group.id))}
                        />
                        {group.name}
                      </label>
                    ))}
                    <PrimaryButton type="button" disabled={busy} onClick={() => void runAction(async () => {
                      const result = await adminApi.updateDefaultGroups({ groupIds: defaultGroupIds })
                      setDefaultGroupIds(result.groupIds)
                    }, '默认注册分组已保存')}>保存默认分组</PrimaryButton>
                  </div>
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
                    {groups.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-2">
                        {groups.map((group) => (
                          <label key={group.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-1 text-xs text-gray-600 dark:bg-white/[0.04] dark:text-gray-300">
                            <input
                              type="checkbox"
                              checked={user.groupIds?.includes(group.id) ?? false}
                              onChange={() => void runAction(async () => {
                                const nextGroupIds = toggleId(user.groupIds ?? [], group.id)
                                const nextDefault = nextGroupIds.includes(user.defaultGroupId ?? '') ? user.defaultGroupId : nextGroupIds[0] ?? null
                                await adminApi.updateUserGroups(user.id, { groupIds: nextGroupIds, defaultGroupId: nextDefault })
                                await loadAdminData()
                              }, '用户分组已更新')}
                            />
                            {group.name}
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                  {groups.length > 0 && (
                    <select
                      value={user.defaultGroupId ?? ''}
                      onChange={(event) => void runAction(async () => {
                        await adminApi.updateUserGroups(user.id, { groupIds: user.groupIds ?? [], defaultGroupId: event.target.value || null })
                        await loadAdminData()
                      }, '默认分组已更新')}
                      className="h-10 rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                    >
                      <option value="">无默认分组</option>
                      {(user.groupIds ?? []).map((groupId) => (
                        <option key={groupId} value={groupId}>{groups.find((group) => group.id === groupId)?.name ?? groupId}</option>
                      ))}
                    </select>
                  )}
                  {editingQuotaUserId === user.id ? (
                    <form
                      className="grid gap-2 sm:grid-cols-[minmax(8rem,1fr)_auto_auto] md:col-span-2"
                      onSubmit={(event) => {
                        event.preventDefault()
                        const trimmed = quotaDraft.trim()
                        if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
                          setQuotaEditError('额度必须是 0 或正整数；留空表示不限量。')
                          return
                        }
                        setQuotaEditError(null)
                        void runAction(async () => {
                          await adminApi.updateUser(user.id, { quotaLimit: toOptionalNumber(trimmed) })
                          setEditingQuotaUserId(null)
                          await loadAdminData()
                          await refresh()
                        }, '额度已更新')
                      }}
                    >
                      <div>
                        <input
                          aria-label={`${user.email} 额度上限，留空表示不限量`}
                          type="number"
                          min={0}
                          step={1}
                          value={quotaDraft}
                          placeholder="不限量"
                          onChange={(event) => {
                            setQuotaDraft(event.target.value)
                            setQuotaEditError(null)
                          }}
                          className="h-10 w-full rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 outline-none transition focus-visible:border-blue-300 focus-visible:ring-2 focus-visible:ring-blue-500/20 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100 dark:focus-visible:border-blue-500/60"
                        />
                        {quotaEditError && <InlineError className="mt-2">{quotaEditError}</InlineError>}
                      </div>
                      <PrimaryButton type="submit" disabled={busy}>
                        {busy ? '保存中...' : '保存额度'}
                      </PrimaryButton>
                      <SecondaryButton type="button" disabled={busy} onClick={() => {
                        setEditingQuotaUserId(null)
                        setQuotaDraft('')
                        setQuotaEditError(null)
                      }}>取消</SecondaryButton>
                    </form>
                  ) : (
                    <SecondaryButton type="button" disabled={busy} onClick={() => {
                      setEditingQuotaUserId(user.id)
                      setQuotaDraft(user.quotaLimit == null ? '' : String(user.quotaLimit))
                      setQuotaEditError(null)
                    }}>改额度</SecondaryButton>
                  )}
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

          {activeSection === 'stats' && <Card
            title="统计与分发"
            description="上游尝试是每次实际请求 Provider/Key 的记录；网关任务是用户侧的一次生成请求，可能包含重试。"
            action={
              <div className="flex flex-wrap gap-2">
                <select
                  value={statsRange}
                  onChange={(event) => {
                    const range = event.target.value as ManagedStatsRange
                    statsRangeRef.current = range
                    setStatsRange(range)
                    void loadStats(range)
                  }}
                  className="rounded-xl border border-gray-200/70 bg-white/70 px-3 py-2 text-sm text-gray-800 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-gray-100"
                >
                  {statsRanges.map((range) => <option key={range.value} value={range.value}>{range.label}</option>)}
                </select>
                <SecondaryButton type="button" disabled={statsState === 'loading'} onClick={() => void loadStats(statsRange)}>
                  {statsState === 'loading' ? '刷新中...' : '刷新统计'}
                </SecondaryButton>
              </div>
            }
          >
            {statsError && (
              <div role="status" aria-live="polite" className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:bg-amber-500/10 dark:text-amber-200">
                统计加载失败：{statsError}。其他管理功能不受影响。
              </div>
            )}
            {stats ? (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-4">
                  <Metric label="上游尝试" value={stats.totals.totalRequests} />
                  <Metric label="上游成功率" value={formatRate(stats.totals.successCount, stats.totals.totalRequests, stats.totals.successRate)} />
                  <Metric label="上游失败" value={stats.totals.failureCount ?? Math.max(0, stats.totals.totalRequests - stats.totals.successCount)} />
                  <Metric label="额度消耗" value={stats.totals.totalUnits} />
                  <Metric label="平均耗时" value={formatLatency(stats.totals.averageLatencyMs)} />
                  <Metric label="P95 耗时" value={formatLatency(stats.totals.p95LatencyMs)} />
                  <Metric label="网关任务" value={jobTotal(stats, queue)} />
                  <Metric label="任务失败" value={jobFailed(stats, queue)} />
                </div>
                <MiniTable title="Provider 分布" rows={stats.byProvider.map((item) => [item.name ?? item.providerId ?? 'unknown', `${item.requests} 次`, `${item.successes} 成功`, `${item.failures ?? Math.max(0, item.requests - item.successes)} 失败`, `${item.units} 额度`])} />
                <MiniTable title="Key 分布" rows={stats.byKey.map((item) => [item.name ?? item.keyId ?? 'unknown', `${item.requests} 次`, `${item.successes} 成功`, `${item.failures ?? Math.max(0, item.requests - item.successes)} 失败`, `${item.units} 额度`])} />
                <MiniTable title="用户分布" rows={stats.byUser.map((item) => [item.email ?? item.userId ?? 'unknown', `${item.requests} 次`, `${item.successes} 成功`, `${item.failures ?? Math.max(0, item.requests - item.successes)} 失败`, `${item.units} 额度`])} />
                <MiniTable title="HTTP 状态" rows={statusRows(stats)} />
                <MiniTable title="错误 Top" rows={errorRows(stats)} />
                <MiniTable title="网关任务状态" rows={jobStatusRows(stats, queue)} />
                <MiniTable title="任务错误 Top" rows={jobErrorRows(stats)} />
                <MiniTable title="最近上游尝试" rows={recentUsageRows(stats)} />
                <MiniTable title="最近网关任务" rows={recentJobRows(stats, queue)} />
              </div>
            ) : (
              <div className="text-sm text-gray-500 dark:text-gray-400">
                {statsState === 'loading' ? '正在加载统计...' : '暂无统计数据。'}
              </div>
            )}
          </Card>}
        </>
      )}

      {error && <InlineError>{error}</InlineError>}
    </div>
  )

  if (surface === 'admin' && isAdmin) {
    return (
      <div className="flex min-h-screen flex-col bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100 lg:flex-row">
        <aside className="safe-area-x border-b border-gray-200/70 bg-white/85 px-4 py-4 shadow-sm backdrop-blur dark:border-white/[0.08] dark:bg-gray-950/85 lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-80 lg:flex-col lg:border-b-0 lg:border-r lg:px-5">
          <div className="flex items-start justify-between gap-4 lg:block">
            <div>
              <div className="text-xs font-semibold uppercase tracking-[0.22em] text-blue-500">Image Gateway Studio</div>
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

function formatLatency(value: number | null | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  return `${Math.round(value)}ms`
}

function formatRate(successes: number, total: number, explicitRate?: number) {
  const rate = typeof explicitRate === 'number' && Number.isFinite(explicitRate)
    ? explicitRate
    : total > 0 ? successes / total : 0
  return `${Math.round(rate * 1000) / 10}%`
}

function jobTotal(stats: ManagedStats, queue: ManagedQueueSnapshot | null) {
  const jobs = stats.gatewayJobs ?? stats.jobs
  if (typeof jobs?.totalJobs === 'number') return jobs.totalJobs
  if (!queue) return '—'
  return queue.summary.queued + queue.summary.running + queue.summary.succeeded + queue.summary.failed + queue.summary.cancelled + queue.summary.expired
}

function jobFailed(stats: ManagedStats, queue: ManagedQueueSnapshot | null) {
  const jobs = stats.gatewayJobs ?? stats.jobs
  if (typeof jobs?.failed === 'number') return jobs.failed
  return queue?.summary.failed ?? '—'
}

function statusRows(stats: ManagedStats): string[][] {
  const rows = stats.byStatus ?? stats.statusBreakdown
  if (rows?.length) {
    return rows.map((row) => [
      String(row.httpStatus ?? row.http_status ?? row.status ?? 'unknown'),
      `${row.count} 次`,
      `${row.successes ?? '—'} 成功`,
      `${row.failures ?? '—'} 失败`,
    ])
  }

  const derived = new Map<string, { count: number, successes: number, failures: number }>()
  for (const row of stats.recent) {
    const key = String(row.httpStatus ?? row.http_status ?? 'unknown')
    const bucket = derived.get(key) ?? { count: 0, successes: 0, failures: 0 }
    bucket.count += 1
    if (row.success === true || row.success === 1) bucket.successes += 1
    else bucket.failures += 1
    derived.set(key, bucket)
  }
  return [...derived.entries()].map(([status, row]) => [status, `${row.count} 次`, `${row.successes} 成功`, `${row.failures} 失败`])
}

function errorRows(stats: ManagedStats): string[][] {
  const rows = stats.topErrors ?? stats.byError ?? stats.errorBreakdown
  if (rows?.length) {
    return rows.map((row) => [
      row.error || 'unknown',
      `${row.count} 次`,
      row.providerName ?? '—',
      row.keyName ?? '—',
      row.latestAt ?? '—',
    ])
  }

  const derived = new Map<string, number>()
  for (const row of stats.recent) {
    const error = (row.error ?? '').trim()
    if (!error) continue
    derived.set(error, (derived.get(error) ?? 0) + 1)
  }
  return [...derived.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([error, count]) => [error, `${count} 次`, '来自最近记录'])
}

function jobStatusRows(stats: ManagedStats, queue: ManagedQueueSnapshot | null): string[][] {
  if (stats.jobStatusBreakdown?.length) {
    return stats.jobStatusBreakdown.map((row) => [row.status, `${row.count} 个任务`])
  }
  if (!queue) return []
  return [
    ['queued', `${queue.summary.queued} 个任务`],
    ['running', `${queue.summary.running} 个任务`],
    ['succeeded', `${queue.summary.succeeded} 个任务`],
    ['failed', `${queue.summary.failed} 个任务`],
    ['cancelled', `${queue.summary.cancelled} 个任务`],
    ['expired', `${queue.summary.expired} 个任务`],
  ]
}

function jobErrorRows(stats: ManagedStats): string[][] {
  return (stats.jobErrorBreakdown ?? []).map((row) => [
    row.error || 'unknown',
    `${row.count} 个任务`,
    row.latestAt ?? '—',
  ])
}

function recentUsageRows(stats: ManagedStats): string[][] {
  return (stats.recentUsage ?? stats.recent).map((row) => [
    row.createdAt ?? row.created_at ?? '—',
    row.userEmail ?? 'unknown',
    row.providerName ?? row.keyName ?? 'unknown',
    row.success === true || row.success === 1 ? 'success' : 'failed',
    String(row.httpStatus ?? row.http_status ?? '—'),
    formatLatency(row.latencyMs ?? row.latency_ms),
    row.error || row.path || row.model || '—',
  ])
}

function recentJobRows(stats: ManagedStats, queue: ManagedQueueSnapshot | null): string[][] {
  const rows = stats.recentJobs ?? queue?.summary.recent ?? []
  return rows.map((row) => [
    String(jobField(row, 'finishedAt', 'finished_at') ?? jobField(row, 'queuedAt', 'queued_at') ?? '—'),
    row.userEmail ?? 'unknown',
    row.providerName ?? row.keyName ?? 'pending',
    row.status,
    `${row.attempts ?? 0}/${jobField(row, 'maxAttempts', 'max_attempts') ?? '—'}`,
    String(jobField(row, 'httpStatus', 'http_status') ?? '—'),
    row.error || row.path || '—',
  ])
}

function jobField(row: NonNullable<ManagedStats['recentJobs']>[number] | ManagedQueueSnapshot['summary']['recent'][number], camel: string, snake: string) {
  const record = row as unknown as Record<string, unknown>
  return record[camel] ?? record[snake]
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

function formatBytes(value: number | null | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let amount = value
  let unitIndex = 0
  while (amount >= 1024 && unitIndex < units.length - 1) {
    amount /= 1024
    unitIndex += 1
  }
  return `${amount >= 10 || unitIndex === 0 ? Math.round(amount) : Math.round(amount * 10) / 10} ${units[unitIndex]}`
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
          <div
            key={`${row.join('-')}-${index}`}
            className="grid gap-2 border-b border-gray-200/70 px-3 py-2 text-xs text-gray-600 last:border-b-0 dark:border-white/[0.08] dark:text-gray-300"
            style={{ gridTemplateColumns: `repeat(${row.length}, minmax(0, 1fr))` }}
          >
            {row.map((cell, cellIndex) => <span key={`${cell}-${cellIndex}`} className="truncate" title={cell}>{cell}</span>)}
          </div>
        ))}
      </div>
    </div>
  )
}
