import { useCallback, useEffect, useState } from 'react'
import { initStore } from './store'
import { useStore } from './store'
import { buildSettingsFromUrlParams, clearUrlSettingParams, hasUrlSettingParams } from './lib/urlSettings'
import { useDockerApiUrlMigrationNotice } from './hooks/useDockerApiUrlMigrationNotice'
import { adminApi, adminApiUrl, type AuthMeResponse, type ManagedUser } from './lib/adminApi'
import { buildManagedGatewaySettings } from './lib/managedGatewayProfile'
import Header from './components/Header'
import SearchBar from './components/SearchBar'
import TaskGrid from './components/TaskGrid'
import InputBar from './components/InputBar'
import DetailModal from './components/DetailModal'
import Lightbox from './components/Lightbox'
import SettingsModal from './components/SettingsModal'
import ConfirmDialog from './components/ConfirmDialog'
import Toast from './components/Toast'
import MaskEditorModal from './components/MaskEditorModal'
import ImageContextMenu from './components/ImageContextMenu'
import SupportPromptModal from './components/SupportPromptModal'
import AdminPanel from './components/AdminPanel'

type ManagedAuthState =
  | { status: 'loading', auth: null, error: null }
  | { status: 'static', auth: null, error: string }
  | { status: 'ready', auth: AuthMeResponse, error: null }

function isAdminPath() {
  return window.location.pathname.replace(/\/+$/, '') === '/admin'
}

