// nodebb-plugin-user-invitations
// Invitation data and the hooks that act on it.

const nconf = require.main.require('nconf')
const winston = require.main.require('winston')

const db = require.main.require('./src/database')
const emailer = require.main.require('./src/emailer')
const groups = require.main.require('./src/groups')
const meta = require.main.require('./src/meta')
const rewards = require.main.require('./src/rewards')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const utils = require.main.require('./src/utils')

const settings = require('./settings')

// Several users may invite the same email (#44), so pending invitations are kept both ways.
// Sorted set per user: invited email -> time it was sent.
const sentKey = uid => `invitation:sent:${uid}`
// Sorted set per email: uid of each user who invited it -> time it was sent.
const invitersKey = email => `invitation:inviters:${email}`
// Before #44: sorted set of invited email -> uid of the only user who invited it.
const LEGACY_PENDING = 'invitation:uid'
// Sorted set: uid of the user who joined -> uid of the user who invited them.
const ACCEPTED = 'user:invitedby'
// Set of uids that have already been credited to a referral link.
const REFERRED = 'invitation:reflinks'
// User field holding the invited email a new account registered with, until it is confirmed.
const CLAIM_FIELD = 'invitation:claim'
// User field holding the referral link (userslug) the new account came through, until it is confirmed.
const CLAIM_REF_FIELD = 'invitation:claimref'
const COOLDOWN_FIELD = 'user-reinvite-cooldown'
const COOLDOWN = 5 * 60 * 1000
// A referral is only credited by the login that follows registration.
const REFERRAL_WINDOW = 60 * 1000

exports.cookieName = 'pluginUserInvitationsRef'

const normalize = email => String(email || '').trim().toLowerCase()

exports.getPending = uid => db.getSortedSetRange(sentKey(uid), 0, -1)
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

// The uids of the users who invited an email, earliest first.
exports.getInviters = async (email) => {
  email = normalize(email)
  if (!email) return []
  return (await db.getSortedSetRange(invitersKey(email), 0, -1)).map(uid => parseInt(uid, 10)).filter(Boolean)
}

exports.hasInvited = async (uid, email) => {
  email = normalize(email)
  return !!(uid && email) && db.isSortedSetMember(invitersKey(email), uid)
}

exports.isInvitedByAdmin = email => settings.getAdminInvites().includes(normalize(email))

exports.isInvitedByUser = async email => (await exports.getInviters(email)).length > 0

exports.isInvited = async (email) => {
  email = normalize(email)
  if (!email) return false
  return exports.isInvitedByAdmin(email) || await exports.isInvitedByUser(email)
}

// Sort a list of emails into those that uid (0 for the admin page) can invite and those it can't.
// An email someone else invited can still be invited: whoever's invitation is used gets the credit.
exports.filterEmails = async (emails, uid) => {
  const result = { available: [], unavailable: [], error: [] }
  uid = parseInt(uid, 10) || 0

  emails = [...new Set((Array.isArray(emails) ? emails : []).map(normalize).filter(Boolean))]

  for (const email of emails) {
    const alreadyInvited = uid ? await exports.hasInvited(uid, email) : exports.isInvitedByAdmin(email)
    if (!utils.isEmailValid(email)) {
      result.error.push(email)
    } else if (alreadyInvited || !await user.email.available(email)) {
      result.unavailable.push(email)
    } else {
      result.available.push(email)
    }
  }

  return result
}

// Record an invitation and email it. A uid of 0 is an invitation from the admin page.
exports.invite = async (email, uid) => {
  email = normalize(email)
  uid = parseInt(uid, 10) || 0

  if (uid) {
    const now = Date.now()
    await Promise.all([
      db.sortedSetAdd(sentKey(uid), now, email),
      db.sortedSetAdd(invitersKey(email), now, uid),
    ])
  } else {
    await settings.setAdminInvites(settings.getAdminInvites().concat(email))
  }

  await exports.sendEmail(email, uid)
}

exports.sendEmail = async (email, uid) => {
  const site_title = meta.config.title || meta.config.browserTitle || 'NodeBB'
  const inviter = uid ? await user.getUserFields(uid, ['username', 'userslug']) : null
  const username = inviter ?
    inviter.username :
    await translator.translate('[[invite:an-admin]]', meta.config.defaultLang)
  // A user's invitation goes through their referral link, so the account it creates is
  // credited to them even when other users invited the same email.
  const registerLink = inviter && inviter.userslug ?
    `${nconf.get('url')}/ref/${encodeURIComponent(inviter.userslug)}` :
    `${nconf.get('url')}/register`

  try {
    await emailer.sendToEmail('user-invitation', email, meta.config.defaultLang, {
      site_title,
      username,
      registerLink,
      subject: `[[email:invite, ${site_title}]]`,
    })
  } catch (err) {
    winston.warn(`[user-invitations] Could not email the invitation to ${email}: ${err.message}`)
  }
}

exports.uninvite = async (email, uid) => {
  email = normalize(email)
  if (uid) {
    await Promise.all([
      db.sortedSetRemove(sentKey(uid), email),
      db.sortedSetRemove(invitersKey(email), uid),
    ])
  } else {
    await settings.setAdminInvites(settings.getAdminInvites().filter(invited => invited !== email))
  }
}

