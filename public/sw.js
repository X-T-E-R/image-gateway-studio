const CACHE_NAME = 'image-gateway-studio-v0.3.5'
const APP_SHELL = ['./', './index.html', './manifest.webmanifest', './pwa-icon.svg']
const API_PREFIXES = ['/api/', '/api-proxy/']
const CACHEABLE_EXTENSIONS = new Set([
  '.css',
  '.gif',
  '.html',
  '.ico',
  '.js',
  '.mjs',
  '.png',
  '.svg',
  '.webmanifest',
  '.webp',
  '.woff',
  '.woff2',
])

function shouldBypassFetch(request, url) {
  if (request.method !== 'GET') return true
  if (url.origin !== self.location.origin) return true
  if (request.cache === 'no-store') return true
  if (request.headers.has('authorization')) return true
  return API_PREFIXES.some((prefix) => url.pathname === prefix.slice(0, -1) || url.pathname.startsWith(prefix))
}

function isCacheableAsset(url) {
  if (url.pathname === '/' || url.pathname === '/index.html') return true
  if (url.pathname.startsWith('/assets/')) return true
  const match = url.pathname.match(/\.[a-z0-9]+$/i)
  return Boolean(match && CACHEABLE_EXTENSIONS.has(match[0].toLowerCase()))
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)),
  )
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
    ),
  )
  self.clients.claim()
})

self.addEventListener('fetch', (event) => {
  const { request } = event

  const url = new URL(request.url)
  if (shouldBypassFetch(request, url)) return

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone()
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy))
          }
          return response
        })
        .catch(() => caches.match('./index.html')),
    )
    return
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached

      return fetch(request).then((response) => {
        if (response.ok && response.type === 'basic' && isCacheableAsset(url)) {
          const copy = response.clone()
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy))
        }
        return response
      })
    }),
  )
})
