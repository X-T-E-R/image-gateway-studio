import { randomBytes, scrypt as scryptCallback, timingSafeEqual, randomUUID, createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { createUser, getUserByEmail, getUserById, hashToken, hasAdmin, publicUser } from './db.mjs'
import { nowIso } from './core.mjs'

const scrypt = promisify(scryptCallback)
const PASSWORD_PREFIX = 'scrypt:v1:'
const SESSION_DAYS = 14
export const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'gip_session'

export function parseCookies(header = '') {
  const cookies = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (key) cookies[key] = decodeURIComponent(value)
  }
  return cookies
}

function cookieOptions(maxAgeSeconds = null) {
  const secure = process.env.COOKIE_SECURE === 'true' || process.env.PUBLIC_BASE_URL?.startsWith('https://')
  return [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    secure ? 'Secure' : '',
    maxAgeSeconds == null ? '' : `Max-Age=${maxAgeSeconds}`,
  ].filter(Boolean).join('; ')
}

export function sessionCookie(token) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; ${cookieOptions(SESSION_DAYS * 24 * 60 * 60)}`
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; ${cookieOptions(0)}`
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('base64url')
  const derived = await scrypt(String(password), salt, 64)
  return `${PASSWORD_PREFIX}${salt}:${Buffer.from(derived).toString('base64url')}`
}

export async function verifyPassword(password, storedHash) {
  if (!storedHash || !String(storedHash).startsWith(PASSWORD_PREFIX)) return false
  const [salt, hashText] = String(storedHash).slice(PASSWORD_PREFIX.length).split(':')
  const expected = Buffer.from(hashText, 'base64url')
  const actual = await scrypt(String(password), salt, expected.length)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function createSession(db, userId) {
  const token = randomBytes(32).toString('base64url')
  const timestamp = nowIso()
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString()
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(hashToken(token), userId, timestamp, expires)
  return token
}

export function deleteSession(db, token) {
  if (!token) return
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token))
}

export function getUserFromRequest(db, req) {
  const cookies = parseCookies(req.headers.cookie)
  const token = cookies[SESSION_COOKIE_NAME]
  if (!token) return null

  const row = db.prepare(`
    SELECT users.*
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(hashToken(token), nowIso())

  if (!row || row.status !== 'active') return null
  return row
}

export function cleanupExpiredSessions(db) {
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso())
  db.prepare('DELETE FROM oidc_states WHERE expires_at <= ?').run(nowIso())
}

export async function bootstrapAdmin(db, input) {
  if (hasAdmin(db)) {
    const err = new Error('Admin already exists')
    err.status = 409
    throw err
  }

  const email = String(input.email || '').trim().toLowerCase()
  const password = String(input.password || '')
  if (!email || !email.includes('@')) {
    const err = new Error('Valid email is required')
    err.status = 400
    throw err
  }
  if (password.length < 8) {
    const err = new Error('Password must be at least 8 characters')
    err.status = 400
    throw err
  }

  const user = createUser(db, {
    email,
    name: input.name || 'Admin',
    role: 'admin',
    passwordHash: await hashPassword(password),
    quotaLimit: null,
  })
  return user
}

export async function authenticatePassword(db, email, password) {
  const user = getUserByEmail(db, email)
  if (!user || user.status !== 'active' || !(await verifyPassword(password, user.password_hash))) {
    const err = new Error('Invalid email or password')
    err.status = 401
    throw err
  }
  return user
}

export async function createPasswordUserFromInvite(db, input) {
  const email = String(input.email || '').trim().toLowerCase()
  const password = String(input.password || '')
  const inviteCode = String(input.inviteCode || '').trim()
  if (!email || !email.includes('@')) {
    const err = new Error('Valid email is required')
    err.status = 400
    throw err
  }
  if (password.length < 8) {
    const err = new Error('Password must be at least 8 characters')
    err.status = 400
    throw err
  }
  if (getUserByEmail(db, email)) {
    const err = new Error('Email already registered')
    err.status = 409
    throw err
  }

  const invite = consumeInvite(db, inviteCode)
  const user = createUser(db, {
    email,
    name: input.name || email.split('@')[0],
    role: 'user',
    passwordHash: await hashPassword(password),
    quotaLimit: invite.quota_limit,
  })
  return user
}

export function hashInviteCode(code) {
  return createHash('sha256').update(String(code).trim()).digest('hex')
}

export function createInviteCode() {
  return randomBytes(12).toString('base64url')
}

export function consumeInvite(db, code) {
  return consumeInviteByHash(db, hashInviteCode(code))
}

export function consumeInviteByHash(db, hash) {
  const invite = db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(hash)
  if (!invite || invite.disabled) {
    const err = new Error('Invite code is invalid')
    err.status = 400
    throw err
  }
  if (invite.expires_at && invite.expires_at <= nowIso()) {
    const err = new Error('Invite code has expired')
    err.status = 400
    throw err
  }
  if (invite.max_uses != null && invite.used_count >= invite.max_uses) {
    const err = new Error('Invite code has no remaining uses')
    err.status = 400
    throw err
  }
  db.prepare('UPDATE invites SET used_count = used_count + 1, updated_at = ? WHERE id = ?').run(nowIso(), invite.id)
  return invite
}

export function createInvite(db, actorUserId, input) {
  const code = createInviteCode()
  const timestamp = nowIso()
  const id = randomUUID()
  db.prepare(`
    INSERT INTO invites (
      id, code_hash, code_preview, note, max_uses, quota_limit, expires_at,
      disabled, created_by, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    id,
    hashInviteCode(code),
    `${code.slice(0, 4)}…${code.slice(-4)}`,
    String(input.note || '').trim(),
    input.maxUses == null || input.maxUses === '' ? 1 : Math.max(1, Math.trunc(Number(input.maxUses))),
    input.quotaLimit == null || input.quotaLimit === '' ? null : Math.max(0, Math.trunc(Number(input.quotaLimit))),
    input.expiresAt || null,
    actorUserId,
    timestamp,
    timestamp,
  )
  return {
    ...db.prepare('SELECT * FROM invites WHERE id = ?').get(id),
    code,
  }
}

export function listInvites(db) {
  return db.prepare(`
    SELECT invites.*, users.email AS created_by_email
    FROM invites
    LEFT JOIN users ON users.id = invites.created_by
    ORDER BY invites.created_at DESC
  `).all().map(publicInvite)
}

export function publicInvite(row) {
  return {
    id: row.id,
    codePreview: row.code_preview,
    note: row.note,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    quotaLimit: row.quota_limit,
    expiresAt: row.expires_at,
    disabled: Boolean(row.disabled),
    createdBy: row.created_by_email || row.created_by || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.code ? { code: row.code } : {}),
  }
}

export function userSessionResponse(user) {
  return publicUser(user)
}

export function requireExistingUser(db, userId) {
  const user = getUserById(db, userId)
  if (!user) {
    const err = new Error('User not found')
    err.status = 404
    throw err
  }
  return user
}
