// nodebb-plugin-user-invitations
// Invitation data and the hooks that act on it.

const nconf = require.main.require('nconf')
const winston = require.main.require('winston')

const db = require.main.require('./src/database')
const emailer = require.main.require('./src/emailer')
const groups = require.main.require('./src/groups')
const meta = require.main.require('./src/meta')
const plugins = require.main.require('./src/plugins')
const rewards = require.main.require('./src/rewards')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const utils = require.main.require('./src/utils')

const settings = require('./settings')

// Sorted set: invited email -> uid of the user who invited it.
const PENDING = 'invitation:uid'
// Sorted set: uid of the user who joined -> uid of the user who invited them.
const ACCEPTED = 'user:invitedby'
// Set of uids that have already been credited to a referral link.
const REFERRED = 'invitation:reflinks'
// Hash: invited email -> name of the extra group the invitation adds the new user to.
const GROUPS = 'invitation:groups'
// User field holding the invited email a new account registered with, until it is confirmed.
const CLAIM_FIELD = 'invitation:claim'
const COOLDOWN_FIELD = 'user-reinvite-cooldown'
const COOLDOWN = 5 * 60 * 1000
// Value of the core reference key for invitations this plugin mirrors into NodeBB's own list.
const MIRROR = 'nodebb-plugin-user-invitations'
// A referral is only credited by the login that follows registration.
const REFERRAL_WINDOW = 60 * 1000

exports.cookieName = 'pluginUserInvitationsRef'

const normalize = email => String(email || '').trim().toLowerCase()

