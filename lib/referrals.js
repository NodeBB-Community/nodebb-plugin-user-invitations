// nodebb-plugin-user-invitations
// Referral codes: unique links such as /ref/<userslug>/<code>, each with an optional
// use limit and expiry time.

const crypto = require('crypto')
const { AsyncLocalStorage } = require('async_hooks')

const nconf = require.main.require('nconf')

const db = require.main.require('./src/database')
const user = require.main.require('./src/user')

const members = require('./members')

const codeKey = code => `invitation:code:${code}`
const userKey = uid => `uid:${uid}:invitation:codes`

// The most codes one user can have at a time.
const MAX_CODES = 50
const MAX_USES = 1000
// Expiry choices, in seconds. 0 never expires.
exports.expiryOptions = [0, 30 * 60, 60 * 60, 6 * 60 * 60, 12 * 60 * 60, 24 * 60 * 60, 7 * 24 * 60 * 60]
exports.maxUsesOptions = [0, 1, 5, 10, 25, 50, 100]

const CODE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
exports.isCodeFormat = code => CODE_PATTERN.test(String(code || ''))

// Holds the referral code of the registration being processed, for hooks that are not given the request.
exports.context = new AsyncLocalStorage()

function parse (data) {
  if (!data || !data.code) return null
  return {
    code: String(data.code),
    uid: parseInt(data.uid, 10) || 0,
    createtime: parseInt(data.createtime, 10) || 0,
    expires: parseInt(data.expires, 10) || 0,
    maxUses: parseInt(data.maxUses, 10) || 0,
    uses: parseInt(data.uses, 10) || 0
  }
}

const isExpired = data => data.expires > 0 && data.expires <= Date.now()
const isUsedUp = data => data.maxUses > 0 && data.uses >= data.maxUses
exports.isUsable = data => !!data && !isExpired(data) && !isUsedUp(data)

exports.get = async (code) => {
  if (!exports.isCodeFormat(code)) return null
  return parse(await db.getObject(codeKey(code)))
}

async function generateCode () {
  for (let i = 0; i < 5; i += 1) {
    const code = crypto.randomBytes(6).toString('base64url')
    if (!await db.exists(codeKey(code))) return code
  }
  throw new Error('[[error:invalid-data]]')
}

exports.create = async (uid, { maxUses, expires } = {}) => {
  uid = parseInt(uid, 10)
  maxUses = parseInt(maxUses, 10) || 0
  expires = parseInt(expires, 10) || 0
  if (!(uid > 0)) throw new Error('[[error:not-logged-in]]')
  if (maxUses < 0 || maxUses > MAX_USES) throw new Error('[[error:invalid-data]]')
  if (!exports.expiryOptions.includes(expires)) throw new Error('[[error:invalid-data]]')
  if (await db.sortedSetCard(userKey(uid)) >= MAX_CODES) throw new Error('[[invite:too-many-codes]]')

  const now = Date.now()
  const data = {
    code: await generateCode(),
    uid,
    createtime: now,
    expires: expires ? now + expires * 1000 : 0,
    maxUses,
    uses: 0
  }

  await db.setObject(codeKey(data.code), data)
  await db.sortedSetAdd(userKey(uid), now, data.code)
  // If the account was deleted meanwhile, removeAll may have run before the code was written.
  if (!await db.isSortedSetMember('users:joindate', uid)) {
    await exports.remove(data.code)
    throw new Error('[[error:no-user]]')
  }

  return data
}

exports.remove = async (code) => {
  const data = await exports.get(code)
  if (!data) return
  await db.delete(codeKey(data.code))
  await db.sortedSetRemove(userKey(data.uid), data.code)
}

exports.removeAll = async (uid) => {
  const codes = await db.getSortedSetRange(userKey(uid), 0, -1)
  await db.deleteAll(codes.map(codeKey).concat(userKey(uid)))
}

exports.incrementUses = code => db.incrObjectField(codeKey(code), 'uses')

// Count one use of a code, unless that would go over its use limit: then nothing is counted and
// false is returned. The count is raised first and checked after, so two registrations at the
// same moment can't both take the last use (#104).
exports.useCode = async (code) => {
  const data = await exports.get(code)
  if (!data) return false
  const uses = parseInt(await db.incrObjectField(codeKey(data.code), 'uses'), 10)
  if (data.maxUses > 0 && uses > data.maxUses) {
    await db.decrObjectField(codeKey(data.code), 'uses')
    return false
  }
  return true
}

exports.link = (userslug, code) => `${nconf.get('url')}/ref/${userslug}/${code}`

// A user's codes, newest first, ready for the account page.
exports.list = async (uid, userslug) => {
  const codes = await db.getSortedSetRevRange(userKey(uid), 0, -1)
  const data = await db.getObjects(codes.map(codeKey))

  return data.map(parse).filter(Boolean).map(item => ({
    ...item,
    link: exports.link(userslug, item.code),
    expired: isExpired(item),
    usedUp: isUsedUp(item),
    usable: exports.isUsable(item)
  }))
}

// The uid of the member with this slug, or 0.
exports.getOwner = async userslug => parseInt(await user.getUidByUserslug(String(userslug).toLowerCase()), 10) || 0

// The cookie set by a referral link: "<userslug>/<code>/<uid>", the code empty for a plain link. The
// uid of the link's owner keeps it working when they change their username. Cookies from version
// 0.8.0 and older, and of links that name nobody, only have the parts before it.
exports.cookieValue = (userslug, code, uid) => {
  if (uid) return `${userslug}/${code || ''}/${uid}`
  return code ? `${userslug}/${code}` : String(userslug)
}

exports.parseCookie = (value) => {
  const [userslug, code, uid] = String(value || '').split('/')
  return { userslug: userslug || '', code: exports.isCodeFormat(code) ? code : '', uid: parseInt(uid, 10) || 0 }
}

// The uid a referral link credits, or 0: the member it belonged to when it was opened, if that is
// known, or the one with the slug in it. If nobody has that slug, the owner of its code, whose links
// have the old slug after a change of username.
exports.getReferrer = async (userslug, codeData, uid) => {
  if (uid > 0 && await db.isSortedSetMember('users:joindate', uid)) return uid
  return await exports.getOwner(userslug) || (codeData ? codeData.uid : 0)
}

// The code if its link names its owner and it can still be used, otherwise null.
exports.resolve = async (userslug, code, uid) => {
  if (!userslug || !exports.isCodeFormat(code)) return null
  const data = await exports.get(code)
  if (!data || await exports.getReferrer(userslug, data, uid) !== data.uid) return null
  // A code made before its owner needed a confirmed email stops working until they confirm one.
  if (!exports.isUsable(data) || !await members.canInvite(data.uid)) return null
  return data
}

// The usable code carried by a request's referral cookie, or null.
exports.fromRequest = async (req, cookieName) => {
  const value = req && req.cookies && req.cookies[cookieName]
  if (!value) return null
  const { userslug, code, uid } = exports.parseCookie(value)
  return exports.resolve(userslug, code, uid)
}
