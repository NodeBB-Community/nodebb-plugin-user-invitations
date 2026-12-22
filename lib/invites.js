// nodebb-plugin-user-invitations
// Invitation data and the hooks that act on it.

const crypto = require('crypto')

const nconf = require.main.require('nconf')
const winston = require.main.require('winston')

const db = require.main.require('./src/database')
const emailer = require.main.require('./src/emailer')
const groups = require.main.require('./src/groups')
const meta = require.main.require('./src/meta')
const plugins = require.main.require('./src/plugins')
const privileges = require.main.require('./src/privileges')
const rewards = require.main.require('./src/rewards')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const utils = require.main.require('./src/utils')

const hash = require('./hash')
const members = require('./members')
const referrals = require('./referrals')
const settings = require('./settings')
const templates = require('./templates')

// Several users may invite the same email (#44), so pending invitations are kept both ways.
// Sorted set per user: invited email -> time it was sent.
const sentKey = uid => `invitation:sent:${uid}`
// Sorted set per email: uid of each user who invited it -> time it was sent.
const invitersKey = email => `invitation:inviters:${email}`
// Before #44: sorted set of invited email -> uid of the only user who invited it.
const LEGACY_PENDING = 'invitation:uid'
// Sorted set: uid of the user who joined -> uid of the user who invited them, or 0 for the admin page.
const ACCEPTED = 'user:invitedby'
// Set of uids that have already been credited to a referral link.
const REFERRED = 'invitation:reflinks'
// Hash: invited email -> name of the extra group the invitation adds the new user to.
const GROUPS = 'invitation:groups'
// Hashes linking each pending invitation to the token in its email link, both ways. Each
// inviter's invitation to an email has its own token, so the link used tells who gets the credit.
// TOKENS: token -> "<uid>:<email>" (uid 0 for the admin page). TOKEN_OF: "<uid>:<email>" -> token.
// Tokens made before #44 are token -> "<email>" and email -> token.
const TOKENS = 'invitation:tokens'
const TOKEN_OF = 'invitation:token'
// User field holding the invited email a new account registered with, until it is confirmed.
const CLAIM_FIELD = 'invitation:claim'
const COOLDOWN_FIELD = 'user-reinvite-cooldown'
const COOLDOWN = 5 * 60 * 1000
// Value of the core reference key for invitations this plugin mirrors into NodeBB's own list.
const MIRROR = 'nodebb-plugin-user-invitations'
// Hash: "<uid>:<email>" of each pending invitation mirrored into core's list (uid 0 for the
// admin page) -> the uid it is mirrored under. Used to notice core deleting a mirror (#84).
const MIRRORS = 'invitation:mirrors'
// Set once the invitations pending before MIRRORS existed have been recorded in it.
const MIRRORS_READY = 'invitation:mirrors:ready'
// Hash: invited email -> uid of the unconfirmed account that registered with it (CLAIM_FIELD).
// Core removes an email's mirrors when an account registers with it, so these are not revoked.
const CLAIMS = 'invitation:claims'
// Set once the claims made before CLAIMS existed have been recorded in it.
const CLAIMS_READY = 'invitation:claims:ready'
// A referral is only credited by the login that follows registration.
const REFERRAL_WINDOW = 60 * 1000

exports.cookieName = 'pluginUserInvitationsRef'
// Session keys holding the invitation link and the referral code link a visitor opened. Hooks
// without the request (filter:user.create, for SSO sign-ups too) can read the session, but not
// cookies, from NodeBB's request context.
exports.sessionKey = 'userInvitationToken'
exports.referralSessionKey = 'userInvitationReferral'

const normalize = email => String(email || '').trim().toLowerCase()

