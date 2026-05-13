export function assertSingleOwnerAdmin(db, user) {
  if (!user || user.role !== 'admin') {
    const err = new Error('Admin role required')
    err.status = 403
    throw err
  }

  const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").all()
  if (admins.length !== 1 || admins[0].id !== user.id) {
    const err = new Error('Managed mode requires exactly one owner/admin')
    err.status = 409
    throw err
  }

  return user
}
