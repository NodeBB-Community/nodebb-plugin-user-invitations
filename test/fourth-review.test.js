// What the review of version 0.8.0's follow-up fixes found.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { hooks } = require('../plugin.json')
const { fakeSession, loadReady } = require('./helpers/nodebb')

const fakeRes = () => ({ cookies: [], locals: {}, cookie (name, value) { this.cookies.push(value) }, render (template, data) { this.data = data } })
const ACCEPTED = 'user:invitedby'
const FRIEND = 'friend@example.com'
const RESTRICTED = { restrictRegistration: true, inviteGroup: 'registered-users', defaultInvitations: 10 }

async function setup (restricted = false) {
  const env = await loadReady()
  if (restricted) await env.lib.settings.save(RESTRICTED)
  env.nodebb.addUser(1, { userslug: 'alice' })
  env.nodebb.addUser(2, { userslug: 'bob' })
  return env
}

const referredHooks = nodebb => nodebb.firedHooks.filter(({ hook }) => hook === 'action:user-invitations.referred')

test('links work in the middle of a registration', async () => {
  const { lib } = await setup()
  const { method } = hooks.find(({ hook }) => hook === 'filter:middleware.registrationComplete')
  const { allowed } = await lib.index[method]({ allowed: ['/register/complete', '/confirm/'] })
  for (const path of ['/ref/alice', '/ref/alice/code', '/invitation/token', '/confirm/x']) {
    assert.ok(allowed.some(start => path.startsWith(start)), path)
  }
  assert.ok(!allowed.some(start => '/register'.startsWith(start) || '/user/alice'.startsWith(start)))
})

test('a code still counts after the registration was cancelled, once', async () => {
  const { lib, nodebb } = await setup(true)
  const { code } = await lib.referrals.create(1)
  const cookies = { [lib.invites.cookieName]: lib.referrals.cookieValue('alice', code, 1) }
  const req = { cookies, session: fakeSession() }
  const userData = { username: 'new', email: 'x@example.com' }
  await lib.invites.registerShouldQueue({ req, userData })
  const { user } = await lib.invites.filterUserCreate({ user: {}, data: userData, caller: { uid: 0, req: { uid: 0, session: req.session } } })
  nodebb.addUser(20, { joindate: Date.now() })
  await lib.invites.userCreate({ user: Object.assign(user, { uid: 20 }), data: userData })
  await lib.invites.loggedIn({ uid: 20, req })
  assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 1)
  assert.equal((await lib.referrals.get(code)).uses, 1)
})

test('several first logins at once credit one referral', async () => {
  const { lib, nodebb } = await setup()
  nodebb.addUser(20, { joindate: Date.now() })
  const req = { cookies: { [lib.invites.cookieName]: lib.referrals.cookieValue('bob', undefined, 2) }, session: {} }
  await Promise.all([1, 2, 3, 4].map(() => lib.invites.loggedIn({ uid: 20, req })))
  assert.equal(await lib.invites.getMax(2), 11)
  assert.equal(referredHooks(nodebb).length, 1)
})

test('an SSO sign-up that confirms the invited email at once accepts it once', async () => {
  const { lib, nodebb } = await setup(true)
  await lib.invites.invite(FRIEND, 1)
  const data = { email: FRIEND }
  const { user } = await lib.invites.filterUserCreate({ user: {}, data, caller: { uid: 0, req: { uid: 0, session: {} } } })
  nodebb.addUser(20, { joindate: Date.now() + 1, email: FRIEND, 'email:confirmed': 1 })
  const created = lib.invites.userCreate({ user: Object.assign(user, { uid: 20 }), data })
  while (!await nodebb.db.getObjectField('user:20', lib.members.UNPROVEN_FIELD)) await null
  await Promise.all([created, lib.invites.emailConfirmed({ uid: 20, email: FRIEND })])
  assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 1)
  assert.equal(referredHooks(nodebb).length, 1)
})

test('a member confirming an email others invited gives those invitations back', async () => {
  const { lib, nodebb } = await setup()
  await lib.invites.invite(FRIEND, 2)
  await lib.invites.invite(FRIEND, 0)
  nodebb.addUser(20, { joindate: Date.now() + 1 })
  await nodebb.db.sortedSetAdd(ACCEPTED, 1, 20)
  await lib.invites.emailConfirmed({ uid: 20, email: FRIEND })
  assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 1)
  assert.equal(await lib.invites.isInvited(FRIEND), false)
  assert.equal((await lib.invites.getUserInvitations(2)).available, 10)
})

