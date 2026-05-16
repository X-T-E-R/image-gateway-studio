import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { assertCanWriteSecret, createUser, decryptSecret, encryptSecret, getUserByEmail, getUserById, getUserByOidcSubject } from './db.mjs'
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

function decodeJwt(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return null
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
      payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
      signingInput: `${parts[0]}.${parts[1]}`,
      signature: Buffer.from(parts[2], 'base64url'),
    }
  } catch {
    return null
  }
}

function oidcError(message, status = 400) {
  const err = new Error(message)
  err.status = status
  return err
}

function claimListIncludes(value, expected) {
  if (Array.isArray(value)) return value.map(String).includes(expected)
  return String(value || '') === expected
}

function booleanClaim(value) {
  return value === true || String(value).toLowerCase() === 'true'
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
  const currentRow = db.prepare('SELECT * FROM oidc_config WHERE id = 1').get()
  const current = getOidcConfig(db, appSecret, false)
  if (typeof input.clientSecret === 'string' && input.clientSecret.length > 0) {
    assertCanWriteSecret(appSecret, 'OIDC client secrets')
  }
  const nextSecret = typeof input.clientSecret === 'string' && input.clientSecret.length > 0
    ? encryptSecret(input.clientSecret, appSecret)
    : typeof input.clientSecret === 'string' && input.clientSecret.length === 0
    ? null
    : currentRow?.client_secret_enc || null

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

async function fetchJwks(discovery) {
  if (!discovery.jwks_uri) throw oidcError('OIDC discovery document is missing jwks_uri')
  const response = await fetch(discovery.jwks_uri, {
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw oidcError(`OIDC JWKS fetch failed (${response.status})`)
  const jwks = await response.json()
  if (!Array.isArray(jwks.keys)) throw oidcError('OIDC JWKS document is invalid')
  return jwks.keys
}

async function verifyIdTokenSignature(discovery, jwt) {
  if (jwt.header?.alg !== 'RS256') throw oidcError('OIDC id_token uses an unsupported signing algorithm')
  const keys = await fetchJwks(discovery)
  const key = keys.find((candidate) => {
    if (candidate.kty !== 'RSA') return false
    if (candidate.use && candidate.use !== 'sig') return false
    if (candidate.alg && candidate.alg !== jwt.header.alg) return false
    if (jwt.header.kid && candidate.kid !== jwt.header.kid) return false
    return true
  })
  if (!key) throw oidcError('OIDC id_token signing key was not found')
  const publicKey = createPublicKey({ key, format: 'jwk' })
  const ok = verify('RSA-SHA256', Buffer.from(jwt.signingInput), publicKey, jwt.signature)
  if (!ok) throw oidcError('OIDC id_token signature is invalid')
}

async function validateIdToken(discovery, config, idToken, storedState) {
  const jwt = decodeJwt(idToken)
  if (!jwt) throw oidcError('OIDC id_token is invalid')
  await verifyIdTokenSignature(discovery, jwt)

  const claims = jwt.payload || {}
  const issuer = normalizeIssuer(discovery.issuer || config.issuer)
  if (normalizeIssuer(claims.iss) !== issuer || normalizeIssuer(config.issuer) !== issuer) {
    throw oidcError('OIDC id_token issuer is invalid')
  }
  if (!claimListIncludes(claims.aud, config.clientId)) {
    throw oidcError('OIDC id_token audience is invalid')
  }
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp && claims.azp !== config.clientId) {
    throw oidcError('OIDC id_token authorized party is invalid')
  }
  const nowSeconds = Math.floor(Date.now() / 1000)
  const skewSeconds = 60
  if (!Number.isFinite(Number(claims.exp)) || Number(claims.exp) <= nowSeconds - skewSeconds) {
    throw oidcError('OIDC id_token is expired')
  }
  if (claims.nbf != null && Number(claims.nbf) > nowSeconds + skewSeconds) {
    throw oidcError('OIDC id_token is not yet valid')
  }
  if (claims.iat != null && Number(claims.iat) > nowSeconds + skewSeconds) {
    throw oidcError('OIDC id_token issued-at claim is invalid')
  }
  if (!storedState.nonce || claims.nonce !== storedState.nonce) {
    throw oidcError('OIDC id_token nonce is invalid')
  }
  return claims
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
  const nonce = randomBytes(24).toString('base64url')
  const challenge = base64Url(sha256(verifier))
  const timestamp = nowIso()
  const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString()
  const inviteHash = inviteCode ? createHash('sha256').update(String(inviteCode).trim()).digest('hex') : null

  db.prepare(`
    INSERT INTO oidc_states (state, code_verifier, nonce, invite_code_hash, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(state, verifier, nonce, inviteHash, timestamp, expires)

  const redirectUri = resolveRedirectUri(config, publicBaseUrl)
  const url = new URL(discovery.authorization_endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', config.scopes)
  url.searchParams.set('state', state)
  url.searchParams.set('nonce', nonce)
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
  let idTokenClaims = {}
  if (tokenPayload.id_token) {
    idTokenClaims = await validateIdToken(discovery, config, tokenPayload.id_token, storedState)
  }
  if (tokenPayload.access_token && discovery.userinfo_endpoint) {
    const userInfoResponse = await fetch(discovery.userinfo_endpoint, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${tokenPayload.access_token}`,
      },
    })
    if (userInfoResponse.ok) claims = await userInfoResponse.json()
  }
  if (claims.sub && idTokenClaims.sub && String(claims.sub) !== String(idTokenClaims.sub)) {
    throw oidcError('OIDC userinfo subject does not match id_token')
  }
  if (tokenPayload.id_token) {
    claims = { ...idTokenClaims, ...claims }
  } else if (!claims.sub) {
    claims = { ...decodeJwtPayload(tokenPayload.id_token), ...claims }
  }

  const subject = String(claims.sub || '').trim()
  const email = String(claims.email || '').trim().toLowerCase()
  const emailVerified = booleanClaim(claims.email_verified)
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
      if (user.oidc_issuer && user.oidc_subject) {
        throw oidcError('Existing account is already linked to a different OIDC identity', 403)
      }
      if (!emailVerified) {
        throw oidcError('OIDC email must be verified before linking an existing account', 403)
      }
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
