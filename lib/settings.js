// nodebb-plugin-user-invitations
// Plugin settings, stored with NodeBB's meta.settings under "userinvitations", one field each.

const winston = require.main.require('winston')

const db = require.main.require('./src/database')
const meta = require.main.require('./src/meta')
const pubsub = require.main.require('./src/pubsub')

const HASH = 'userinvitations'
// Sorted set: email invited from the admin page -> time it was sent. They are not tied to a user.
const ADMIN_INVITES = 'invitation:admin'

const defaults = {
  defaultInvitations: 10,
  // How many invitation emails a member may send (and resend) in 24 hours. 0 is no limit.
  // Administrators have no limit.
  emailLimit: 20,
  restrictRegistration: 0,
  magicLogin: 0,
  inviteGroup: 'registered-users',
  // Subject line of the invitation email. Empty means NodeBB's default, "Invitation from {site_title}".
  emailSubject: ''
}

// The stored settings, kept in memory so they can be read without waiting.
let current = {}

const isOn = value => value === true || value === 'true' || value === 'on' || parseInt(value, 10) === 1
const isRestricted = () => isOn(current.restrictRegistration)

async function refresh () {
  current = await meta.settings.get(HASH) || {}
}

// Saved settings apply at once, so NodeBB's "restart needed" notice is not asked for.
async function store (values) {
  await meta.settings.set(HASH, values, true)
  await refresh()
}

// Up to version 0.7.0 the settings were one JSON string in the field "_", written by NodeBB's old
// Settings class, with the emails invited from the admin page among them.
async function migrate () {
  const { _: json } = await meta.settings.get(HASH) || {}
  if (!json) return

  let old
  try {
    old = typeof json === 'string' ? JSON.parse(json) : json
  } catch (err) {
    winston.error(`[user-invitations] Could not read the settings saved by an older version: ${err.message}`)
  }
  old = old && typeof old === 'object' ? old : {}

  const emails = Array.isArray(old.invitedUsers) ? old.invitedUsers : []
  const now = Date.now()
  for (const [i, email] of emails.entries()) await exports.addAdminInvite(email, now + i)

  // Emptying "_" is what marks this as done.
  const values = { _: '', v: '' }
  for (const key of Object.keys(defaults)) {
    if (old[key] !== undefined && old[key] !== null) values[key] = typeof old[key] === 'boolean' ? Number(old[key]) : old[key]
  }
  await meta.settings.set(HASH, values, true)
  winston.info('[user-invitations] Moved the settings to the new format.')
}

// Read the settings. Runs before anything else when NodeBB starts.
exports.load = async () => {
  await migrate()
  await refresh()
  // Also fired when another NodeBB process saves them.
  pubsub.on(`action:settings.set.${HASH}`, () => {
    refresh().catch(err => winston.error(`[user-invitations] Could not read the settings: ${err.stack}`))
  })
  if (isRestricted()) winston.info('[user-invitations] Registration is restricted to invited emails.')
}

exports.isRestricted = isRestricted
exports.isMagicLoginEnabled = () => isOn(current.magicLogin)

exports.getDefaultInvitations = () => {
  const value = parseInt(current.defaultInvitations, 10)
  return value >= 0 ? value : defaults.defaultInvitations
}

exports.getEmailLimit = () => {
  const value = parseInt(current.emailLimit, 10)
  return value >= 0 ? value : defaults.emailLimit
}

exports.getEmailSubject = () => String(current.emailSubject || '').trim()

exports.getInviteGroup = () => String(current.inviteGroup || defaults.inviteGroup)

// Emails invited from the admin page, earliest first.
exports.getAdminInvites = () => db.getSortedSetRange(ADMIN_INVITES, 0, -1)

exports.isAdminInvite = async email => !!email && await db.isSortedSetMember(ADMIN_INVITES, email)

exports.addAdminInvite = async (email, time = Date.now()) => {
  email = String(email || '').trim().toLowerCase()
  if (email) await db.sortedSetAdd(ADMIN_INVITES, time, email)
}

exports.removeAdminInvite = email => db.sortedSetRemove(ADMIN_INVITES, email)

exports.setInviteGroup = group => store({ inviteGroup: String(group || defaults.inviteGroup) })

exports.save = async ({ restrictRegistration, magicLogin, inviteGroup, defaultInvitations, emailLimit, emailSubject }) => {
  const amount = parseInt(defaultInvitations, 10)
  const values = {
    restrictRegistration: restrictRegistration ? 1 : 0,
    magicLogin: magicLogin ? 1 : 0,
    inviteGroup: String(inviteGroup || defaults.inviteGroup),
    defaultInvitations: amount >= 0 ? amount : defaults.defaultInvitations,
    emailSubject: String(emailSubject || '').trim()
  }
  if (emailLimit !== undefined) {
    const limit = parseInt(emailLimit, 10)
    values.emailLimit = limit >= 0 ? limit : defaults.emailLimit
  }
  await store(values)
}
