/// <reference types="vite/client" />

declare const __APP_VERSION__: string
declare const __DEV_PROXY_CONFIG__: unknown

interface ImportMetaEnv {
  readonly VITE_DEFAULT_API_URL?: string
  readonly VITE_API_PROXY_AVAILABLE?: string
  readonly VITE_API_PROXY_LOCKED?: string
  readonly VITE_ADMIN_API_URL?: string
  readonly VITE_DOCKER_DEPLOYMENT?: string
  readonly VITE_DOCKER_LEGACY_API_URL_USED?: string
  readonly VITE_MANAGED_PUBLIC_MODE?: string
  readonly VITE_PUBLIC_MANAGED?: string
  readonly VITE_GPT_IMAGE_PLAYGROUND_PUBLIC_MANAGED?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
