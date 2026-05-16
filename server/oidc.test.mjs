import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createUser, encryptSecret, getUserByEmail, openDatabase } from './db.mjs'
import { completeOidcCallback, createOidcAuthorizationUrl, getOidcConfig, updateOidcConfig } from './oidc.mjs'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function b64Json(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function signedIdToken(privateKey, claims, header = { alg: 'RS256', kid: 'test-key', typ: 'JWT' }) {
  const signingInput = `${b64Json(header)}.${b64Json(claims)}`
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url')
  return `${signingInput}.${signature}`
}

async function prepareOidcState(db, { inviteCode = '' } = {}) {
  const authUrl = await createOidcAuthorizationUrl(db, 'https://app.example', inviteCode)
  const parsed = new URL(authUrl)
  return {
    state: parsed.searchParams.get('state'),
    nonce: parsed.searchParams.get('nonce'),
  }
}

function configureOidcFetch({ publicJwk, tokenPayload, userinfoPayload = null }) {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const href = String(url)
    if (href.endsWith('/.well-known/openid-configuration')) {
      return jsonResponse({
        issuer: 'https://issuer.example',
        authorization_endpoint: 'https://issuer.example/authorize',
        token_endpoint: 'https://issuer.example/token',
        jwks_uri: 'https://issuer.example/jwks',
        ...(userinfoPayload ? { userinfo_endpoint: 'https://issuer.example/userinfo' } : {}),
      })
    }
    if (href === 'https://issuer.example/token') return jsonResponse(tokenPayload)
    if (href === 'https://issuer.example/jwks') return jsonResponse({ keys: [{ ...publicJwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] })
    if (href === 'https://issuer.example/userinfo') return jsonResponse(userinfoPayload)
    return jsonResponse({}, 404)
  }))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('OIDC config', () => {
  it('reads public OIDC config without decrypting the stored secret', () => {
    const db = openDatabase(':memory:')
    const encryptedSecret = encryptSecret('client-secret', 'test-app-secret')

    db.prepare('UPDATE oidc_config SET client_secret_enc = ? WHERE id = 1').run(encryptedSecret)

    expect(getOidcConfig(db, '', false)).toMatchObject({
      hasClientSecret: true,
    })
  })

  it('decrypts the stored secret only when explicitly requested', () => {
    const db = openDatabase(':memory:')
    const encryptedSecret = encryptSecret('client-secret', 'test-app-secret')

    db.prepare('UPDATE oidc_config SET client_secret_enc = ? WHERE id = 1').run(encryptedSecret)

    expect(getOidcConfig(db, 'test-app-secret', true)).toMatchObject({
      hasClientSecret: true,
      clientSecret: 'client-secret',
    })
  })
})

describe('OIDC callback identity validation', () => {
  it('rejects unverified email when linking an existing password account', async () => {
    const db = openDatabase(':memory:')
    updateOidcConfig(db, {
      enabled: true,
      issuer: 'https://issuer.example',
      clientId: 'client-id',
      scopes: 'openid email profile',
      allowAutoRegister: true,
    })
    createUser(db, {
      email: 'local@example.com',
      name: 'Local User',
      role: 'user',
      passwordHash: 'hash',
    })
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    configureOidcFetch({ publicJwk: publicKey.export({ format: 'jwk' }), tokenPayload: {} })
    const { state, nonce } = await prepareOidcState(db)
    configureOidcFetch({
      publicJwk: publicKey.export({ format: 'jwk' }),
      tokenPayload: {
        id_token: signedIdToken(privateKey, {
          iss: 'https://issuer.example',
          aud: 'client-id',
          sub: 'oidc-subject',
          email: 'local@example.com',
          email_verified: false,
          nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      },
    })

    await expect(completeOidcCallback(db, 'https://app.example', new URLSearchParams({ state, code: 'code' })))
      .rejects.toThrow(/email must be verified/i)
    expect(getUserByEmail(db, 'local@example.com').oidc_subject).toBeNull()
  })

  it('links existing accounts and auto-registers users with validated id_tokens', async () => {
    const db = openDatabase(':memory:')
    updateOidcConfig(db, {
      enabled: true,
      issuer: 'https://issuer.example',
      clientId: 'client-id',
      scopes: 'openid email profile',
      allowAutoRegister: true,
      defaultQuota: 7,
    })
    createUser(db, {
      email: 'local@example.com',
      name: 'Local User',
      role: 'user',
      passwordHash: 'hash',
    })
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const publicJwk = publicKey.export({ format: 'jwk' })

    configureOidcFetch({ publicJwk, tokenPayload: {} })
    const linkedState = await prepareOidcState(db)
    configureOidcFetch({
      publicJwk,
      tokenPayload: {
        id_token: signedIdToken(privateKey, {
          iss: 'https://issuer.example',
          aud: 'client-id',
          sub: 'linked-subject',
          email: 'local@example.com',
          email_verified: true,
          nonce: linkedState.nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      },
    })
    const linked = await completeOidcCallback(db, 'https://app.example', new URLSearchParams({ state: linkedState.state, code: 'code' }))
    expect(linked.id).toBe(getUserByEmail(db, 'local@example.com').id)
    expect(getUserByEmail(db, 'local@example.com').oidc_subject).toBe('linked-subject')

    configureOidcFetch({ publicJwk, tokenPayload: {} })
    const newState = await prepareOidcState(db)
    configureOidcFetch({
      publicJwk,
      tokenPayload: {
        id_token: signedIdToken(privateKey, {
          iss: 'https://issuer.example',
          aud: 'client-id',
          sub: 'new-subject',
          email: 'new@example.com',
          email_verified: true,
          name: 'New User',
          nonce: newState.nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      },
    })
    const created = await completeOidcCallback(db, 'https://app.example', new URLSearchParams({ state: newState.state, code: 'code' }))
    expect(created).toMatchObject({
      email: 'new@example.com',
      oidc_subject: 'new-subject',
      quota_limit: 7,
    })
  })

  it('rejects id_tokens with invalid standard claims', async () => {
    const db = openDatabase(':memory:')
    updateOidcConfig(db, {
      enabled: true,
      issuer: 'https://issuer.example',
      clientId: 'client-id',
      scopes: 'openid email profile',
      allowAutoRegister: true,
    })
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const publicJwk = publicKey.export({ format: 'jwk' })
    configureOidcFetch({ publicJwk, tokenPayload: {} })
    const { state, nonce } = await prepareOidcState(db)
    configureOidcFetch({
      publicJwk,
      tokenPayload: {
        id_token: signedIdToken(privateKey, {
          iss: 'https://evil.example',
          aud: 'other-client',
          sub: 'subject',
          email: 'new@example.com',
          email_verified: true,
          nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      },
    })

    await expect(completeOidcCallback(db, 'https://app.example', new URLSearchParams({ state, code: 'code' })))
      .rejects.toThrow(/issuer|audience/i)
    expect(getUserByEmail(db, 'new@example.com')).toBeUndefined()
  })
})