exports.checkCooldown = async (uid) => {
  const cooldown = parseInt(await db.getObjectField(`user:${uid}`, COOLDOWN_FIELD), 10) || 0
  if (cooldown > Date.now()) throw new Error('[[invite:resend-cooldown]]')
  await db.setObjectField(`user:${uid}`, COOLDOWN_FIELD, Date.now() + COOLDOWN)
}

async function checkRewards (inviter) {
  await rewards.checkConditionAndRewardUser({
    uid: inviter,
    condition: 'invite/accepted-invitations',
    method: async () => (await exports.getAcceptedUids(inviter)).length,
  })
}

// The uid a referral link (userslug) belongs to, or 0.
async function getRefUid (ref) {
  return ref ? parseInt(await user.getUidByUserslug(String(ref)), 10) || 0 : 0
}

// A new user took up an invitation sent to their email. ref is the referral link they came
// through, if any: when its owner invited this email they get the credit, otherwise the
// user who invited it first does.
async function accept (uid, email, ref) {
  email = normalize(email)

  const inviters = await exports.getInviters(email)
  const byAdmin = exports.isInvitedByAdmin(email)
  if (!inviters.length && !byAdmin) return

  await groups.join(settings.getInviteGroup(), uid)

  if (byAdmin) await exports.uninvite(email, 0)

  if (inviters.length) {
    const refUid = await getRefUid(ref)
    const inviter = inviters.includes(refUid) ? refUid : inviters[0]

    await db.sortedSetAdd(ACCEPTED, inviter, uid)
    // The email is taken now, so every other invitation to it is withdrawn and its sender
    // gets the invitation back.
    await Promise.all([
      db.sortedSetRemove(inviters.map(sentKey), email),
      db.delete(invitersKey(email)),
    ])
    await checkRewards(inviter)

    winston.verbose(`[user-invitations] uid ${uid} accepted the invitation from uid ${inviter} sent to ${email}`)
  } else {
    winston.verbose(`[user-invitations] uid ${uid} accepted the invitation sent to ${email}`)
  }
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
  const { req, userData } = data

  // Remember the referral link this registration came through. userData is kept in the
  // session until the account is created, and reaches action:user.create as its data.
  const ref = req && req.cookies && req.cookies[exports.cookieName]
  if (userData && ref) userData.invitationRef = String(ref)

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

    const ref = data.invitationRef ? String(data.invitationRef) : ''
    const confirmed = await user.getUserFields(uid, ['email', 'email:confirmed'])
    if (confirmed['email:confirmed'] && normalize(confirmed.email) === email) {
      await accept(uid, email, ref)
    } else {
      await db.setObjectFields(`user:${uid}`, { [CLAIM_FIELD]: email, [CLAIM_REF_FIELD]: ref })
    }
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
}

// Hook: action:user.email.confirmed
exports.emailConfirmed = async ({ uid, email }) => {
  try {
    const { [CLAIM_FIELD]: claim, [CLAIM_REF_FIELD]: ref } = await db.getObjectFields(`user:${uid}`, [CLAIM_FIELD, CLAIM_REF_FIELD])
    if (!claim) return

    await db.deleteObjectFields(`user:${uid}`, [CLAIM_FIELD, CLAIM_REF_FIELD])
    if (claim === normalize(email)) await accept(uid, claim, ref)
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

    const [inviter, joindate, alreadyReferred, alreadyInvited, email] = await Promise.all([
      user.getUidByUserslug(String(ref)),
      user.getUserField(uid, 'joindate'),
      db.isSetMember(REFERRED, uid),
      db.isSortedSetMember(ACCEPTED, uid),
      user.email.getEmailForValidation(uid),
    ])

    if (!inviter || parseInt(inviter, 10) === parseInt(uid, 10)) return
    if (alreadyReferred || alreadyInvited) return
    if (!(joindate > Date.now() - REFERRAL_WINDOW)) return
    // Users emailed invitations to this address, so accepting it credits one of them instead.
    if (await exports.isInvitedByUser(email)) return

    await db.setAdd(REFERRED, uid)
    // Referral links are not limited, so the referring user gets the invitation back.
    await exports.incMax(inviter, 1)
    await db.sortedSetAdd(ACCEPTED, inviter, uid)
    await groups.join(settings.getInviteGroup(), uid)
    await checkRewards(inviter)

    winston.verbose(`[user-invitations] uid ${uid} was referred by uid ${inviter}`)
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
}

// Hook: static:user.delete
exports.userDelete = async ({ uid }) => {
  const pending = await exports.getPending(uid)
  await Promise.all([
    db.sortedSetRemove(ACCEPTED, uid),
    db.setRemove(REFERRED, uid),
    db.sortedSetsRemoveRangeByScore([ACCEPTED], uid, uid),
    db.sortedSetsRemove(pending.map(invitersKey), uid),
    db.delete(sentKey(uid)),
  ])
}

// Moves pending invitations from the one-inviter-per-email set used before #44.
exports.migrate = async () => {
  if (!await db.exists(LEGACY_PENDING)) return

  const legacy = await db.getSortedSetRangeWithScores(LEGACY_PENDING, 0, -1)
  const now = Date.now()
  const entries = []
  for (const { value, score } of legacy) {
    const email = normalize(value)
    const uid = parseInt(score, 10)
    if (!email || !uid) continue
    entries.push([sentKey(uid), now, email], [invitersKey(email), now, uid])
  }

  if (entries.length) await db.sortedSetAddBulk(entries)
  await db.delete(LEGACY_PENDING)
  winston.info(`[user-invitations] Moved ${legacy.length} pending invitations to the new format.`)
}
