import { describe, expect, it } from 'vitest'
import { encryptSecret, openDatabase } from './db.mjs'
import { getOidcConfig } from './oidc.mjs'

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
