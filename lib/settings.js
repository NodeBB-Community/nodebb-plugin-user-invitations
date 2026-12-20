// nodebb-plugin-user-invitations
// Plugin settings, stored with NodeBB's Settings class under "userinvitations".

const Settings = require.main.require('./src/settings')
const winston = require.main.require('winston')

const defaults = {
  defaultInvitations: 10,
  // How many invitation emails a member may send (and resend) in 24 hours. 0 is no limit.
  // Administrators have no limit.
  emailLimit: 20,
  restrictRegistration: 0,
  magicLogin: 0,
  inviteGroup: 'registered-users',
  invitedUsers: [],
  // Subject line of the invitation email. Empty means NodeBB's default, "Invitation from {site_title}".
  emailSubject: '',
}

let resolveReady
const ready = new Promise((resolve) => { resolveReady = resolve })

const settings = new Settings('userinvitations', '1.0.0', defaults, () => {
  if (isRestricted()) winston.info('[user-invitations] Registration is restricted to invited emails.')
  resolveReady()
})

const isOn = value => value === true || value === 'true' || value === 'on' || parseInt(value, 10) === 1

function isRestricted () {
  return isOn(settings.get('restrictRegistration'))
}

function persist () {
  return new Promise((resolve, reject) => {
    settings.persist(err => (err ? reject(err) : resolve()))
  })
}

exports.ready = ready
exports.isRestricted = isRestricted
exports.isMagicLoginEnabled = () => isOn(settings.get('magicLogin'))

exports.getDefaultInvitations = () => {
  const value = parseInt(settings.get('defaultInvitations'), 10)
  return value >= 0 ? value : defaults.defaultInvitations
}

exports.getEmailLimit = () => {
  const value = parseInt(settings.get('emailLimit'), 10)
  return value >= 0 ? value : defaults.emailLimit
}

exports.getEmailSubject = () => String(settings.get('emailSubject') || '').trim()

exports.getInviteGroup = () => settings.get('inviteGroup') || defaults.inviteGroup

// Emails invited from the admin page. They are not tied to a user.
exports.getAdminInvites = () => {
  const list = settings.get('invitedUsers')
  return Array.isArray(list) ? list.map(email => String(email).toLowerCase()) : []
}

exports.setAdminInvites = async (emails) => {
  settings.set('invitedUsers', [...new Set(emails.map(email => String(email).toLowerCase()))])
  await persist()
}

exports.setInviteGroup = async (group) => {
  settings.set('inviteGroup', String(group || defaults.inviteGroup))
  await persist()
}

exports.save = async ({ restrictRegistration, magicLogin, inviteGroup, defaultInvitations, emailLimit, emailSubject }) => {
  settings.set('restrictRegistration', restrictRegistration ? 1 : 0)
  settings.set('magicLogin', magicLogin ? 1 : 0)
  settings.set('inviteGroup', String(inviteGroup || defaults.inviteGroup))
  const amount = parseInt(defaultInvitations, 10)
  settings.set('defaultInvitations', amount >= 0 ? amount : defaults.defaultInvitations)
  if (emailLimit !== undefined) {
    const limit = parseInt(emailLimit, 10)
    settings.set('emailLimit', limit >= 0 ? limit : defaults.emailLimit)
  }
  settings.set('emailSubject', String(emailSubject || '').trim())
  await persist()
}
