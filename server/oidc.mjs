import { createHash, randomBytes } from 'node:crypto'
import { createUser, decryptSecret, encryptSecret, getUserByEmail, getUserById, getUserByOidcSubject } from './db.mjs'
import { consumeInviteByHash } from './auth.mjs'
import { normalizeNullableInt, nowIso } from './core.mjs'

function base64Url(buffer) {
  return Buffer.from(buffer).toString('base64url')
}

function sha256(text) {
  return createHash('sha256').update(text).digest()
}

function normalizeIssuer(issuer) {
  return String(issuer || '').trim().replace(/\/+$/, '')
}

function decodeJwtPayload(token) {
  const [, payload] = String(token || '').split('.')
  if (!payload) return {}
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

export function getOidcConfig(db, appSecret = process.env.APP_SECRET || '', includeSecret = false) {
  const row = db.prepare('SELECT * FROM oidc_config WHERE id = 1').get()
  const secret = includeSecret && row?.client_secret_enc
    ? decryptSecret(row.client_secret_enc, appSecret)
    : ''
  return {
    enabled: Boolean(row?.enabled),
    issuer: row?.issuer || '',
    clientId: row?.client_id || '',
    redirectUri: row?.redirect_uri || '',
    scopes: row?.scopes || 'openid email profile',
    allowAutoRegister: Boolean(row?.allow_auto_register),
    defaultQuota: row?.default_quota ?? null,
    hasClientSecret: Boolean(row?.client_secret_enc),
    updatedAt: row?.updated_at,
    ...(includeSecret ? { clientSecret: secret } : {}),
  }
}

export function updateOidcConfig(db, input, appSecret = process.env.APP_SECRET || '') {
  const current = getOidcConfig(db, appSecret, true)
  const nextSecret = typeof input.clientSecret === 'string' && input.clientSecret.length > 0
    ? encryptSecret(input.clientSecret, appSecret)
    : typeof input.clientSecret === 'string' && input.clientSecret.length === 0
    ? null
    : current.clientSecret
    ? encryptSecret(current.clientSecret, appSecret)
    : null

  db.prepare(`
    UPDATE oidc_config
    SET enabled = ?, issuer = ?, client_id = ?, client_secret_enc = ?, redirect_uri = ?,
        scopes = ?, allow_auto_register = ?, default_quota = ?, updated_at = ?
    WHERE id = 1
  `).run(
    input.enabled === true ? 1 : 0,
    normalizeIssuer(input.issuer ?? current.issuer),
    String(input.clientId ?? current.clientId ?? '').trim(),
    nextSecret,
    String(input.redirectUri ?? current.redirectUri ?? '').trim(),
    String(input.scopes ?? current.scopes ?? 'openid email profile').trim() || 'openid email profile',
    input.allowAutoRegister === true ? 1 : 0,
    normalizeNullableInt(input.defaultQuota ?? current.defaultQuota),
    nowIso(),
  )
  return getOidcConfig(db, appSecret)
}

async function discoverIssuer(issuer) {
  const response = await fetch(`${normalizeIssuer(issuer)}/.well-known/openid-configuration`, {
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`OIDC discovery failed (${response.status})`)
  return response.json()
}

function resolveRedirectUri(config, publicBaseUrl) {
  if (config.redirectUri) return config.redirectUri
  return `${String(publicBaseUrl || '').replace(/\/+$/, '')}/api/auth/oidc/callback`
}

export async function createOidcAuthorizationUrl(db, publicBaseUrl, inviteCode = '') {
  const config = getOidcConfig(db, process.env.APP_SECRET || '', true)
  if (!config.enabled || !config.issuer || !config.clientId) {
    const err = new Error('OIDC is not configured')
    err.status = 400
    throw err
  }

  const discovery = await discoverIssuer(config.issuer)
  if (!discovery.authorization_endpoint) {
    const err = new Error('OIDC discovery document is missing authorization_endpoint')
    err.status = 400
    throw err
  }

  const state = randomBytes(24).toString('base64url')
  const verifier = randomBytes(48).toString('base64url')
  const challenge = base64Url(sha256(verifier))
  const timestamp = nowIso()
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString()
  const inviteHash = inviteCode ? createHash('sha256').update(String(inviteCode).trim()).digest('hex') : null

  db.prepare(`
    INSERT INTO oidc_states (state, code_verifier, invite_code_hash, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(state, verifier, inviteHash, timestamp, expires)

  const redirectUri = resolveRedirectUri(config, publicBaseUrl)
  const url = new URL(discovery.authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', config.scopes)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

export async function completeOidcCallback(db, publicBaseUrl, query) {
  const state = String(query.get('state') || '')
  const code = String(query.get('code') || '')
  if (!state || !code) {
    const err = new Error('OIDC callback is missing code or state')
    err.status = 400
    throw err
  }

  const storedState = db.prepare('SELECT * FROM oidc_states WHERE state = ? AND expires_at > ?').get(state, nowIso())
  if (!storedState) {
    const err = new Error('OIDC state is invalid or expired')
    err.status = 400
    throw err
  }
  db.prepare('DELETE FROM oidc_states WHERE state = ?').run(state)

  const config = getOidcConfig(db, process.env.APP_SECRET || '', true)
  const discovery = await discoverIssuer(config.issuer)
  if (!discovery.token_endpoint) throw new Error('OIDC discovery document is missing token_endpoint')

  const redirectUri = resolveRedirectUri(config, publicBaseUrl)
  const form = new URLSearchParams()
  form.set('grant_type', 'authorization_code')
  form.set('code', code)
  form.set('redirect_uri', redirectUri)
  form.set('client_id', config.clientId)
  form.set('code_verifier', storedState.code_verifier)
  if (config.clientSecret) form.set('client_secret', config.clientSecret)

  const tokenResponse = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form,
  })
  if (!tokenResponse.ok) throw new Error(`OIDC token exchange failed (${tokenResponse.status})`)
  const tokenPayload = await tokenResponse.json()

  let claims = {}
  if (tokenPayload.access_token && discovery.userinfo_endpoint) {
    const userInfoResponse = await fetch(discovery.userinfo_endpoint, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${tokenPayload.access_token}`,
      },
    })
    if (userInfoResponse.ok) claims = await userInfoResponse.json()
  }
  if (!claims.sub && tokenPayload.id_token) {
    claims = { ...decodeJwtPayload(tokenPayload.id_token), ...claims }
  }

  const subject = String(claims.sub || '').trim()
  const email = String(claims.email || '').trim().toLowerCase()
  const name = String(claims.name || claims.preferred_username || email.split('@')[0] || 'OIDC User').trim()
  if (!subject || !email) {
    const err = new Error('OIDC account must expose sub and email claims')
    err.status = 400
    throw err
  }

  let user = getUserByOidcSubject(db, config.issuer, subject)
  if (!user) {
    user = getUserByEmail(db, email)
    if (user) {
      db.prepare('UPDATE users SET oidc_issuer = ?, oidc_subject = ?, updated_at = ? WHERE id = ?')
        .run(config.issuer, subject, nowIso(), user.id)
      user = getUserById(db, user.id)
    }
  }
  if (!user) {
    if (!config.allowAutoRegister && !storedState.invite_code_hash) {
      const err = new Error('OIDC registration requires an invite')
      err.status = 403
      throw err
    }
    let quotaLimit = config.defaultQuota
    if (storedState.invite_code_hash) {
      const invite = consumeInviteByHash(db, storedState.invite_code_hash)
      quotaLimit = invite.quota_limit
    }
    user = createUser(db, {
      email,
      name,
      role: 'user',
      oidcIssuer: config.issuer,
      oidcSubject: subject,
      quotaLimit,
    })
  }
  if (user.status !== 'active') {
    const err = new Error('User is disabled')
    err.status = 403
    throw err
  }
  return user
}