export default function App() {
  const setSettings = useStore((s) => s.setSettings)
  useDockerApiUrlMigrationNotice()

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search)
    const nextSettings = buildSettingsFromUrlParams(useStore.getState().settings, searchParams)

    setSettings(nextSettings)

    if (hasUrlSettingParams(searchParams)) {
      clearUrlSettingParams(searchParams)

      const nextSearch = searchParams.toString()
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`
      window.history.replaceState(null, '', nextUrl)
    }

    initStore()
  }, [setSettings])

  useEffect(() => {
    const preventPageImageDrag = (e: DragEvent) => {
      if ((e.target as HTMLElement | null)?.closest('img')) {
        e.preventDefault()
      }
    }

    document.addEventListener('dragstart', preventPageImageDrag)
    return () => document.removeEventListener('dragstart', preventPageImageDrag)
  }, [])

  if (isAdminPath()) {
    return <AdminApp />
  }

  return <ManagedRoot />
}

function PlaygroundShell(props: { managedAuth?: AuthMeResponse | null, onManagedAuthChange?: () => void }) {
  const hideApiSettings = Boolean(props.managedAuth?.user)

  return (
    <>
      <Header />
      <main data-home-main data-drag-select-surface className="pb-48">
        <div className="safe-area-x max-w-7xl mx-auto">
          {props.managedAuth?.user && (
            <ManagedSessionBanner auth={props.managedAuth} onAuthChange={props.onManagedAuthChange} />
          )}
          <SearchBar />
          <TaskGrid />
        </div>
      </main>
      <InputBar />
      <DetailModal />
      <Lightbox />
      <SettingsModal hideApiSettings={hideApiSettings} />
      <ConfirmDialog />
      <SupportPromptModal />
      <Toast />
      <MaskEditorModal />
      <ImageContextMenu />
    </>
  )
}

function ManagedRoot() {
  const settings = useStore((s) => s.settings)
  const setSettings = useStore((s) => s.setSettings)
  const showToast = useStore((s) => s.showToast)
  const [state, setState] = useState<ManagedAuthState>({ status: 'loading', auth: null, error: null })

  const refreshAuth = useCallback(async () => {
    setState((current) => current.status === 'ready' ? current : { status: 'loading', auth: null, error: null })
    try {
      const auth = await adminApi.me()
      setState({ status: 'ready', auth, error: null })
    } catch (err) {
      setState({ status: 'static', auth: null, error: err instanceof Error ? err.message : String(err) })
    }
  }, [])

  useEffect(() => {
    void refreshAuth()
  }, [refreshAuth])

  useEffect(() => {
    if (state.status !== 'ready' || !state.auth.user) return
    const result = buildManagedGatewaySettings(settings, state.auth.gatewayProfile)
    if (result.changed) {
      setSettings(result.settings)
      showToast('生成服务已准备好', 'success')
    }
  }, [settings, setSettings, showToast, state])

  if (state.status === 'loading') {
    return <FullPageStatus title="正在连接托管后端" description="如果当前是纯静态部署，连接失败后会自动回到浏览器本地 API 配置模式。" />
  }

  if (state.status === 'static') {
    return <PlaygroundShell />
  }

  if (state.auth.bootstrapRequired) {
    return (
      <ManagedGateShell>
        <StatusCard
          title="服务需要完成初始化"
          description="管理员完成首次设置后，成员就可以在这里登录并开始生成。"
          action={<PrimaryLink href="/admin">前往管理员设置</PrimaryLink>}
        />
      </ManagedGateShell>
    )
  }

  if (!state.auth.user) {
    return (
      <ManagedGateShell>
        <ManagedLoginGate auth={state.auth} onAuthChange={refreshAuth} />
      </ManagedGateShell>
    )
  }

  return <PlaygroundShell managedAuth={state.auth} onManagedAuthChange={refreshAuth} />
}

function AdminApp() {
  return (
    <>
      <main className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
        <AdminPanel surface="admin" />
      </main>
      <Toast />
    </>
  )
}

function ManagedGateShell(props: { children: React.ReactNode }) {
  return (
    <>
      <main className="min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100">
        <div className="safe-area-x mx-auto grid min-h-screen max-w-6xl items-center gap-8 px-4 py-8 lg:grid-cols-[minmax(0,0.95fr)_minmax(360px,440px)]">
          <section className="space-y-7">
            <div>
              <div className="text-xs font-semibold uppercase tracking-[0.24em] text-blue-500">GPT Image Playground</div>
              <h1 className="mt-3 max-w-2xl text-4xl font-black tracking-tight text-gray-950 dark:text-white sm:text-5xl">
                登录后直接开始生成图片
              </h1>
              <p className="mt-4 max-w-xl text-sm leading-7 text-gray-600 dark:text-gray-300">
                使用团队账号进入 playground。服务连接与额度由管理员维护，你只需要登录、提交提示词、查看生成结果。
              </p>
            </div>
            <div className="grid gap-3 text-sm text-gray-600 dark:text-gray-300 sm:grid-cols-3 lg:max-w-2xl">
              <div className="rounded-2xl border border-gray-200/70 bg-white/70 p-4 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.04]">
                <div className="font-bold text-gray-900 dark:text-gray-100">1. 登录账号</div>
                <p className="mt-2 text-xs leading-relaxed">使用邮箱密码，或按组织要求使用单点登录。</p>
              </div>
              <div className="rounded-2xl border border-gray-200/70 bg-white/70 p-4 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.04]">
                <div className="font-bold text-gray-900 dark:text-gray-100">2. 输入提示词</div>
                <p className="mt-2 text-xs leading-relaxed">进入首页后即可提交生成任务，无需额外配置。</p>
              </div>
              <div className="rounded-2xl border border-gray-200/70 bg-white/70 p-4 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.04]">
                <div className="font-bold text-gray-900 dark:text-gray-100">3. 使用额度</div>
                <p className="mt-2 text-xs leading-relaxed">账号额度会随任务消耗更新，不足时联系管理员。</p>
              </div>
            </div>
          </section>
          <div className="w-full">
            {props.children}
          </div>
        </div>
      </main>
      <Toast />
    </>
  )
}

function FullPageStatus(props: { title: string, description: string }) {
  return (
    <ManagedGateShell>
      <StatusCard title={props.title} description={props.description} />
    </ManagedGateShell>
  )
}

function StatusCard(props: { title: string, description: string, action?: React.ReactNode }) {
  return (
    <section className="rounded-3xl border border-gray-200/70 bg-white/80 p-5 shadow-sm dark:border-white/[0.08] dark:bg-white/[0.04]">
      <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">{props.title}</h2>
      <p className="mt-2 text-sm leading-relaxed text-gray-600 dark:text-gray-300">{props.description}</p>
      {props.action && <div className="mt-4">{props.action}</div>}
    </section>
  )
}

function PrimaryLink(props: { href: string, children: React.ReactNode }) {
  return (
    <a href={props.href} className="inline-flex rounded-xl bg-blue-500 px-4 py-2 text-sm font-semibold text-white shadow-sm shadow-blue-500/20 transition hover:bg-blue-600">
      {props.children}
    </a>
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

function PrimaryButton(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...props}
      className={`rounded-xl bg-blue-500 px-3 py-2 text-sm font-medium text-white shadow-sm shadow-blue-500/20 transition hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-50 ${props.className ?? ''}`}
    />
  )
}

function MiniField(props: {
  label: string
  value: string
  onChange: (value: string) => void
  type?: string
  placeholder?: string
  id?: string
  name?: string
  autoComplete?: string
  help?: string
  required?: boolean
}) {
  return (
    <label className="block">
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
      {props.help && <span className="mt-1 block text-xs leading-relaxed text-gray-400 dark:text-gray-500">{props.help}</span>}
    </label>
  )
}

function buildOidcStartUrl(inviteCode: string) {
  const params = new URLSearchParams()
  const normalizedInviteCode = inviteCode.trim()
  if (normalizedInviteCode) params.set('invite', normalizedInviteCode)
  const query = params.toString()
  return adminApiUrl(`/api/auth/oidc/start${query ? `?${query}` : ''}`)
}

function ManagedLoginGate(props: { auth: AuthMeResponse, onAuthChange: () => void }) {
  const showToast = useStore((s) => s.showToast)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loginForm, setLoginForm] = useState({ email: '', password: '' })
  const [registerForm, setRegisterForm] = useState({ email: '', name: '', password: '', inviteCode: '' })
  const [oidcInviteCode, setOidcInviteCode] = useState('')
  const [mode, setMode] = useState<'login' | 'register'>('login')

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      props.onAuthChange()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      showToast(message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-[2rem] border border-gray-200/70 bg-white/90 p-5 shadow-xl shadow-gray-900/5 dark:border-white/[0.08] dark:bg-gray-900/80 dark:shadow-black/20">
      <div>
        <div className="text-xs font-semibold uppercase tracking-[0.2em] text-blue-500">{mode === 'login' ? 'Sign in' : 'Invite sign up'}</div>
        <h2 className="mt-2 text-2xl font-black tracking-tight text-gray-950 dark:text-white">
          {mode === 'login' ? '欢迎回来' : '使用邀请创建账号'}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-gray-500 dark:text-gray-400">
          {mode === 'login'
            ? '输入邮箱和密码进入 playground。'
            : '收到邀请码的新成员可以在这里完成注册。'}
        </p>
      </div>

      {mode === 'login' ? (
        <form className="mt-5 space-y-4" onSubmit={(event) => {
          event.preventDefault()
          void run(() => adminApi.login(loginForm))
        }}>
          <MiniField
            id="managed-login-email"
            name="email"
            label="邮箱"
            type="email"
            autoComplete="username"
            required
            value={loginForm.email}
            onChange={(email) => setLoginForm((form) => ({ ...form, email }))}
          />
          <MiniField
            id="managed-login-password"
            name="password"
            label="密码"
            type="password"
            autoComplete="current-password"
            required
            value={loginForm.password}
            onChange={(password) => setLoginForm((form) => ({ ...form, password }))}
          />
          {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">{error}</div>}
          <PrimaryButton type="submit" disabled={busy} className="w-full justify-center py-2.5">
            登录并进入 playground
          </PrimaryButton>
        </form>
      ) : (
        <form className="mt-5 space-y-4" onSubmit={(event) => {
          event.preventDefault()
          void run(() => adminApi.register(registerForm))
        }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <MiniField
              id="managed-register-email"
              name="email"
              label="邮箱"
              type="email"
              autoComplete="email"
              required
              value={registerForm.email}
              onChange={(email) => setRegisterForm((form) => ({ ...form, email }))}
            />
            <MiniField
              id="managed-register-name"
              name="name"
              label="显示名"
              autoComplete="name"
              value={registerForm.name}
              onChange={(name) => setRegisterForm((form) => ({ ...form, name }))}
            />
          </div>
          <MiniField
            id="managed-register-password"
            name="new-password"
            label="密码"
            type="password"
            autoComplete="new-password"
            required
            value={registerForm.password}
            onChange={(password) => setRegisterForm((form) => ({ ...form, password }))}
          />
          <MiniField
            id="managed-register-invite"
            name="invite-code"
            label="邀请码"
            autoComplete="one-time-code"
            required
            value={registerForm.inviteCode}
            onChange={(inviteCode) => setRegisterForm((form) => ({ ...form, inviteCode }))}
          />
          {error && <div className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-500/10 dark:text-red-300">{error}</div>}
          <PrimaryButton type="submit" disabled={busy} className="w-full justify-center py-2.5">
            注册并进入 playground
          </PrimaryButton>
        </form>
      )}

      <div className="mt-5 space-y-4">
        {props.auth.oidc.enabled && (
          <div className="border-t border-gray-200/70 pt-4 dark:border-white/[0.08]">
            <div className="mb-3 flex items-center gap-3">
              <div className="h-px flex-1 bg-gray-200/70 dark:bg-white/[0.08]" />
              <span className="text-xs font-medium text-gray-400 dark:text-gray-500">或使用组织登录</span>
              <div className="h-px flex-1 bg-gray-200/70 dark:bg-white/[0.08]" />
            </div>
            <MiniField
              id="managed-oidc-invite"
              name="oidc-invite"
              label="单点登录邀请码（可选）"
              value={oidcInviteCode}
              placeholder="需要邀请注册时填写"
              autoComplete="one-time-code"
              onChange={setOidcInviteCode}
            />
            <SecondaryButton type="button" className="mt-3 w-full justify-center" onClick={() => { window.location.href = buildOidcStartUrl(oidcInviteCode) }}>
              使用组织登录
            </SecondaryButton>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200/70 pt-4 text-sm dark:border-white/[0.08]">
          <button
            type="button"
            className="font-medium text-blue-600 transition hover:text-blue-700 dark:text-blue-300 dark:hover:text-blue-200"
            onClick={() => {
              setError(null)
              setMode((current) => current === 'login' ? 'register' : 'login')
            }}
          >
            {mode === 'login' ? '有邀请码？创建账号' : '已有账号？返回登录'}
          </button>
          <a className="text-xs font-medium text-gray-400 transition hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300" href="/admin">
            管理员入口
          </a>
        </div>
      </div>
    </section>
  )
}

function formatQuota(user: ManagedUser) {
  return user.quotaLimit == null ? `${user.quotaUsed} / ∞` : `${user.quotaUsed} / ${user.quotaLimit}`
}

function ManagedSessionBanner(props: { auth: AuthMeResponse, onAuthChange?: () => void }) {
  const showToast = useStore((s) => s.showToast)
  const [busy, setBusy] = useState(false)
  const user = props.auth.user
  if (!user) return null

  async function logout() {
    setBusy(true)
    try {
      await adminApi.logout()
      props.onAuthChange?.()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mb-4 rounded-2xl border border-blue-100 bg-blue-50/80 px-4 py-3 text-sm text-blue-800 shadow-sm dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-100">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-bold">托管网关已启用</div>
          <div className="mt-0.5 text-xs leading-relaxed text-blue-700/80 dark:text-blue-100/80">
            {user.email} · 额度 {formatQuota(user)} · 已连接到管理员配置的生成服务。
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {user.role === 'admin' && (
            <a className="rounded-xl bg-white px-3 py-2 text-xs font-semibold text-blue-700 transition hover:bg-blue-50 dark:bg-white/[0.08] dark:text-blue-100 dark:hover:bg-white/[0.12]" href="/admin">
              打开管理员控制台
            </a>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void logout()}
            className="rounded-xl border border-blue-200/70 bg-transparent px-3 py-2 text-xs font-semibold text-blue-700 transition hover:bg-white/70 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-300/20 dark:text-blue-100 dark:hover:bg-white/[0.08]"
          >
            退出登录
          </button>
        </div>
      </div>
    </section>
  )
}
