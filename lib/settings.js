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

// The settings an older version saved, from the JSON in "_". Throws if it can't be read.
function parseOld (json) {
  const old = (typeof json === 'string' ? JSON.parse(json) : json) || {}
  const values = {}
  for (const key of Object.keys(defaults)) {
    if (old[key] !== undefined && old[key] !== null) values[key] = typeof old[key] === 'boolean' ? Number(old[key]) : old[key]
  }
  return { values, emails: Array.isArray(old.invitedUsers) ? old.invitedUsers : [] }
}

// Reads can overlap, for example when two administrators save at once. One that started earlier
// must not replace what a later one found.
let started = 0
let applied = 0
async function refresh () {
  const read = ++started
  const stored = await meta.settings.get(HASH) || {}
  // Until migrate() has moved them, or if it fails, the old settings apply. Without them a forum
  // that restricts registration would be open to everyone.
  let old = {}
  try {
    if (stored._) old = parseOld(stored._).values
  } catch (err) {
    // migrate() reports it.
  }
  if (read < applied) return
  applied = read
  current = { ...old, ...stored }
}

// Saved settings apply at once, so NodeBB's "restart needed" notice is not asked for.
async function store (values) {
  await meta.settings.set(HASH, values, true)
  await refresh()
}

// Whether version 0.7.0 or older ran since the settings were last moved.
exports.isOld = async () => !!(await meta.settings.get(HASH) || {})._

// Up to version 0.7.0 the settings were one JSON string in the field "_", written by NodeBB's old
// Settings class, with the emails invited from the admin page among them.
exports.migrate = async () => {
  const stored = await meta.settings.get(HASH) || {}
  if (!stored._) return

  let old = { values: {}, emails: [] }
  try {
    old = parseOld(stored._)
  } catch (err) {
    winston.error(`[user-invitations] Could not read the settings saved by an older version: ${err.message}`)
  }

  const now = Date.now()
  for (const [i, value] of old.emails.entries()) {
    // Version 0.7.0 took any text with an "@". No email is this long, and PostgreSQL can't index it.
    const email = String(value || '')
    if (email.length > 254) {
      winston.warn(`[user-invitations] Dropped an invitation to an invalid email: ${email.slice(0, 60)}...`)
    } else if (!await exports.isAdminInvite(email.trim().toLowerCase())) {
      await exports.addAdminInvite(email, now + i)
    }
  }

  // Emptying "_" is what marks this as done. If the settings were moved before, version 0.7.0 ran
  // again since and saved its defaults in "_", so the settings that were moved are kept.
  const moved = stored.restrictRegistration !== undefined && stored.restrictRegistration !== null
  const values = moved ? {} : { restrictRegistration: 0, ...old.values }
  await meta.settings.set(HASH, { _: '', v: '', ...values }, true)
  await refresh()
  winston.info(moved
    ? '[user-invitations] Ignored settings saved by an older version, because newer ones exist.'
    : '[user-invitations] Moved the settings to the new format.')
}

// Read the settings. Runs before anything else when NodeBB starts, migrate() soon after.
exports.load = async () => {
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

exports.getAdminInviteTime = email => db.sortedSetScore(ADMIN_INVITES, email)

exports.removeAdminInvite = email => db.sortedSetRemove(ADMIN_INVITES, email)

exports.setInviteGroup = group => store({ inviteGroup: String(group || defaults.inviteGroup) })

// A whole number from one of the page's fields, which also accept 1e3 and 2.5, or fallback.
const MAX_AMOUNT = 1e9
function toAmount (value, fallback) {
  const amount = String(value ?? '').trim() === '' ? NaN : Math.floor(Number(value))
  return amount >= 0 ? Math.min(amount, MAX_AMOUNT) : fallback
}

exports.save = async ({ restrictRegistration, magicLogin, inviteGroup, defaultInvitations, emailLimit, emailSubject }) => {
  const values = {
    restrictRegistration: restrictRegistration ? 1 : 0,
    magicLogin: magicLogin ? 1 : 0,
    inviteGroup: String(inviteGroup || defaults.inviteGroup),
    defaultInvitations: toAmount(defaultInvitations, defaults.defaultInvitations),
    emailSubject: String(emailSubject || '').trim()
  }
  if (emailLimit !== undefined) values.emailLimit = toAmount(emailLimit, defaults.emailLimit)
  await store(values)
}