test('invitations to another email, confirmed as the account is made, are given back', async () => {
  for (const claimed of [false, true]) {
    const { lib, nodebb } = await setup()
    await lib.invites.invite(FRIEND, 2)
    await lib.invites.invite('work@example.com', 1)
    const { code } = await lib.referrals.create(1)
    let session = { [lib.invites.sessionKey]: await lib.invites.getToken('work@example.com', 1) }
    if (claimed) {
      // Someone else signed up with the email, so the referral code gets the credit.
      nodebb.addUser(19, { email: '', 'email:confirmed': 0 })
      await lib.invites.userCreate({ user: { uid: 19 }, data: { email: FRIEND } })
      session = { [lib.invites.referralSessionKey]: lib.referrals.cookieValue('alice', code, 1) }
    }
    const data = { email: FRIEND }
    const { user } = await lib.invites.filterUserCreate({ user: {}, data, caller: { uid: 0, req: { uid: 0, session } } })
    nodebb.addUser(20, { joindate: Date.now() + 1, email: FRIEND, 'email:confirmed': 1 })
    await lib.invites.emailConfirmed({ uid: 20, email: FRIEND })
    await lib.invites.userCreate({ user: Object.assign(user, { uid: 20 }), data })
    await lib.invites.registerComplete({ uid: 20 })
    assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 1)
    assert.equal(await lib.invites.isInvited(FRIEND), false)
    assert.equal(await lib.invites.isClaimed(FRIEND), false)
    assert.ok(!await nodebb.db.isSetMember('invitation:uid:2', FRIEND))
  }
})

test('an invitation is accepted if the referral no longer gives credit when the account is made', async () => {
  const { lib, nodebb } = await setup()
  await lib.invites.invite(FRIEND, 2)
  nodebb.addUser(19, { email: '', 'email:confirmed': 0 })
  await lib.invites.userCreate({ user: { uid: 19 }, data: { email: FRIEND } })
  const { code } = await lib.referrals.create(1, { maxUses: 1 })
  const req = { cookies: {}, session: { [lib.invites.referralSessionKey]: lib.referrals.cookieValue('alice', code, 1) } }
  const userData = { username: 'new', email: FRIEND }
  await lib.invites.registerShouldQueue({ req, userData })
  const { data } = await lib.invites.addToApprovalQueue({ userData, data: { username: 'new', email: FRIEND } })
  // Someone else uses the code up while the registration waits.
  assert.ok(await lib.referrals.useCode(code))
  const { user } = await lib.invites.filterUserCreate({ user: {}, data, caller: null })
  nodebb.addUser(20, { joindate: Date.now() + 1, email: FRIEND, 'email:confirmed': 1 })
  await lib.invites.userCreate({ user: Object.assign(user, { uid: 20 }), data })
  assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 2)
  assert.equal(await lib.invites.isInvited(FRIEND), false)
})

test('invitation emails have the logo on NodeBB before 4.16.1', async () => {
  const { lib, nodebb } = await setup()
  nodebb.modules['./src/emailer']._defaultPayload = { logo: { src: 'logo.png' }, site_title: 'Default' }
  await lib.invites.invite(FRIEND, 1)
  const { params } = nodebb.emails[0]
  assert.equal(params.logo.src, 'logo.png')
  assert.notEqual(params.site_title, 'Default')
})

describe('the admin page', () => {
  test('saves numbers the way the browser reads them', async () => {
    const { lib } = await setup()
    const save = async (defaultInvitations, emailLimit) => {
      await lib.settings.save({ ...RESTRICTED, defaultInvitations, emailLimit })
      return [lib.settings.getDefaultInvitations(), lib.settings.getEmailLimit()]
    }
    assert.deepEqual(await save('1e3', '1e2'), [1000, 100])
    assert.deepEqual(await save('2.5', '0'), [2, 0])
    const defaults = await save('', 'x')
    assert.deepEqual(await save('-1', ' '), defaults)
  })

  test('a huge page number asks the database for a range it can handle', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(9, { isAdmin: true })
    const { getAllAccepted } = lib.invites
    const starts = []
    lib.invites.getAllAccepted = (start, stop) => {
      starts.push(start)
      return getAllAccepted(start, stop)
    }
    await lib.controllers.renderAdmin({ uid: 9, query: { acceptedPage: '9'.repeat(23) } }, fakeRes())
    assert.ok(starts.length > 0 && starts.every(start => Number.isSafeInteger(start) && start < 1e9), String(starts))
  })
})