// Groups an invitation may name, beyond the invite group from the settings, which every
// invited user joins anyway. Admins may pick any group that is not a system group.
// Other users may pick a group they belong to; a private or hidden one only if they own it.
exports.getInvitableGroups = async (uid, isAdmin) => {
  let candidates
  if (isAdmin) {
    candidates = await groups.getNonPrivilegeGroups('groups:createtime', 0, -1)
  } else {
    const [names] = await groups.getUserGroupMembership('groups:createtime', [uid])
    candidates = await groups.getGroupsData(names.filter(name => !groups.isPrivilegeGroup(name)))
  }

  const isSystem = group => group.system || groups.systemGroups.includes(group.name) ||
    groups.ephemeralGroups.includes(group.name)
  candidates = candidates.filter(group => group && !isSystem(group))

  let owners = candidates.map(() => true)
  if (!isAdmin) owners = await Promise.all(candidates.map(group => groups.ownership.isOwner(uid, group.name)))

  return candidates
    .filter((group, i) => owners[i] || (!group.private && !group.hidden))
    .map(group => ({ name: group.name, displayName: group.displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
}

// Throws unless the inviter may name this group. An empty group name means no extra group.
exports.checkGroup = async (group, uid, isAdmin) => {
  if (!group) return ''
  const allowed = await exports.getInvitableGroups(uid, isAdmin)
  if (!allowed.some(g => g.name === group)) throw new Error('[[invite:invalid-group]]')
  return group
}

// Pending invitations as { email, group, groupName } for the invitation lists.
exports.describe = async (emails) => {
  const names = emails.length ? await db.getObjectFields(GROUPS, emails) : {}
  const groupNames = [...new Set(Object.values(names).filter(Boolean))]
  const data = await groups.getGroupsFields(groupNames, ['displayName'])
  const display = Object.fromEntries(groupNames.map((name, i) => [name, (data[i] && data[i].displayName) || name]))

  return emails.map(email => ({
    email,
    group: names[email] || '',
    groupName: names[email] ? display[names[email]] : ''
  }))
}

// The extra group an invitation names, or null.
exports.getInviteGroup = email => db.getObjectField(GROUPS, normalize(email))

exports.forgetGroups = async (emails) => {
  if (emails.length) await db.deleteObjectFields(GROUPS, emails.map(normalize))
}

exports.getPending = uid => db.getSortedSetRangeByScore(PENDING, 0, -1, uid, uid)
exports.getAcceptedUids = uid => db.getSortedSetRangeByScore(ACCEPTED, 0, -1, uid, uid)

exports.getMax = async (uid) => {
  const max = parseInt(await db.getObjectField(`user:${uid}`, 'invitesmax'), 10)
  return max >= 0 ? max : settings.getDefaultInvitations()
}

exports.setMax = async (uid, amount) => {
  amount = parseInt(amount, 10)
  if (!(amount >= 0)) throw new Error('[[error:invalid-data]]')
  await db.setObjectField(`user:${uid}`, 'invitesmax', amount)
}

exports.incMax = async (uid, amount) => {
  amount = parseInt(amount, 10)
  if (!amount) return
  await exports.setMax(uid, Math.max(0, await exports.getMax(uid) + amount))
}

exports.getUserInvitations = async (uid) => {
  const [pending, acceptedUids, max] = await Promise.all([
    exports.getPending(uid),
    exports.getAcceptedUids(uid),
    exports.getMax(uid),
  ])
  const accepted = (await user.getUsersFields(acceptedUids, ['uid', 'username', 'userslug', 'picture']))
    .filter(userData => userData && userData.uid)

  return {
    pending,
    accepted,
    max,
    available: Math.max(0, max - pending.length - acceptedUids.length),
  }
}

// The uid that invited an email, or 0.
exports.getInviter = async email => parseInt(await db.sortedSetScore(PENDING, normalize(email)), 10) || 0

exports.isInvitedByAdmin = email => settings.getAdminInvites().includes(normalize(email))

exports.isInvited = async (email) => {
  email = normalize(email)
  if (!email) return false
  return exports.isInvitedByAdmin(email) || await db.isSortedSetMember(PENDING, email)
}

// Sort a list of emails into those that can be invited and those that can't.
exports.filterEmails = async (emails) => {
  const result = { available: [], unavailable: [], error: [] }

  emails = [...new Set((Array.isArray(emails) ? emails : []).map(normalize).filter(Boolean))]

  for (const email of emails) {
    if (!utils.isEmailValid(email)) {
      result.error.push(email)
    } else if (await exports.isInvited(email) || !await user.email.available(email)) {
      result.unavailable.push(email)
    } else {
      result.available.push(email)
    }
  }

  return result
}

// NodeBB core keeps its own invitation list, shown in the registration queue. Invitations sent
// with this plugin are mirrored into it under the inviting uid (the acting admin for invitations
// from the admin page), with the same keys user.sendInvitationEmail writes, minus the token.
async function mirrorAdd (uid, email) {
  if (!uid) return
  await Promise.all([
    db.setAdd(`invitation:uid:${uid}`, email),
    db.setAdd('invitation:uids', uid),
    db.set(`invitation:uid:${uid}:invited:${email}`, MIRROR),
  ])
}

// The uids an email is mirrored under. Invitations sent with core itself are left alone.
async function getMirrorUids (email) {
  const uids = await db.getSetMembers('invitation:uids')
  const values = await Promise.all(uids.map(uid => db.get(`invitation:uid:${uid}:invited:${email}`)))
  return uids.filter((uid, i) => values[i] === MIRROR).map(uid => parseInt(uid, 10))
}

async function mirrorRemove (email) {
  for (const uid of await getMirrorUids(email)) {
    await Promise.all([
      db.setRemove(`invitation:uid:${uid}`, email),
      db.delete(`invitation:uid:${uid}:invited:${email}`),
    ])
    if (!await db.setCount(`invitation:uid:${uid}`)) await db.setRemove('invitation:uids', uid)
  }
}

// Mirror the invitations that were pending before this plugin mirrored them.
exports.syncCoreList = async () => {
  const pending = await db.getSortedSetRangeWithScores(PENDING, 0, -1)
  for (const { value, score } of pending) {
    if (!await db.exists(`invitation:uid:${score}:invited:${value}`)) await mirrorAdd(score, value)
  }
}

// Record an invitation and email it. A uid of 0 is an invitation from the admin page, sent by
// the admin adminUid. group is an extra group to add the new user to, already checked with
// checkGroup.
exports.invite = async (email, uid, adminUid, group) => {
  email = normalize(email)
  uid = parseInt(uid, 10) || 0

  if (group) await db.setObjectField(GROUPS, email, group)

  if (uid) {
    await db.sortedSetAdd(PENDING, uid, email)
  } else {
    await settings.setAdminInvites(settings.getAdminInvites().concat(email))
  }
  await mirrorAdd(uid || parseInt(adminUid, 10) || 0, email)

  await exports.sendEmail(email, uid)
}

exports.sendEmail = async (email, uid) => {
  const site_title = meta.config.title || meta.config.browserTitle || 'NodeBB'
  const username = uid ?
    await user.getUserField(uid, 'username') :
    await translator.translate('[[invite:an-admin]]', meta.config.defaultLang)

  try {
    await emailer.sendToEmail('user-invitation', email, meta.config.defaultLang, {
      site_title,
      username,
      registerLink: `${nconf.get('url')}/register`,
      subject: `[[email:invite, ${site_title}]]`,
    })
  } catch (err) {
    winston.warn(`[user-invitations] Could not email the invitation to ${email}: ${err.message}`)
  }
}

exports.uninvite = async (email, uid) => {
  email = normalize(email)
  await db.deleteObjectField(GROUPS, email)
  if (uid) {
    await db.sortedSetRemove(PENDING, email)
  } else {
    await settings.setAdminInvites(settings.getAdminInvites().filter(invited => invited !== email))
  }
  await mirrorRemove(email)
}

exports.checkCooldown = async (uid) => {
  const cooldown = parseInt(await db.getObjectField(`user:${uid}`, COOLDOWN_FIELD), 10) || 0
  if (cooldown > Date.now()) throw new Error('[[invite:resend-cooldown]]')
  await db.setObjectField(`user:${uid}`, COOLDOWN_FIELD, Date.now() + COOLDOWN)
}

// Lets other plugins act on a new user joining through an invitation or a referral link.
// referrerUid is 0 when the invitation was sent from the ACP.
function fireReferred (uid, referrerUid, method, email) {
  plugins.hooks.fire('action:user-invitations.referred', {
    uid: parseInt(uid, 10),
    referrerUid: parseInt(referrerUid, 10) || 0,
    method,
    email: email || null,
  })
}

async function checkRewards (inviter) {
  await rewards.checkConditionAndRewardUser({
    uid: inviter,
    condition: 'invite/accepted-invitations',
    method: async () => (await exports.getAcceptedUids(inviter)).length,
  })
}

async function setInvitedBy (uid, inviter) {
  if (await user.getUserField(uid, 'invitedBy')) return
  await user.setUserField(uid, 'invitedBy', inviter)
}

// A new user took up an invitation sent to their email.
async function accept (uid, email) {
  email = normalize(email)

  const inviter = await exports.getInviter(email)
  const byAdmin = exports.isInvitedByAdmin(email)
  if (!inviter && !byAdmin) return

  const group = await exports.getInviteGroup(email)
  await groups.join(settings.getInviteGroup(), uid)
  // The group may have been deleted or renamed since the invitation was sent.
  if (group && await groups.exists(group)) await groups.join(group, uid)
  await db.deleteObjectField(GROUPS, email)

  if (byAdmin) await exports.uninvite(email, 0)

  if (inviter) {
    await db.sortedSetAdd(ACCEPTED, inviter, uid)
    await db.sortedSetRemove(PENDING, email)
    await checkRewards(inviter)
  }
  await mirrorRemove(email)

  fireReferred(uid, inviter, 'invitation', email)

  winston.verbose(`[user-invitations] uid ${uid} accepted the invitation sent to ${email}`)
}

// Why an email may not be used to register, or null if it may.
async function getRestriction (email) {
  if (!settings.isRestricted()) return null

  email = normalize(email)
  if (!email) return '[[invite:email-required]]'
  if (!await exports.isInvited(email)) return `[[invite:not-invited]] ${email}`

  return null
}

// Hook: filter:register.check
// NodeBB asks for the email on the step after the registration form, where saveEmail below
// checks it. A request that already carries an email skips that step, so it is checked here.
exports.registerCheck = async (data) => {
  const { userData } = data

  if (userData && Object.prototype.hasOwnProperty.call(userData, 'email')) {
    const error = await getRestriction(userData.email)
    if (error) throw new Error(error)
  }

  return data
}

// Hook: filter:user.saveEmail
exports.saveEmail = async (data) => {
  if (!data.registration) return data

  const error = await getRestriction(data.email)
  if (error) {
    data.allowed = false
    data.error = error
  }

  return data
}

// Hook: action:user.create
// NodeBB only stores the email once it is confirmed, so the invitation is claimed here and
// accepted when the confirmation arrives.
exports.userCreate = async ({ user: userData, data }) => {
  try {
    const email = normalize(data && data.email)
    const uid = userData && userData.uid
    if (!uid || !email || !await exports.isInvited(email)) return

    // Core shows invitedBy on the account's info page. It is set at registration, as core does,
    // because core drops its copy of the invitation, and with it the inviting admin, right after.
    const invitedBy = await exports.getInviter(email) || (await getMirrorUids(email))[0]
    if (invitedBy) await setInvitedBy(uid, invitedBy)

    const confirmed = await user.getUserFields(uid, ['email', 'email:confirmed'])
    if (confirmed['email:confirmed'] && normalize(confirmed.email) === email) {
      await accept(uid, email)
    } else {
      await db.setObjectField(`user:${uid}`, CLAIM_FIELD, email)
    }
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
}

// Hook: action:user.email.confirmed
exports.emailConfirmed = async ({ uid, email }) => {
  try {
    const claim = await db.getObjectField(`user:${uid}`, CLAIM_FIELD)
    if (!claim) return

    await db.deleteObjectField(`user:${uid}`, CLAIM_FIELD)
    if (claim === normalize(email)) await accept(uid, claim)
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
}

// Hook: action:user.loggedIn
// Credits a referral link when the account that followed it logs in for the first time.
exports.loggedIn = async ({ uid, req }) => {
  try {
    const ref = req && req.cookies && req.cookies[exports.cookieName]
    if (!ref || !uid) return

    const [inviter, joindate, alreadyReferred, alreadyInvited] = await Promise.all([
      user.getUidByUserslug(String(ref)),
      user.getUserField(uid, 'joindate'),
      db.isSetMember(REFERRED, uid),
      db.isSortedSetMember(ACCEPTED, uid),
    ])

    if (!inviter || parseInt(inviter, 10) === parseInt(uid, 10)) return
    if (alreadyReferred || alreadyInvited) return
    if (!(joindate > Date.now() - REFERRAL_WINDOW)) return

    await db.setAdd(REFERRED, uid)
    // Referral links are not limited, so the referring user gets the invitation back.
    await exports.incMax(inviter, 1)
    await db.sortedSetAdd(ACCEPTED, inviter, uid)
    await setInvitedBy(uid, inviter)
    await groups.join(settings.getInviteGroup(), uid)
    await checkRewards(inviter)

    fireReferred(uid, inviter, 'link')

    winston.verbose(`[user-invitations] uid ${uid} was referred by uid ${inviter}`)
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
}

// Hook: static:user.delete
exports.userDelete = async ({ uid }) => {
  await exports.forgetGroups(await exports.getPending(uid))

  await Promise.all([
    db.sortedSetRemove(ACCEPTED, uid),
    db.setRemove(REFERRED, uid),
    db.sortedSetsRemoveRangeByScore([PENDING, ACCEPTED], uid, uid),
  ])
}