// Groups an invitation may name, beyond the invite group from the settings, which every
// invited user joins anyway. Admins may pick any group that is not a system group.
// Other users may pick a group they belong to; a private or hidden one only if they own it.
exports.getInvitableGroups = async (uid, isAdmin) => {
  let candidates
  if (isAdmin) {
    // Not groups.getNonPrivilegeGroups: its list of names is cached, and NodeBB doesn't clear that
    // cache when a group is renamed, so the renamed group would be missing until a restart.
    const names = await db.getSortedSetRange('groups:createtime', 0, -1)
    candidates = await groups.getGroupsData(names.filter(name => !groups.isPrivilegeGroup(name)))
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

// The default invite group, the only system group the "Add invited users to group" setting may
// name. The others (administrators, Global Moderators, ...) would give every invited user their
// rights, and guests, spiders and privilege groups make no sense there (#87).
const DEFAULT_INVITE_GROUP = 'registered-users'

const isUnsafeInviteGroup = name => name !== DEFAULT_INVITE_GROUP && (
  groups.systemGroups.includes(name) || groups.ephemeralGroups.includes(name) || groups.isPrivilegeGroup(name))

// The groups the "Add invited users to group" setting may name, for the ACP.
exports.getInviteGroupChoices = async (uid) => {
  const [registered] = await groups.getGroupsFields([DEFAULT_INVITE_GROUP], ['name', 'displayName'])
  return [{ name: DEFAULT_INVITE_GROUP, displayName: (registered && registered.displayName) || DEFAULT_INVITE_GROUP }]
    .concat(await exports.getInvitableGroups(uid, true))
}

// Throws unless the setting may name this group.
exports.checkInviteGroup = async (group, uid) => {
  group = String(group || DEFAULT_INVITE_GROUP)
  if (!(await exports.getInviteGroupChoices(uid)).some(g => g.name === group)) throw new Error('[[invite:invalid-group]]')
  return group
}

// Throws unless the inviter may name this group. An empty group name means no extra group.
exports.checkGroup = async (group, uid, isAdmin) => {
  if (!group) return ''
  const allowed = await exports.getInvitableGroups(uid, isAdmin)
  if (!allowed.some(g => g.name === group)) throw new Error('[[invite:invalid-group]]')
  return group
}

// Each invitation can name its own group, so the hash is keyed like the tokens: "<uid>:<email>".
const groupField = (email, uid) => `${parseInt(uid, 10) || 0}:${normalize(email)}`

// The extra group uid's invitation to email names (uid 0 for the admin page), or null.
exports.getInviteGroup = (email, uid) => hash.getField(GROUPS, groupField(email, uid))

exports.forgetGroups = async (emails, uid) => {
  if (emails.length) await hash.deleteFields(GROUPS, emails.map(email => groupField(email, uid)))
}

// uid's pending invitations (uid 0 for the admin page) as { email, group, groupName }.
exports.describe = async (emails, uid) => {
  const fields = emails.map(email => groupField(email, uid))
  const stored = fields.length ? await hash.getFields(GROUPS, fields) : {}
  const names = emails.map((email, i) => stored[fields[i]] || '')
  const groupNames = [...new Set(names.filter(Boolean))]
  const data = await groups.getGroupsFields(groupNames, ['displayName'])
  const display = Object.fromEntries(groupNames.map((name, i) => [name, (data[i] && data[i].displayName) || name]))

  return emails.map((email, i) => ({ email, group: names[i], groupName: names[i] ? display[names[i]] : '' }))
}

exports.getPending = uid => db.getSortedSetRange(sentKey(uid), 0, -1)
exports.getAcceptedUids = uid => db.getSortedSetRangeByScore(ACCEPTED, 0, -1, uid, uid)

exports.getMax = async (uid) => {
  const max = parseInt(await db.getObjectField(`user:${uid}`, 'invitesmax'), 10)
  // Version 0.6.0 could store a limit below zero: that member has no invitations left.
  return Number.isNaN(max) ? settings.getDefaultInvitations() : Math.max(0, max)
}

// A number of invitations typed by an administrator, or NaN. The most is far below where the
// databases stop counting exactly. Number() reads "1e2", which a number field accepts, as 100.
const MAX_AMOUNT = 1e9
exports.parseAmount = (value) => {
  const amount = String(value ?? '').trim() === '' ? NaN : Number(value)
  return Number.isInteger(amount) && amount >= 0 && amount <= MAX_AMOUNT ? amount : NaN
}

exports.setMax = async (uid, amount) => {
  amount = exports.parseAmount(amount)
  if (Number.isNaN(amount)) throw new Error('[[error:invalid-data]]')
  // Don't make a user:<uid> object for an account that was deleted while its page was open.
  if (!await db.isSortedSetMember('users:joindate', uid)) throw new Error('[[error:no-user]]')
  await db.setObjectField(`user:${uid}`, 'invitesmax', amount)
}

// Changes the limit in one database step, so changes at the same moment (two referrals, or a
// referral and a deleted account) all count. A member who still has the default limit gets it
// stored with it: by one change only, or a second one would undo the first.
exports.incMax = async (uid, amount) => {
  amount = parseInt(amount, 10)
  uid = parseInt(uid, 10)
  if (!amount || !(uid > 0)) return
  // Don't make a user:<uid> object for an account that no longer exists.
  if (!await db.isSortedSetMember('users:joindate', uid)) return

  const key = `user:${uid}`
  const stored = await db.getObjectField(key, 'invitesmax')
  // Version 0.6.0 stored it as text, which MongoDB can't add to.
  const isText = typeof stored === 'string' && nconf.get('database') === 'mongo'
  if (stored === null || stored === undefined) {
    if (await reserve('max', uid)) amount += settings.getDefaultInvitations()
  } else if (isText || !/^\d+$/.test(String(stored))) {
    // Version 0.6.0 stored whatever was typed, also nothing at all, which no database can add to.
    await db.setObjectField(key, 'invitesmax', await exports.getMax(uid))
  }
  const max = parseInt(await db.incrObjectFieldBy(key, 'invitesmax', amount), 10)
  if (max < 0) await db.setObjectField(key, 'invitesmax', 0)
}

exports.getUserInvitations = async (uid) => {
  const [pending, acceptedUids, max] = await Promise.all([
    exports.getPending(uid),
    exports.getAcceptedUids(uid),
    exports.getMax(uid)
  ])
  const accepted = (await user.getUsersFields(acceptedUids, ['uid', 'username', 'userslug', 'picture']))
    .filter(userData => userData && userData.uid)

  return {
    pending,
    accepted,
    max,
    available: Math.max(0, max - pending.length - acceptedUids.length)
  }
}

// Accepted invitations, newest account first, for the admin page: { users, count }. Only the
// accounts from start to stop are loaded (#90).
exports.getAllAccepted = async (start = 0, stop = -1) => {
  const [uids, count] = await Promise.all([
    // users:joindate orders them by account age; ACCEPTED's scores (the inviters) are ignored.
    db.getSortedSetRevIntersect({ sets: ['users:joindate', ACCEPTED], weights: [1, 0], start, stop }),
    db.sortedSetCard(ACCEPTED)
  ])
  if (!uids.length) return { users: [], count }

  const scores = await db.sortedSetScores(ACCEPTED, uids)
  const inviterUids = [...new Set(scores.map(score => parseInt(score, 10)).filter(Boolean))]
  const fields = ['uid', 'username', 'userslug', 'picture', 'joindate']

  const [users, inviters, referred] = await Promise.all([
    user.getUsersFields(uids, fields),
    user.getUsersFields(inviterUids, ['uid', 'username', 'userslug']),
    db.isSetMembers(REFERRED, uids)
  ])
  const invitersByUid = new Map(inviters.filter(inviter => inviter && inviter.uid).map(inviter => [parseInt(inviter.uid, 10), inviter]))

  return {
    count,
    users: uids
      .map((uid, i) => {
        const userData = users[i]
        if (!userData || !userData.uid) return null
        const inviterUid = parseInt(scores[i], 10)
        return {
          ...userData,
          invitedByAdmin: !inviterUid,
          inviter: invitersByUid.get(inviterUid) || null,
          referral: referred[i]
        }
      })
      .filter(Boolean)
  }
}

// Sorted set: uid of every user who has sent an invitation -> time of their first one. Lets the
// statistics find the senders without scanning the database for their keys (#90).
const SENDERS = 'invitation:senders'
const SENDERS_READY = 'invitation:senders:ready'

// Fill SENDERS from the invitations sent before it existed. Runs once.
exports.indexSenders = async () => {
  if (await db.get(SENDERS_READY)) return
  const uids = (await db.scan({ match: sentKey('*') }))
    .map(key => parseInt(key.slice(sentKey('').length), 10))
    .filter(uid => uid > 0)
  const known = uids.length ? await db.isSortedSetMembers(SENDERS, uids) : []
  const now = Date.now()
  await Promise.all(uids.filter((uid, i) => !known[i]).map(uid => db.sortedSetAdd(SENDERS, now, uid)))
  await db.set(SENDERS_READY, 1)
}

// An older version ran and may have added invitations and claims, also after a first upgrade:
// have indexSenders and indexClaims look for them.
exports.indexAgain = () => db.deleteAll([SENDERS_READY, CLAIMS_READY])

// Invitation and referral counts for every user who has invited someone, for the admin page:
// { inviters, totals, count }. Accepted counts include users who joined through the inviter's
// referral link or a referral code. Only the rows from start to stop get their user data (#90).
exports.getReferralStats = async (start = 0, stop = -1) => {
  const [senders, accepted] = await Promise.all([
    db.getSortedSetRange(SENDERS, 0, -1),
    db.getSortedSetRangeWithScores(ACCEPTED, 0, -1)
  ])
  const senderUids = senders.map(uid => parseInt(uid, 10)).filter(uid => uid > 0)
  const [pendingCounts, referred] = await Promise.all([
    senderUids.length ? db.sortedSetsCard(senderUids.map(sentKey)) : [],
    db.isSetMembers(REFERRED, accepted.map(entry => entry.value))
  ])

  const counts = new Map()
  const row = (uid) => {
    if (!counts.has(uid)) counts.set(uid, { uid, pending: 0, accepted: 0, referrals: 0 })
    return counts.get(uid)
  }
  senderUids.forEach((uid, i) => {
    if (pendingCounts[i] > 0) row(uid).pending += parseInt(pendingCounts[i], 10)
  })
  accepted.forEach((entry, i) => {
    const uid = parseInt(entry.score, 10)
    if (!uid) return
    row(uid).accepted += 1
    if (referred[i]) row(uid).referrals += 1
  })

  // Inviters whose account was deleted before static:user.delete cleaned up after them are left out.
  const candidates = [...counts.values()]
  const exists = candidates.length ? await db.isSortedSetMembers('users:joindate', candidates.map(item => item.uid)) : []
  const rows = candidates
    .filter((item, i) => exists[i])
    .map(item => ({ ...item, invitations: item.accepted - item.referrals }))
    .sort((a, b) => b.accepted - a.accepted || b.pending - a.pending || a.uid - b.uid)

  const totals = { inviters: rows.length, pending: 0, accepted: 0, invitations: 0, referrals: 0 }
  for (const item of rows) {
    for (const key of ['pending', 'accepted', 'invitations', 'referrals']) totals[key] += item[key]
  }

  const page = rows.slice(start, stop < 0 ? undefined : stop + 1)
  const [users, maxes] = await Promise.all([
    user.getUsersFields(page.map(item => item.uid), ['uid', 'username', 'userslug', 'picture']),
    Promise.all(page.map(item => exports.getMax(item.uid)))
  ])

  const inviters = page
    .map((item, i) => {
      const userData = users[i]
      if (!userData || !userData.uid) return null
      return {
        ...userData,
        pending: item.pending,
        accepted: item.accepted,
        referrals: item.referrals,
        invitations: item.invitations,
        max: maxes[i],
        available: Math.max(0, maxes[i] - item.pending - item.accepted)
      }
    })
    .filter(Boolean)

  return { inviters, totals, count: rows.length }
}

// The uids of the users who invited an email, earliest first.
exports.getInviters = async (email) => {
  email = normalize(email)
  if (!email) return []
  return (await db.getSortedSetRange(invitersKey(email), 0, -1)).map(uid => parseInt(uid, 10)).filter(Boolean)
}

// The user who invited an email first, or 0.
exports.getInviter = async email => (await exports.getInviters(email))[0] || 0

exports.hasInvited = async (uid, email) => {
  email = normalize(email)
  uid = parseInt(uid, 10) || 0
  return !!(uid && email) && await db.isSortedSetMember(invitersKey(email), uid)
}

exports.isInvitedByAdmin = email => settings.isAdminInvite(normalize(email))

exports.isInvitedByUser = async email => (await exports.getInviters(email)).length > 0

exports.isInvited = async (email) => {
  email = normalize(email)
  if (!email) return false
  return await exports.isInvitedByAdmin(email) || await exports.isInvitedByUser(email)
}

// Whether an invited email may register with restricted registration: invited from the admin
// page, or by a member who is not banned (#117).
exports.admitsEmail = async (email) => {
  email = normalize(email)
  if (!email) return false
  return await exports.isInvitedByAdmin(email) || (await members.notBanned(await exports.getInviters(email))).length > 0
}

// A plain address: NodeBB's own check (utils.isEmailValid) only asks for an "@", but mail software
// reads quotes, angle brackets, parentheses, spaces and commas as a display name, a comment or a
// list, so "Name <member@example.com>" would be mailed to member@example.com without counting as
// that email: it would get past the checks for registered and already invited emails.
exports.isPlainEmail = email => typeof email === 'string' && email.length <= 254 &&
  /^[^@]+@[^@.]+(\.[^@.]+)+$/.test(email) &&
  !/[\s\p{Cc}"(),:;<>[\]\\]/u.test(email)

// Sort a list of emails into those that uid (0 for the admin page) can invite and those it can't:
// unavailable emails were already invited by uid, registered ones already belong to an account.
// An email someone else invited can still be invited: whoever's invitation is used gets the credit.
exports.filterEmails = async (emails, uid) => {
  const result = { available: [], unavailable: [], registered: [], error: [], failed: [] }
  uid = parseInt(uid, 10) || 0

  emails = [...new Set((Array.isArray(emails) ? emails : []).map(normalize).filter(Boolean))]

  for (const email of emails) {
    if (!utils.isEmailValid(email) || !exports.isPlainEmail(email)) {
      result.error.push(email)
    } else if (!await user.email.available(email)) {
      result.registered.push(email)
    } else if (uid ? await exports.hasInvited(uid, email) : await exports.isInvitedByAdmin(email)) {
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
// ownerUid is the uid the plugin keeps the invitation under (0 for the admin page).
const mirrorKey = (uid, email) => `invitation:uid:${uid}:invited:${email}`
const mirrorField = (email, ownerUid) => `${parseInt(ownerUid, 10) || 0}:${email}`

// MIRRORS is written last: if NodeBB is stopped halfway, a mirror recorded there but missing from
// core's list would look like one core deleted. If the same member also invited the email with
// core's own button, the reference key holds the token of that invitation. It has to stay, or
// deleting the invitation in core's list would leave its link working.
async function mirrorAdd (uid, email, ownerUid = uid) {
  if (!uid) return
  await Promise.all([
    db.setAdd(`invitation:uid:${uid}`, email),
    db.setAdd('invitation:uids', uid)
  ])
  if (!await db.get(mirrorKey(uid, email))) await db.set(mirrorKey(uid, email), MIRROR)
  await hash.setField(MIRRORS, mirrorField(email, ownerUid), uid)
}

const forgetMirrors = async (email, ownerUids) => {
  if (ownerUids.length) await hash.deleteFields(MIRRORS, ownerUids.map(uid => mirrorField(email, uid)))
}

// The uids an email is mirrored under. Invitations sent with core itself are left alone.
async function getMirrorUids (email) {
  const uids = await db.getSetMembers('invitation:uids')
  const values = await Promise.all(uids.map(uid => db.get(`invitation:uid:${uid}:invited:${email}`)))
  return uids.filter((uid, i) => values[i] === MIRROR).map(uid => parseInt(uid, 10))
}

// Remove an email's mirrored invitations, or only those under the uids keep() accepts.
async function mirrorRemove (email, keep = () => true) {
  for (const uid of (await getMirrorUids(email)).filter(keep)) {
    await Promise.all([
      db.setRemove(`invitation:uid:${uid}`, email),
      db.delete(mirrorKey(uid, email))
    ])
    if (!await db.setCount(`invitation:uid:${uid}`)) await db.setRemove('invitation:uids', uid)
  }
}

// Move the invitations pending before #44 to the keys that allow several inviters per email,
// mirroring those that were pending before this plugin mirrored them.
exports.syncCoreList = async () => {
  const pending = await db.getSortedSetRangeWithScores(LEGACY_PENDING, 0, -1)
  if (!pending.length) return

  await exports.indexAgain()
  const now = Date.now()
  await inBatches(pending, async ({ value, score }) => {
    const email = normalize(value)
    const uid = parseInt(score, 10)
    if (!email || !uid) return
    await Promise.all([
      db.sortedSetAdd(sentKey(uid), now, email),
      db.sortedSetAdd(invitersKey(email), now, uid)
    ])
    if (!await db.exists(mirrorKey(uid, email))) await mirrorAdd(uid, email)
  })
  await db.delete(LEGACY_PENDING)
  winston.info(`[user-invitations] Moved ${pending.length} pending invitations to the new format.`)
}

// Version 0.7.0 only kept the claim on the account itself. Record those claims in CLAIMS, so that
// an invited email someone already registered with doesn't admit another account, and with
// restricted registration mark their accounts as unproven: 0.7.0 let them in by the email alone.
// Accounts holding a claim have no confirmed email, so only those are read. Runs once
// after each upgrade from such a version.
exports.indexClaims = async () => {
  if (await db.get(CLAIMS_READY)) return
  // Oldest account first: that one holds the claim if several registered with the same email.
  const uids = await db.getSortedSetRange('group:unverified-users:members', 0, -1)
  for (let i = 0; i < uids.length; i += 500) {
    const chunk = uids.slice(i, i + 500)
    const accounts = await db.getObjectsFields(chunk.map(uid => `user:${uid}`), [CLAIM_FIELD])
    for (const [j, account] of accounts.entries()) {
      const email = normalize(account && account[CLAIM_FIELD])
      if (!email) continue
      // Recorded by this version, which also knows whether the account proved the email is its own.
      if (parseInt(await hash.getField(CLAIMS, email), 10) === parseInt(chunk[j], 10)) continue
      if (settings.isRestricted()) await members.setUnproven(chunk[j], email)
      if (await exports.isInvited(email) && !await exports.isClaimed(email)) {
        await hash.setField(CLAIMS, email, chunk[j])
      }
    }
  }
  await db.set(CLAIMS_READY, 1)
}

// Run fn on every item, some at a time, and return the results.
async function inBatches (items, fn, size = 50) {
  const results = []
  for (let i = 0; i < items.length; i += size) results.push(...await Promise.all(items.slice(i, i + size).map(fn)))
  return results
}

// Whether the plugin still has uid's invitation to email (uid 0 for the admin page).
const isPending = (email, uid) => (uid ? exports.hasInvited(uid, email) : exports.isInvitedByAdmin(email))

// Record the mirrors of the invitations that were pending before MIRRORS existed. One that core
// no longer lists is mirrored again: there is no telling whether core deleted it. An admin-page
// invitation that was never mirrored (sent before #62) can't be, as its sender is not known.
async function recordMirrors () {
  if (await db.get(MIRRORS_READY)) return
  const owners = (await db.scan({ match: sentKey('*') }))
    .map(key => parseInt(key.slice(sentKey('').length), 10))
    .filter(uid => uid > 0)
  const exists = owners.length ? await db.isSortedSetMembers('users:joindate', owners) : []
  for (const [i, uid] of owners.entries()) {
    const emails = await exports.getPending(uid)
    // Version 0.6.0 kept the invitations of deleted accounts. Nobody could take those back.
    if (!exists[i]) {
      for (const email of emails) await exports.uninvite(email, uid)
      winston.info(`[user-invitations] Removed ${emails.length} pending invitations from the deleted account ${uid}.`)
      continue
    }
    const recorded = await hash.getFields(MIRRORS, emails.map(email => mirrorField(email, uid)))
    await inBatches(emails.filter(email => !recorded[mirrorField(email, uid)]), email => mirrorAdd(uid, email))
  }
  for (const email of await settings.getAdminInvites()) {
    const inviters = await exports.getInviters(email)
    if (await hash.getField(MIRRORS, mirrorField(email, 0))) continue
    const mirrorUid = (await getMirrorUids(email)).find(mirrorUid => !inviters.includes(mirrorUid))
    if (mirrorUid) await hash.setField(MIRRORS, mirrorField(email, 0), mirrorUid)
  }
  await db.set(MIRRORS_READY, 1)
}

// Core's Invitations table can delete an invitation without firing a hook. When we find a
// pending invitation whose mirror was deleted there, revoke it so it doesn't quietly stay usable (#84).
// With ownerUid, only that user's invitations are checked.
exports.reconcile = async (ownerUid) => {
  try {
    await recordMirrors()

    let mirrors
    if (ownerUid === undefined) {
      mirrors = await hash.getAll(MIRRORS)
    } else {
      ownerUid = parseInt(ownerUid, 10) || 0
      const emails = ownerUid ? await exports.getPending(ownerUid) : await settings.getAdminInvites()
      if (!emails.length) return
      const fields = emails.map(email => mirrorField(email, ownerUid))
      mirrors = await hash.getFields(MIRRORS, fields)
    }

    const checked = await inBatches(Object.entries(mirrors).filter(([, mirrorUid]) => mirrorUid), async ([field, mirrorUid]) => {
      const [, uid, email] = /^(\d+):(.+)$/.exec(field) || []
      if (!email) return null
      const [pending, mirror] = await Promise.all([isPending(email, parseInt(uid, 10)), db.get(mirrorKey(mirrorUid, email))])
      return pending && mirror ? null : { uid, email, pending }
    })
    for (const { uid, email, pending } of checked.filter(Boolean)) {
      if (!pending) {
        await forgetMirrors(email, [uid])
      } else if (!await hash.getField(CLAIMS, email)) {
        await exports.uninvite(email, parseInt(uid, 10))
        winston.info(`[user-invitations] The invitation to ${email}${parseInt(uid, 10) ? ` from uid ${uid}` : ' from the admin page'} was deleted in NodeBB's invitation list, so it is revoked.`)
      }
    }
  } catch (err) {
    winston.error(`[user-invitations] Could not check the invitations against NodeBB's list: ${err.stack}`)
  }
}

// Mirror an email's pending invitations again, after an account that claimed it gave it up
// without being accepted. Core removed the mirrors when that account registered.
async function restoreMirrors (email) {
  const owners = (await exports.getInviters(email)).concat(await exports.isInvitedByAdmin(email) ? [0] : [])
  if (!owners.length) return
  const stored = await hash.getFields(MIRRORS, owners.map(uid => mirrorField(email, uid)))
  for (const uid of owners) {
    const mirrorUid = parseInt(stored[mirrorField(email, uid)], 10) || uid
    if (mirrorUid) await mirrorAdd(mirrorUid, email, uid)
  }
}

// An unconfirmed account no longer holds its claim on an invited email.
async function releaseClaim (uid, email) {
  if (parseInt(await hash.getField(CLAIMS, email), 10) !== parseInt(uid, 10)) return
  await hash.deleteFields(CLAIMS, [email])
  await release('email', hashToken(email))
  if (await exports.isInvited(email)) await restoreMirrors(email)
}

// Invite every available email in a filterEmails result. Emails the mail server
// refused move from result.available to result.failed.
exports.inviteAll = async (result, uid, adminUid, group) => {
  const sent = []
  for (const email of result.available) {
    // A long send stops when its sender is banned or their account is deleted meanwhile.
    if (uid && !await members.canInvite(uid)) break
    // Someone may have registered with it since the list was checked.
    if (!await user.email.available(email)) result.registered.push(email)
    else if (await exports.invite(email, uid, adminUid, group)) sent.push(email)
    else result.failed.push(email)
  }
  result.available = sent
  return result
}

// NodeBB takes an account out of this list before it runs userDelete. So data written for an account
// that is still in it afterwards is there for userDelete to remove.
const accountExists = uid => db.isSortedSetMember('users:joindate', uid)

// Record an invitation and email it. A uid of 0 is an invitation from the admin page, sent by
// the admin adminUid. group is an extra group to add the new user to, already checked with
// checkGroup.
exports.invite = async (email, uid, adminUid, group) => {
  email = normalize(email)
  uid = parseInt(uid, 10) || 0

  if (group) await hash.setField(GROUPS, groupField(email, uid), group)
  else await exports.forgetGroups([email], uid)

  if (uid) {
    const now = Date.now()
    await Promise.all([
      db.sortedSetAdd(sentKey(uid), now, email),
      db.sortedSetAdd(invitersKey(email), now, uid)
    ])
    if (!await db.isSortedSetMember(SENDERS, uid)) await db.sortedSetAdd(SENDERS, now, uid)
  } else {
    await settings.addAdminInvite(email)
  }
  await mirrorAdd(uid || parseInt(adminUid, 10) || 0, email, uid)

  // userDelete may have run before these were written.
  if (uid && !await accountExists(uid)) {
    await exports.uninvite(email, uid)
    await db.sortedSetRemove(SENDERS, uid)
    return false
  }

  return exports.sendEmail(email, uid)
}

const tokenField = (email, uid) => `${parseInt(uid, 10) || 0}:${email}`

// The invitation a TOKENS value names: { email, uid }, uid null for a token made before #44.
function parseTokenValue (value) {
  const match = /^(\d+):(.+)$/.exec(String(value || ''))
  return match ? { email: match[2], uid: parseInt(match[1], 10) } : { email: normalize(value), uid: null }
}

// Whether the invitation a token names is still pending.
async function isTokenValid ({ email, uid }) {
  if (!email) return false
  if (uid === null) return exports.isInvited(email)
  return uid ? exports.hasInvited(uid, email) : exports.isInvitedByAdmin(email)
}

// Like login-link tokens, invitation tokens are only stored hashed (#106). TOKENS is keyed by
// the SHA-256 of the token. The token itself is an HMAC of a random nonce (kept in TOKEN_OF)
// with the forum secret, so resends reuse the same link but a database dump on its own can't
// be turned into working links. Older tokens keep working because their hash is stored in
// TOKEN_OF under "old:<field>". The field is "<uid>:<email>", or just the email for pre-#44 invitations.
const hashToken = token => crypto.createHash('sha256').update(String(token)).digest('hex')
const deriveToken = (field, nonce) => crypto.createHmac('sha256', String(nconf.get('secret') || ''))
  .update(`invitation:${field}:${nonce}`).digest('hex')
const oldField = field => `old:${field}`
const isHash = value => /^[a-f0-9]{64}$/.test(value)

// The token for the link in uid's invitation to email (uid 0 for the admin page), made the
// first time it is needed. Two emails for it at once wait for the same token: a second one would
// overwrite the first in TOKEN_OF, and its link would not be forgotten with the invitation.
const makingTokens = new Map()
exports.getToken = (email, uid) => {
  email = normalize(email)
  const field = tokenField(email, uid)
  if (!makingTokens.has(field)) {
    makingTokens.set(field, makeToken(field).finally(() => makingTokens.delete(field)))
  }
  return makingTokens.get(field)
}

async function makeToken (field) {
  let nonce = await hash.getField(TOKEN_OF, field)
  if (!nonce) {
    nonce = crypto.randomBytes(16).toString('hex')
    await Promise.all([
      hash.setField(TOKEN_OF, field, nonce),
      db.setObjectField(TOKENS, hashToken(deriveToken(field, nonce)), field)
    ])
  }
  return deriveToken(field, nonce)
}

// The invitation a token belongs to, { email, uid }, or null if the token is unknown or its
// invitation is gone. uid is the user who sent it, 0 for the admin page, or null if not known.
exports.getTokenInvitation = async (token) => {
  if (!token || typeof token !== 'string' || token.length > 128) return null
  return getHashInvitation(hashToken(token))
}

// Like getTokenInvitation, from the hash of the token. The link of a banned member's invitation
// doesn't work while the ban lasts (#117).
async function getHashInvitation (hash) {
  if (!isHash(String(hash || ''))) return null
  const value = await db.getObjectField(TOKENS, hash)
  if (!value) return null
  const invitation = parseTokenValue(value)
  if (!await isTokenValid(invitation)) return null
  if (invitation.uid && !(await members.notBanned([invitation.uid])).length) return null
  // A link made before #44 doesn't say who sent it: it works while the email is admitted.
  if (invitation.uid === null && !await exports.admitsEmail(invitation.email)) return null
  return invitation
}

// The invited email a token belongs to, or null if the token is unknown or its invitation is gone.
exports.getTokenEmail = async (token) => {
  const invitation = await exports.getTokenInvitation(token)
  return invitation ? invitation.email : null
}

// Forget the links of the invitations with these TOKEN_OF fields.
async function forgetFields (fields) {
  if (!fields.length) return
  const stored = await hash.getFields(TOKEN_OF, fields.concat(fields.map(oldField)))
  const hashes = []
  for (const field of fields) {
    if (stored[field]) hashes.push(hashToken(deriveToken(field, stored[field])))
    if (stored[oldField(field)]) hashes.push(stored[oldField(field)])
  }
  if (hashes.length) await db.deleteObjectFields(TOKENS, hashes)
  await hash.deleteFields(TOKEN_OF, fields.concat(fields.map(oldField)))
}

// Forget the link of uid's invitation to email, or with uid undefined, every link to email:
// those of the users in inviterUids, the admin page's and one made before #44. TOKEN_OF is keyed
// by invitation, so this does not need to read every token (#90).
async function forgetToken (email, uid, inviterUids = []) {
  const fields = uid !== undefined
    ? [tokenField(email, uid)]
    : [...new Set(inviterUids.concat(0))].map(inviterUid => tokenField(email, inviterUid)).concat(email)
  await forgetFields(fields)
}

// Hash the tokens stored as they were before #106. Their links keep working.
exports.hashTokens = async () => {
  const tokens = await db.getObject(TOKENS) || {}
  const plain = Object.entries(tokens).filter(([token]) => !isHash(token))
  for (const [token, field] of plain) {
    const hashed = hashToken(token)
    await db.setObjectField(TOKENS, hashed, field)
    await db.deleteObjectField(TOKENS, token)
    await hash.setField(TOKEN_OF, oldField(field), hashed)
    // The next email for this invitation gets a new link; this one keeps working too.
    if (await hash.getField(TOKEN_OF, field) === token) await hash.deleteFields(TOKEN_OF, [field])
  }
  if (plain.length) winston.info(`[user-invitations] Stored ${plain.length} invitation link tokens as hashes.`)
}

// The request session NodeBB keeps for the hook being run, if it was started by a web request.
const callerSession = caller => (caller && caller.req && caller.req.session) || null

// An invitation link, or an invited email used without the link, is reserved for the account
// being created with it, so that registrations at the same moment can't all use it: with
// restricted registration they would all get in, and each would be credited and join the
// invitation's group. The invitation is used up once the account exists, so the reservation only
// has to cover account creation; it ends by itself after RESERVE_TTL, in case creation failed.
const RESERVE_TTL = 10 * 60 * 1000

// Reserve kind:hash. Returns false if it is already reserved.
async function reserve (kind, hash) {
  const key = `invitation:reserved:${kind}:${hash}`
  const count = parseInt(await db.incrObjectField(key, 'count'), 10)
  if (count === 1) await db.pexpireAt(key, Date.now() + RESERVE_TTL)
  return count === 1
}

const release = (kind, hash) => db.delete(`invitation:reserved:${kind}:${hash}`)

// What filterUserCreate decided about a new account, for userCreate: the invitation link reserved
// for it, the referral link whose code use was counted, and the links of an accepted queued
// registration. They are kept on the account data core passes from filter:user.create to
// action:user.create under symbols: the registration form's fields end up in the same objects, and
// a form can't set a symbol. Symbols are not saved with the account either.
const LINK = Symbol('user-invitations:link')
const REFERRAL = Symbol('user-invitations:referral')
const QUEUED = Symbol('user-invitations:queued')
// Set when restricted registration let the account in by an invited email used without the link.
const BARE = Symbol('user-invitations:bare-email')
// The visitor's session, on the registration form's data. NodeBB 4.14.0 to 4.15.1 can lose the
// request on the way from the email step to filter:user.create.
const SESSION = Symbol('user-invitations:session')

// The invited email of the invitation link opened in this session, or null.
const getSessionEmail = session => exports.getTokenEmail(session && session[exports.sessionKey])

// The usable referral code of the referral link opened in this session, or null.
async function getSessionReferral (session) {
  const value = session && session[exports.referralSessionKey]
  if (!value) return null
  const { userslug, code, uid } = referrals.parseCookie(value)
  return referrals.resolve(userslug, code, uid)
}

// The usable referral code of a request. The cookie only has the last referral link opened: after
// a link with a code, a plain one replaces it, but the code still counts.
const getReferral = async req => await referrals.fromRequest(req, exports.cookieName) ||
  getSessionReferral(req && req.session)

// Email an invitation. Returns false if the mail server refused it, for example
// because a provider such as Gmail throttled a large batch. The invitation stays
// pending either way, so it can be resent later.
exports.sendEmail = async (email, uid) => {
  const siteTitle = meta.config.title || meta.config.browserTitle || 'NodeBB'
  const username = uid
    ? await user.getUserField(uid, 'username')
    : await translator.translate('[[invite:an-admin]]', meta.config.defaultLang)

  try {
    const params = {
      // The forum's logo and address. NodeBB adds them itself from 4.16.1 on.
      ...emailer._defaultPayload,
      site_title: siteTitle,
      username,
      registerLink: `${nconf.get('url')}/invitation/${await exports.getToken(email, uid)}`,
      subject: await getSubject(siteTitle, username)
    }

    // An invitation to a group with its own template (issue #31) uses that subject and message.
    const group = await exports.getInviteGroup(email, uid)
    const template = await templates.get(group)
    if (template) {
      const groupData = (await groups.getGroupsFields([group], ['displayName']))[0]
      const values = { site: siteTitle, inviter: username, group: (groupData && groupData.displayName) || group }
      const fill = text => templates.escapeTranslation(templates.fill(text, values))
      if (template.subject) params.subject = fill(template.subject)
      if (template.message) params.groupMessage = fill(template.message)
    }

    await emailer.sendToEmail('user-invitation', email, meta.config.defaultLang, params)
    return true
  } catch (err) {
    winston.warn(`[user-invitations] Could not email the invitation to ${email}: ${err.message}`)
    return false
  }
}

// The admin can set the subject in the ACP. {site_title} and {username} are filled in.
// Without one, NodeBB's own "Invitation from %1" is used.
// NodeBB translates the subject, and a username may contain "[[...]]", so it is escaped (#89).
async function getSubject (siteTitle, username) {
  const custom = settings.getEmailSubject()
  if (!custom) return templates.titleSubject('email:invite', siteTitle, meta.config.defaultLang)
  const name = templates.escapeTranslation(username)
  return custom.replace(/\{site_title\}/g, () => templates.escapeTranslation(siteTitle)).replace(/\{username\}/g, () => name)
}

exports.uninvite = async (email, uid) => {
  email = normalize(email)
  uid = parseInt(uid, 10) || 0
  if (uid) {
    await Promise.all([
      db.sortedSetRemove(sentKey(uid), email),
      db.sortedSetRemove(invitersKey(email), uid)
    ])
    // An admin's own invitation and the admin page's can share a mirror. It stays for the other.
    const shared = parseInt(await hash.getField(MIRRORS, mirrorField(email, 0)), 10) === uid && await exports.isInvitedByAdmin(email)
    if (!shared) await mirrorRemove(email, mirrorUid => mirrorUid === uid)
  } else {
    await settings.removeAdminInvite(email)
    // The admin page's invitation is mirrored under the admin who sent it: keep the users' own.
    const inviters = await exports.getInviters(email)
    await mirrorRemove(email, mirrorUid => !inviters.includes(mirrorUid))
  }
  await exports.forgetGroups([email], uid)
  await forgetMirrors(email, [uid])
  await forgetToken(email, uid)
  if (!await exports.isInvited(email)) await forgetToken(email)
}

// Members' invitation emails are limited per 24 hours (#83). Every email sent counts, so taking an
// invitation back and sending it again does not get around the limit.
// Sorted set per user: one member per email sent, scored by the time it was sent.
const emailsKey = uid => `invitation:emails:${uid}`
const EMAIL_WINDOW = 24 * 60 * 60 * 1000

// How many more invitation emails uid may send now, or Infinity.
exports.getEmailsLeft = async (uid) => {
  const limit = settings.getEmailLimit()
  if (!limit || await user.isAdministrator(uid)) return Infinity
  const since = Date.now() - EMAIL_WINDOW
  await db.sortedSetsRemoveRangeByScore([emailsKey(uid)], '-inf', since)
  return Math.max(0, limit - await db.sortedSetCard(emailsKey(uid)))
}

// Throw if uid may not send count more emails now.
exports.checkEmails = async (uid, count) => {
  if (count > await exports.getEmailsLeft(uid)) {
    throw new Error(`[[invite:email-limit, ${settings.getEmailLimit()}]]`)
  }
}

// Reserve count emails of uid's limit, or throw if that is more than is left.
exports.useEmails = async (uid, count) => {
  await exports.checkEmails(uid, count)
  if (!settings.getEmailLimit() || await user.isAdministrator(uid)) return
  const now = Date.now()
  await Promise.all(Array.from({ length: count }, (_, i) =>
    db.sortedSetAdd(emailsKey(uid), now, `${now}:${i}:${utils.generateUUID()}`)))
}

// One send at a time per user, so two at once can't both pass the limits (#83). The administrators
// share one for the admin page's invitations, or two of them could email everyone twice. Kept in
// the database, so it holds across NodeBB processes. It is renewed during the send, and ends soon
// after a NodeBB process dies mid-send.
const sendLockKey = owner => `invitation:sending:${owner}`
const SEND_LOCK_TTL = 60 * 1000
exports.ADMIN_LOCK = 'admin'

// Up to version 0.8.0 the locks were kept with core's registration locks, without an end time.
exports.clearOldSendLocks = async () => {
  const locks = await db.getObject('locks') || {}
  const fields = Object.keys(locks).filter(field => field.startsWith('user-invitations:send:'))
  if (fields.length) await db.deleteObjectFields('locks', fields)
}

exports.withSendLock = async (owner, fn) => {
  const key = sendLockKey(owner)
  const renew = () => db.pexpireAt(key, Date.now() + SEND_LOCK_TTL)
  if (parseInt(await db.incrObjectField(key, 'count'), 10) !== 1) {
    // One without an end time was left by a process that died right after taking it. MongoDB keeps
    // one that has ended for up to a minute more. Without an end time, Redis answers -1 and the
    // other databases count from 1970.
    const left = await db.pttl(key)
    const hasEnd = left !== -1 && left > -1e11
    if (!hasEnd) await renew()
    else if (left <= 0) await db.delete(key)
    throw new Error('[[invite:send-in-progress]]')
  }
  await renew()
  const timer = setInterval(() => {
    renew().catch(err => winston.warn(`[user-invitations] Could not renew a send lock: ${err.message}`))
  }, SEND_LOCK_TTL / 3)
  try {
    return await fn()
  } finally {
    clearInterval(timer)
    await db.delete(key)
  }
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
    email: email || null
  })
}

// Rewards and the invite group are extras, so if either fails the invitation still counts.
// An error in the rewards check used to crash NodeBB on registration (#56).
async function checkRewards (inviter) {
  try {
    await rewards.checkConditionAndRewardUser({
      uid: inviter,
      condition: 'invite/accepted-invitations',
      method: async () => (await exports.getAcceptedUids(inviter)).length
    })
  } catch (err) {
    winston.error(`[user-invitations] Could not check rewards for uid ${inviter}: ${err.stack}`)
  }
}

async function joinInviteGroup (uid) {
  let group = settings.getInviteGroup()
  if (isUnsafeInviteGroup(group)) {
    winston.warn(`[user-invitations] The invite group is set to the system group "${group}". Invited users join ${DEFAULT_INVITE_GROUP} instead; pick another group in the ACP.`)
    group = DEFAULT_INVITE_GROUP
  }
  try {
    // NodeBB can rename a group without telling plugins, as 4.17.0 did with "Global Moderators", and
    // groups.join would add the member to a group that isn't there.
    if (!await groups.exists(group)) {
      winston.warn(`[user-invitations] The invite group "${group}" doesn't exist. Invited users join ${DEFAULT_INVITE_GROUP} instead; pick another group in the ACP.`)
      group = DEFAULT_INVITE_GROUP
    }
    await groups.join(group, uid)
  } catch (err) {
    winston.error(`[user-invitations] Could not add uid ${uid} to the group ${group}: ${err.stack}`)
  }
}

// The groups an invitation named. One may have been deleted or renamed since it was sent.
// Each is { group, inviter } (inviter 0 for the admin page). The inviter must still be allowed to
// name the group, and it must not be a system or privilege group (#106).
async function joinExtraGroups (uid, entries) {
  const seen = new Set()
  for (const { group, inviter } of entries) {
    if (seen.has(group)) continue
    try {
      if (!await groups.exists(group)) continue
      if (groups.systemGroups.includes(group) || groups.ephemeralGroups.includes(group) || groups.isPrivilegeGroup(group)) {
        winston.warn(`[user-invitations] Not adding uid ${uid} to the group ${group}: system and privilege groups can't be named by an invitation.`)
        continue
      }
      // Before NodeBB 4.17 a banned member stays in their groups, and still owns them.
      if (inviter && !(await members.notBanned([inviter])).length) {
        winston.warn(`[user-invitations] Not adding uid ${uid} to the group ${group}: uid ${inviter} is banned.`)
        continue
      }
      try {
        await exports.checkGroup(group, inviter, !inviter)
      } catch (err) {
        winston.warn(`[user-invitations] Not adding uid ${uid} to the group ${group}: uid ${inviter} may no longer invite to it.`)
        continue
      }
      seen.add(group)
      await groups.join(group, uid)
    } catch (err) {
      winston.error(`[user-invitations] Could not add uid ${uid} to the group ${group}: ${err.stack}`)
    }
  }
}

async function setInvitedBy (uid, inviter) {
  if (await user.getUserField(uid, 'invitedBy')) return
  await user.setUserField(uid, 'invitedBy', inviter)
}

// The user credited with an invitation to email: preferredUid if they invited it (the inviter
// whose link was used), otherwise the first inviter who is not banned (#117), otherwise the user
// who invited it first. 0 if no user invited it.
async function getCreditedInviter (email, preferredUid) {
  const inviters = await exports.getInviters(email)
  preferredUid = parseInt(preferredUid, 10) || 0
  if (inviters.includes(preferredUid)) return preferredUid
  return (await members.notBanned(inviters))[0] || inviters[0] || 0
}

// Record that uid was invited by inviter (0 for the admin page). Returns false if the account was
// deleted meanwhile.
async function recordAccepted (uid, inviter) {
  await db.sortedSetAdd(ACCEPTED, inviter, uid)
  const exists = await accountExists(uid)
  // Deleting a member removes who they invited, so that is not recorded after it either.
  if (!exists || (inviter && !await accountExists(inviter))) await db.sortedSetRemove(ACCEPTED, uid)
  return exists
}

// A new user took up an invitation sent to their email. preferredUid is the inviter whose
// link was used, if any.
async function accept (uid, email, preferredUid) {
  email = normalize(email)

  const inviters = await exports.getInviters(email)
  const inviter = await getCreditedInviter(email, preferredUid)
  const byAdmin = await exports.isInvitedByAdmin(email)
  if (!inviter && !byAdmin) return

  // The new user joins the groups named by the credited invitation and by the admin page's.
  const [inviterGroup, adminGroup] = await Promise.all([
    inviter && exports.getInviteGroup(email, inviter),
    byAdmin && exports.getInviteGroup(email, 0)
  ])
  const extraGroups = [
    inviterGroup && { group: inviterGroup, inviter },
    adminGroup && { group: adminGroup, inviter: 0 }
  ].filter(Boolean)

  // An invitation from the admin page is recorded under uid 0.
  if (!await recordAccepted(uid, inviter)) return
  if (byAdmin) await exports.uninvite(email, 0)

  if (inviter) {
    // The email is taken now, so every other invitation to it is withdrawn and its sender
    // gets the invitation back.
    for (const invitedBy of inviters) await db.sortedSetRemove(sentKey(invitedBy), email)
    await db.delete(invitersKey(email))
  }
  await mirrorRemove(email)
  await forgetMirrors(email, inviters.concat(0))
  await hash.deleteFields(CLAIMS, [email])
  await members.clearUnproven(uid)

  // A banned member stays out of the groups the ban took them out of.
  if ((await members.notBanned([uid])).length) {
    await joinInviteGroup(uid)
    await joinExtraGroups(uid, extraGroups)
  }
  for (const invitedBy of inviters) await exports.forgetGroups([email], invitedBy)
  if (inviter) await checkRewards(inviter)

  fireReferred(uid, inviter, 'invitation', email)

  await forgetToken(email, undefined, inviters)

  winston.verbose(`[user-invitations] uid ${uid} accepted the invitation${inviter ? ` from uid ${inviter}` : ''} sent to ${email}`)
}

// Whether an unconfirmed account already registered with this invited email and holds its claim.
// Core only checks new emails against confirmed ones, so without this one invited email would
// let any number of accounts register until one confirms it (#82).
exports.isClaimed = async (email) => {
  email = normalize(email)
  const uid = email && await hash.getField(CLAIMS, email)
  if (!uid) return false
  return normalize(await db.getObjectField(`user:${uid}`, CLAIM_FIELD)) === email
}

// Why an email may not be used to register, or null if it may.
// A usable referral code, or an invitation link opened in the same session, lets anyone
// register, whatever their email.
async function getRestriction (email, referral, session) {
  if (!settings.isRestricted()) return null
  if (referral) return null
  if (await getSessionEmail(session)) return null

  email = normalize(email)
  if (!email) return '[[invite:email-required]]'
  if (!await exports.admitsEmail(email)) return '[[invite:email-not-invited]]'
  if (await exports.isClaimed(email)) return '[[invite:already-claimed]]'

  return null
}

// Hook: filter:register.check
// NodeBB asks for the email on the step after the registration form, where saveEmail below
// checks it. A request that already carries an email skips that step, so it is checked here.
exports.registerCheck = async (data) => {
  const { userData } = data

  if (userData && Object.prototype.hasOwnProperty.call(userData, 'email')) {
    const error = await getRestriction(
      userData.email,
      await getReferral(data.req),
      data.req && data.req.session
    )
    if (error) throw new Error(error)
  }

  return data
}

// NodeBB 4.14 shows the errors of the email step without translating them.
const showsRawErrors = () => /^4\.14\./.test(String(nconf.get('version') || ''))

// Hook: filter:user.saveEmail
exports.saveEmail = async (data) => {
  if (!data.registration) return data

  // NodeBB does not pass the request to this hook. registerInterstitial below provides it.
  const { referral, session } = referrals.context.getStore() || {}
  const error = await getRestriction(data.email, referral, session || callerSession(data.caller))
  if (error) {
    data.allowed = false
    data.error = showsRawErrors() ? await translator.translate(error, meta.config.defaultLang) : error
  }

  return data
}

// Hook: filter:register.interstitial (runs after NodeBB's own interstitials)
// Runs each interstitial's callback with the registration's session and referral code in reach, so
// that saveEmail can let an invitation link or a usable code through. The code is checked again when the form is sent.
exports.registerInterstitial = async (data) => {
  if (!settings.isRestricted() || !data.req || data.req.uid > 0 || !Array.isArray(data.interstitials)) return data

  data.interstitials.forEach((interstitial) => {
    const { callback } = interstitial
    if (typeof callback !== 'function' || callback.length > 2) return

    interstitial.callback = async (userData, formData) => {
      const referral = await getReferral(data.req)
      return referrals.context.run({ referral, session: data.req.session }, () => callback(userData, formData))
    }
  })

  return data
}

// Emails of accounts being created. An SSO plugin can have the email confirmed before
// action:user.create, where the invitation is accepted with the link the visitor opened.
const creating = new Set()
function noteCreation (email) {
  if (!email) return
  creating.add(email)
  setTimeout(() => creating.delete(email), REFERRAL_WINDOW).unref()
}

// Whether an administrator or a global moderator makes the account.
async function isStaff (caller) {
  if (!caller) return false
  if (caller.uid > 0) return await privileges.admin.can('admin:users', caller.uid) || user.isAdminOrGlobalMod(caller.uid)
  // The caller of an API request with a token has no uid: NodeBB notes it before it reads the
  // token. Only accounts with the admin:users privilege get as far as creating one with this route.
  const { method, originalUrl } = caller.req || {}
  const path = String(originalUrl || '').split('?')[0].replace(/\/$/, '')
  return method === 'POST' && path === `${nconf.get('relative_path') || ''}/api/v3/users`
}

// Hook: filter:user.create
// Every new account passes here, including those an SSO plugin creates without going through
// the registration form and its checks above. Accounts made by an administrator (ACP, accepting
// or a global moderator accepting the registration queue, the API) or outside a web request (CLI,
// setup, the queue's automatic approval) are not restricted.
// A referral code's use is counted here, as the account is created, not at its first login: that
// login may not carry the referral cookie, and registrations at the same moment could all pass a
// check made before any use was counted (#104). action:user.create then credits the referral.
// An invitation link, or an invited email used without it, is reserved here for the same reason.
exports.filterUserCreate = async (payload) => {
  const { caller } = payload
  const account = payload.user || {}
  const data = payload.data || {}
  noteCreation(normalize(data.email))

  const session = data[SESSION] || callerSession(caller)
  if (!session || (!data[SESSION] && await isStaff(caller))) {
    // Only accepting a queued registration, by staff or automatically, brings the links kept with
    // it (#85). registerShouldQueue removes the field from what a visitor sends.
    if (data[QUEUE_FIELD]) account[QUEUED] = getQueued(data)
    return payload
  }

  const restricted = settings.isRestricted()
  const token = session[exports.sessionKey]
  if (await exports.getTokenInvitation(token)) {
    if (await reserve('link', hashToken(token))) {
      account[LINK] = String(token)
      return payload
    }
    // Another account is being created with this link right now. Without the restriction this
    // one is still created, without the invitation.
    if (restricted) throw new Error('[[invite:invitation-in-use]]')
  }

  const email = normalize(data.email)
  const referral = await getSessionReferral(session)
  if (restricted && email && await exports.admitsEmail(email)) {
    // The claim is only recorded once the account exists (userCreate).
    if (!await exports.isClaimed(email) && await reserve('email', hashToken(email))) {
      account[BARE] = true
      return payload
    }
    // A referral code still lets the account in, without the invitation.
    if (!referral) throw new Error('[[invite:already-claimed]]')
  }

  if (referral) {
    if (await referrals.useCode(referral.code)) {
      account[REFERRAL] = session[exports.referralSessionKey]
      return payload
    }
    if (restricted) throw new Error('[[invite:invalid-code]]')
  }
  if (!restricted) return payload

  throw new Error('[[invite:invite-required]]')
}

// With the admin approval queue, the account is created when an administrator accepts the
// registration, in the admin's request, and the new member logs in later. So the visitor's
// invitation link and referral cookie are kept with the queued registration (#85).
// Field of the userData passed to createOrQueue, and of the queue entry, holding them as JSON.
const QUEUE_FIELD = 'userInvitations'
const QUEUE_TEMP = '_userInvitations'

// Hook: filter:register.shouldQueue
// The only registration hook that runs with the request whether or not the account is queued.
exports.registerShouldQueue = async (data) => {
  const { req, userData } = data
  if (!req || !userData || typeof userData !== 'object') return data

  // userData holds the registration form's fields: only this hook may set these.
  delete userData[QUEUE_TEMP]
  delete userData[QUEUE_FIELD]
  if (req.session) userData[SESSION] = req.session

  // The cookie outlasts the session, which NodeBB ends when a registration is cancelled. The email
  // step accepts a code from either, but filterUserCreate only gets the session.
  if (req.session && !await getSessionReferral(req.session) && await referrals.fromRequest(req, exports.cookieName)) {
    req.session[exports.referralSessionKey] = req.cookies[exports.cookieName]
  }

  const token = req.session && req.session[exports.sessionKey]
  // A code opened before a plain link still counts, as it does without the queue.
  const ref = await getSessionReferral(req.session)
    ? req.session[exports.referralSessionKey]
    : req.cookies && req.cookies[exports.cookieName]
  const queued = {}
  // Only the hash of the link's token is kept, as in TOKENS (#106).
  if (token && await exports.getTokenEmail(token)) queued.tokenHash = hashToken(token)
  if (ref) queued.ref = String(ref)
  if (Object.keys(queued).length) userData[QUEUE_TEMP] = JSON.stringify(queued)

  return data
}

// Hook: filter:user.addToApprovalQueue
exports.addToApprovalQueue = async (payload) => {
  const value = payload && payload.userData && payload.userData[QUEUE_TEMP]
  if (value && payload.data) payload.data[QUEUE_FIELD] = value
  return payload
}

// The hash of the invitation link and the referral cookie kept with an accepted queued
// registration. Registrations queued before the hash was kept have the token itself.
function getQueued (data) {
  try {
    const { token, tokenHash, ref } = JSON.parse((data && data[QUEUE_FIELD]) || '{}')
    return {
      tokenHash: tokenHash ? String(tokenHash) : (token ? hashToken(token) : null),
      ref: ref ? String(ref) : null
    }
  } catch (err) {
    return { tokenHash: null, ref: null }
  }
}

// Hook: action:user.create
// An invitation link opened in this session is accepted at once: the link proves the email.
// Otherwise NodeBB only stores the email once it is confirmed, so the invitation is claimed here
// and accepted when the confirmation arrives.
exports.userCreate = (payload) => {
  const uid = parseInt(payload.user && payload.user.uid, 10)
  if (!uid) return
  const entry = { typed: null }
  entry.done = handleCreate(uid, payload, entry)
  recent.set(uid, entry)
  setTimeout(() => recent.delete(uid), REFERRAL_WINDOW).unref()
  return entry.done
}

// Accounts created in the last minute by this process: uid -> { done, typed }. NodeBB doesn't wait
// for action:user.create, so the first login can come before the invitation is recorded. done is
// the promise of handleCreate, typed an email others invited that isn't the invitation used.
const recent = new Map()

async function handleCreate (uid, { user: userData, data }, entry) {
  try {
    const email = normalize(data && data.email)
    // Until the invited email is confirmed, an account let in by it alone may not let anyone else
    // in (#116), even once it confirms another email.
    if (userData[BARE]) await members.setUnproven(uid, email)

    // A queued registration brings its own link and cookie; the session is the admin's then.
    // Otherwise filterUserCreate already reserved the link opened in the visitor's session.
    const queued = userData[QUEUED] || null
    let linked = null
    if (queued) {
      if (queued.tokenHash && await reserve('link', queued.tokenHash)) linked = await getHashInvitation(queued.tokenHash)
    } else if (userData[LINK]) {
      linked = await exports.getTokenInvitation(userData[LINK])
    }
    if (linked) {
      if (email !== linked.email && await exports.isInvited(email)) entry.typed = email
      const linkedBy = await getCreditedInviter(linked.email, linked.uid) || (await getMirrorUids(linked.email))[0]
      if (linkedBy) await setInvitedBy(uid, linkedBy)
      await accept(uid, linked.email, linked.uid)
      if (entry.typed && await hasConfirmed(uid, email)) {
        entry.typed = null
        await settleInvitations(uid, email)
      }
      return
    }

    const hasReferral = (queued && queued.ref) || userData[REFERRAL]
    if (!email || !await exports.isInvited(email) || (hasReferral && await exports.isClaimed(email))) {
      if (queued && queued.ref) await creditReferral(uid, queued.ref)
      else if (userData[REFERRAL]) await creditReferral(uid, userData[REFERRAL], true)
      if (email && await hasConfirmed(uid, email)) await settleInvitations(uid, email)
      return
    }

    // Core shows invitedBy on the account's info page. It is set at registration, as core does,
    // because core drops its copy of the invitation, and with it the inviting admin, right after.
    const invitedBy = await exports.getInviter(email) || (await getMirrorUids(email))[0]
    if (invitedBy) await setInvitedBy(uid, invitedBy)

    if (await hasConfirmed(uid, email)) {
      await accept(uid, email)
    } else {
      await db.setObjectField(`user:${uid}`, CLAIM_FIELD, email)
      await hash.setField(CLAIMS, email, uid)
    }
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  } finally {
    creating.delete(normalize(data && data.email))
    // The claim holds the email from here on.
    if (userData[BARE]) await release('email', hashToken(normalize(data && data.email)))
  }
}

// Hook: filter:register.complete
// Core has just removed the email the visitor typed from its own invitation list. If they came in
// with another invitation, the ones sent to that email are still pending: list them again, or
// reconcile would take them for deleted.
exports.registerComplete = async (data) => {
  try {
    const entry = recent.get(parseInt(data && data.uid, 10))
    if (entry) {
      await entry.done
      if (entry.typed) await restoreMirrors(entry.typed)
    }
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
  return data
}

// Whether uid joined after an invitation to email was sent, and wasn't credited to anyone yet.
async function joinedAfterInvite (uid, email) {
  if (await db.isSortedSetMember(ACCEPTED, uid)) return false
  const times = (await db.getSortedSetRangeWithScores(invitersKey(email), 0, 0)).map(({ score }) => score)
    .concat(await settings.getAdminInviteTime(email) || [])
  return times.length > 0 && parseInt(await user.getUserField(uid, 'joindate'), 10) >= Math.min(...times)
}

// The account uid has confirmed this email. If it joined after an invitation to the email and wasn't
// credited to anyone yet, it accepts that. Otherwise nobody can accept the invitations to the email
// any more, so their senders get them back.
async function settleInvitations (uid, email) {
  if (await joinedAfterInvite(uid, email)) {
    const invitedBy = await exports.getInviter(email) || (await getMirrorUids(email))[0]
    if (invitedBy) await setInvitedBy(uid, invitedBy)
    await accept(uid, email)
    return
  }
  for (const inviter of await exports.getInviters(email)) await exports.uninvite(email, inviter)
  if (await exports.isInvitedByAdmin(email)) await exports.uninvite(email, 0)
  await hash.deleteFields(CLAIMS, [email])
}

// Whether the new account uid already has this email confirmed: NodeBB can do that while it
// creates the account, before action:user.create.
async function hasConfirmed (uid, email) {
  const data = await user.getUserFields(uid, ['email', 'email:confirmed'])
  return !!data['email:confirmed'] && normalize(data.email) === email
}

// Hook: action:user.email.confirmed
// Accepts the invitation to this email if the account registered with it (its claim). Without a
// claim, an account made after the invitation accepts it too: some SSO plugins add the email
// later, and a member may confirm another email first, which gives up the claim.
exports.emailConfirmed = async ({ uid, email }) => {
  email = normalize(email)
  // A confirmation link opened twice at once would otherwise accept the invitation twice.
  if (!uid || !await reserve('confirm', uid)) return
  try {
    // An SSO plugin can confirm the email while the new account's invitation is being accepted.
    const entry = recent.get(parseInt(uid, 10))
    if (entry) await entry.done

    const { [CLAIM_FIELD]: claim, [members.UNPROVEN_FIELD]: unproven } = await db.getObjectFields(`user:${uid}`, [CLAIM_FIELD, members.UNPROVEN_FIELD])
    if (claim) await db.deleteObjectField(`user:${uid}`, CLAIM_FIELD)
    if (claim && claim !== email) await releaseClaim(uid, claim)

    if (claim === email || unproven === email) {
      // Confirming the invited email proves it, also if the invitation was taken back meanwhile.
      await members.clearUnproven(uid)
      await accept(uid, email)
      // Without an invitation left to accept, the claim is still there.
      await releaseClaim(uid, email)
    } else if (!creating.has(email)) {
      await settleInvitations(uid, email)
    }
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  } finally {
    await release('confirm', uid)
  }
}

// Hook: action:user.loggedIn
// Credits a referral link when the account that followed it logs in for the first time.
exports.loggedIn = async ({ uid, req }) => {
  try {
    const ref = req && req.cookies && req.cookies[exports.cookieName]
    if (!ref || !uid) return
    const entry = recent.get(parseInt(uid, 10))
    if (entry) await entry.done
    // A referral code opened in this session was counted, and credited, as the account was
    // created, or couldn't be used any more. A plain link opened after it can still be credited.
    if (req.session && req.session[exports.referralSessionKey] === ref) return
    if (!(await user.getUserField(uid, 'joindate') > Date.now() - REFERRAL_WINDOW)) return

    await creditReferral(uid, ref)
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  }
}

// Credit the user a referral cookie value names with the new account uid.
// With counted, filterUserCreate already counted the code's use.
async function creditReferral (uid, ref, counted = false) {
  // Several first logins at once would otherwise each credit the referral.
  if (!await reserve('credit', uid)) return
  try {
    const { userslug, code, uid: ownerUid } = referrals.parseCookie(ref)
    const codeData = code && await referrals.get(code)
    const [inviter, alreadyReferred, alreadyInvited, claim] = await Promise.all([
      referrals.getReferrer(userslug, codeData, ownerUid),
      db.isSetMember(REFERRED, uid),
      db.isSortedSetMember(ACCEPTED, uid),
      db.getObjectField(`user:${uid}`, CLAIM_FIELD)
    ])

    if (!inviter || parseInt(inviter, 10) === parseInt(uid, 10)) return
    if (alreadyReferred || alreadyInvited) return
    // The account registered with an invited email: the invitation is credited once the email
    // is confirmed, so the referral is not credited as well (#86).
    if (claim) return

    // A code that ran out of uses gets no more credit; one that expired since registration does.
    const ownCode = codeData && codeData.uid === parseInt(inviter, 10)
    if (ownCode && !counted && !await referrals.useCode(code)) return

    if (!await recordAccepted(uid, inviter)) return
    await db.setAdd(REFERRED, uid)
    // Referral links are not limited, so the referring user gets the invitation back.
    await exports.incMax(inviter, 1)
    await setInvitedBy(uid, inviter)
    await joinInviteGroup(uid)
    await checkRewards(inviter)

    fireReferred(uid, inviter, 'link')

    winston.verbose(`[user-invitations] uid ${uid} was referred by uid ${inviter}${code ? ` with code ${code}` : ''}`)
  } catch (err) {
    winston.error(`[user-invitations] ${err.stack}`)
  } finally {
    await release('credit', uid)
  }
}

// Hook: action:group.rename
// Pending invitations and the invite group setting follow a renamed group (#87).
exports.groupRename = async (oldName, newName) => {
  if (!oldName || !newName || oldName === newName) return
  const stored = await hash.getAll(GROUPS)
  for (const [field, name] of Object.entries(stored)) {
    if (name === oldName) await hash.setField(GROUPS, field, newName)
  }
  if (settings.getInviteGroup() === oldName) await settings.setInviteGroup(newName)
}

// Hook: action:groups.destroy
// Invitations stop naming a deleted group, and the invite group setting goes back to its default.
exports.groupsDestroy = async (names) => {
  if (!names.length) return
  const stored = await hash.getAll(GROUPS)
  const fields = Object.keys(stored).filter(field => names.includes(stored[field]))
  if (fields.length) await hash.deleteFields(GROUPS, fields)
  if (names.includes(settings.getInviteGroup())) {
    winston.warn(`[user-invitations] The invite group "${settings.getInviteGroup()}" was deleted. Invited users join ${DEFAULT_INVITE_GROUP} instead.`)
    await settings.setInviteGroup(DEFAULT_INVITE_GROUP)
  }
}

// Hook: static:user.delete
exports.userDelete = async ({ uid }) => {
  // Accounts from other servers (ActivityPub) have a URL as their uid, and nothing here.
  if (!(Number(uid) > 0)) return
  const [pending, claim, referred, referrer] = await Promise.all([
    exports.getPending(uid),
    db.getObjectField(`user:${uid}`, CLAIM_FIELD),
    db.isSetMember(REFERRED, uid),
    db.sortedSetScore(ACCEPTED, uid)
  ])
  // A referral gave the referrer one more invitation. Deleting the referred account frees the
  // invitation it used as well, so that extra one is taken back (#86).
  if (referred && parseInt(referrer, 10) > 0) await exports.incMax(parseInt(referrer, 10), -1)
  await exports.forgetGroups(pending, uid)
  await Promise.all(pending.map(email => forgetMirrors(email, [uid])))
  if (claim) await releaseClaim(uid, claim)
  // Core removes its list of this member's invitations, but not the entry of each email.
  const mirrors = await Promise.all(pending.map(email => db.get(mirrorKey(uid, email))))
  await db.deleteAll(pending.filter((email, i) => mirrors[i] === MIRROR).map(email => mirrorKey(uid, email)))
  await Promise.all([
    db.sortedSetRemove(ACCEPTED, uid),
    db.setRemove(REFERRED, uid),
    db.sortedSetsRemoveRangeByScore([ACCEPTED], uid, uid),
    ...pending.map(email => db.sortedSetRemove(invitersKey(email), uid)),
    db.delete(sentKey(uid)),
    db.sortedSetRemove(SENDERS, uid),
    referrals.removeAll(uid),
    db.delete(emailsKey(uid)),
    db.delete(sendLockKey(uid))
  ])
  // Only this user's invitations lose their links, not every token checked (#90).
  for (const email of pending) {
    await forgetToken(email, uid)
    if (!await exports.isInvited(email)) await forgetToken(email)
  }
}

// Drop the tokens of invitations that no longer exist. Reads every token, so it only runs at
// startup, to clean up after older versions that left tokens behind.
exports.pruneTokens = async () => {
  const tokens = await db.getObject(TOKENS) || {}
  for (const [hash, field] of Object.entries(tokens)) {
    if (!await isTokenValid(parseTokenValue(field))) {
      await forgetFields([field])
      await db.deleteObjectField(TOKENS, hash)
    }
  }
}
