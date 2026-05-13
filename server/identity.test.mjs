import { describe, expect, it } from 'vitest'
import { bootstrapAdmin } from './auth.mjs'
import { createUser, getUserById, hasAdmin, openDatabase, publicUser, updateOrdinaryUser } from './db.mjs'
import { assertSingleOwnerAdmin } from './permissions.mjs'

describe('managed identity single-owner boundary', () => {
  it('bootstraps exactly one owner/admin', async () => {
    const db = openDatabase(':memory:')

    const owner = await bootstrapAdmin(db, {
      email: 'owner@example.com',
      name: 'Owner',
      password: 'password-1',
    })

    expect(hasAdmin(db)).toBe(true)
    expect(publicUser(owner)).toMatchObject({ email: 'owner@example.com', role: 'admin' })

    await expect(bootstrapAdmin(db, {
      email: 'second@example.com',
      name: 'Second',
      password: 'password-2',
    })).rejects.toMatchObject({ status: 409 })
  })

  it('blocks second admin creation and promotion at the database boundary', async () => {
    const db = openDatabase(':memory:')
    const owner = createUser(db, { email: 'owner@example.com', name: 'Owner', role: 'admin' })
    const user = createUser(db, { email: 'user@example.com', name: 'User', role: 'user' })

    expect(() => createUser(db, { email: 'second@example.com', name: 'Second', role: 'admin' }))
      .toThrow(/owner\/admin already exists/i)
    expect(() => db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id))
      .toThrow(/only one owner\/admin is allowed/i)
    expect(() => db.prepare("UPDATE users SET role = 'user' WHERE id = ?").run(owner.id))
      .toThrow(/owner\/admin cannot be demoted/i)
    expect(() => db.prepare('DELETE FROM users WHERE id = ?').run(owner.id))
      .toThrow(/owner\/admin cannot be deleted/i)
    expect(getUserById(db, user.id).role).toBe('user')
    expect(getUserById(db, owner.id).role).toBe('admin')
  })

  it('allows only ordinary-user status and quota updates', () => {
    const db = openDatabase(':memory:')
    const owner = createUser(db, { email: 'owner@example.com', name: 'Owner', role: 'admin' })
    const user = createUser(db, { email: 'user@example.com', name: 'User', role: 'user' })

    expect(updateOrdinaryUser(db, user.id, { status: 'disabled', quotaLimit: 12 })).toMatchObject({
      id: user.id,
      role: 'user',
      status: 'disabled',
      quotaLimit: 12,
    })

    expect(() => updateOrdinaryUser(db, user.id, { role: 'admin' }))
      .toThrow(/roles cannot be changed/i)
    expect(() => updateOrdinaryUser(db, owner.id, { status: 'disabled' }))
      .toThrow(/owner\/admin account cannot be edited/i)
  })

  it('rejects ordinary users for owner/admin-only APIs', () => {
    const db = openDatabase(':memory:')
    const owner = createUser(db, { email: 'owner@example.com', name: 'Owner', role: 'admin' })
    const user = createUser(db, { email: 'user@example.com', name: 'User', role: 'user' })

    expect(assertSingleOwnerAdmin(db, owner)).toMatchObject({ id: owner.id })
    expect(() => assertSingleOwnerAdmin(db, user)).toThrow(/admin role required/i)
  })
})
