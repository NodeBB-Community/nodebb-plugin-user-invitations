// lib/members.js: a member needs a confirmed email to invite or make referral codes.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { loadReady, socket } = require('./helpers/nodebb')

function fakeRes () {
  const res = {}
  res.status = (code) => { res.statusCode = code; return res }
  res.render = (template, data) => { res.template = template; res.data = data }
  res.cookie = () => {}
  return res
}

// An account that registered with an email it has not confirmed, such as an invited email used
// without the invitation link.
const unconfirmed = { userslug: 'mallory', email: 'invited@example.com' }

describe('members without a confirmed email', () => {
  test('can\'t send or resend invitations or make referral codes', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, unconfirmed)
    await lib.invites.invite('old@example.com', 1)
    nodebb.emails.length = 0

    await assert.rejects(lib.sockets.user.send(socket(1), { emails: ['a@example.com'] }), /invite:email-not-confirmed/)
    await assert.rejects(lib.sockets.user.reinvite(socket(1), { email: 'old@example.com' }), /invite:email-not-confirmed/)
    await assert.rejects(lib.sockets.user.createCode(socket(1), {}), /invite:email-not-confirmed/)
    assert.equal(nodebb.emails.length, 0)
    assert.deepEqual(await lib.invites.getPending(1), ['old@example.com'])

    // They can still take an invitation back.
    await lib.sockets.user.uninvite(socket(1), { email: 'old@example.com' })
    assert.deepEqual(await lib.invites.getPending(1), [])
  })

  test('can once they confirm one, and administrators always can', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, unconfirmed)
    nodebb.addUser(9, { email: 'admin@example.com', isAdmin: true })

    await lib.sockets.user.send(socket(9), { emails: ['a@example.com'] })
    await lib.sockets.user.createCode(socket(9), {})

    await nodebb.db.setObjectField('user:1', 'email:confirmed', 1)
    await lib.sockets.user.send(socket(1), { emails: ['b@example.com'] })
    await lib.sockets.user.createCode(socket(1), {})
    assert.equal(nodebb.emails.length, 2)
  })

  test('their referral codes don\'t get anyone past restricted registration', async () => {
    const { lib, nodebb } = await loadReady({ settings: { restrictRegistration: 1 } })
    nodebb.addUser(1, { ...unconfirmed, 'email:confirmed': 1 })
    // A code made while confirmed (or before this check existed), then the email is no longer confirmed.
    const { code } = await lib.referrals.create(1)
    await nodebb.db.setObjectField('user:1', 'email:confirmed', 0)

    assert.equal(await lib.referrals.resolve('mallory', code), null)
    await assert.rejects(lib.invites.registerCheck({
      req: { cookies: { [lib.invites.cookieName]: `mallory/${code}` } },
      userData: { email: 'stranger@example.com' }
    }), /email-not-invited/)
    await assert.rejects(lib.invites.filterUserCreate({
      user: {},
      data: { username: 'stranger' },
      caller: { uid: 0, req: { uid: 0, session: { [lib.invites.referralSessionKey]: `mallory/${code}` } } }
    }), /invite-required/)
    assert.equal((await lib.referrals.get(code)).uses, 0)

    const res = fakeRes()
    await lib.controllers.referral({ params: { userslug: 'mallory', code }, session: {}, loggedIn: false }, res)
    assert.equal(res.statusCode, 400)
  })

  test('the Invitations page shows why instead of the forms', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, unconfirmed)
    nodebb.addUser(2, { userslug: 'trent' })
    const render = async (userslug, uid) => {
      const res = fakeRes()
      await lib.controllers.renderAccount({ params: { userslug }, uid, query: {} }, res, () => {})
      return res.data
    }

    assert.equal((await render('mallory', 1)).canInvite, false)
    assert.equal((await render('trent', 2)).canInvite, true)
    assert.equal((await render('trent', 1)).canInvite, false)
  })

  test('the page translates why a member can\'t invite', () => {
    const template = fs.readFileSync(path.join(__dirname, '../public/templates/account/invitations.tpl'), 'utf8')
    assert.equal(template.split('{{tx(inviteBlock)}}').length, 3)
    assert.doesNotMatch(template, /[^(]inviteBlock\}/)
  })

  // #116: with restricted registration, an account let in by an invited email without the link
  // has not shown it was invited. Confirming an email of its own doesn't change that.
  describe('an account let in by an unproven invited email', () => {
    const restricted = { settings: { restrictRegistration: 1 } }
    const web = { uid: 0, req: { uid: 0, session: {} } }

    async function signUpWithBareEmail (lib, nodebb) {
      await lib.invites.invite('invited@example.com', 0, 9)
      const payload = await lib.invites.filterUserCreate({ user: {}, data: { email: 'invited@example.com' }, caller: web })
      nodebb.addUser(2, { userslug: 'mallory', email: 'invited@example.com' })
      payload.user.uid = 2
      await lib.invites.userCreate({ user: payload.user, data: payload.data, caller: web })
    }

    test('can\'t invite after confirming another email', async () => {
      const { lib, nodebb } = await loadReady(restricted)
      await signUpWithBareEmail(lib, nodebb)

      await nodebb.db.setObject('user:2', { email: 'mine@example.com', 'email:confirmed': 1 })
      await lib.invites.emailConfirmed({ uid: 2, email: 'mine@example.com' })

      await assert.rejects(lib.sockets.user.createCode(socket(2), {}), /invite:invited-email-not-confirmed/)
      await assert.rejects(lib.sockets.user.send(socket(2), { emails: ['a@example.com'] }), /invite:invited-email-not-confirmed/)
      const res = fakeRes()
      await lib.controllers.renderAccount({ params: { userslug: 'mallory' }, uid: 2, query: {} }, res, () => {})
      assert.equal(res.data.canInvite, false)
      assert.equal(res.data.inviteBlock, '[[invite:invited-email-not-confirmed]]')
    })

    test('nor when it signed up with version 0.7.0', async () => {
      const { lib, nodebb } = await loadReady(restricted)
      await lib.invites.invite('invited@example.com', 0, 9)
      for (const uid of [2, 3]) {
        nodebb.addUser(uid, { 'invitation:claim': 'invited@example.com' })
        await nodebb.db.sortedSetAdd('group:unverified-users:members', uid, uid)
      }
      await lib.invites.indexClaims()

      // The oldest account holds the email, so no other account can register with it.
      assert.equal(parseInt(await nodebb.db.getObjectField('invitation:claims', 'invited@example.com'), 10), 2)
      await assert.rejects(
        lib.invites.filterUserCreate({ user: {}, data: { email: 'invited@example.com' }, caller: web }),
        /invite:already-claimed/
      )
      for (const uid of [2, 3]) {
        await nodebb.db.setObjectField(`user:${uid}`, 'email:confirmed', 1)
        await assert.rejects(lib.sockets.user.createCode(socket(uid), {}), /invite:invited-email-not-confirmed/)
      }
    })

    test('can once the invited email is confirmed, or an administrator gives invitations', async () => {
      const { lib, nodebb } = await loadReady(restricted)
      await signUpWithBareEmail(lib, nodebb)
      await nodebb.db.setObjectField('user:2', 'email:confirmed', 1)
      await lib.invites.emailConfirmed({ uid: 2, email: 'invited@example.com' })
      await lib.sockets.user.createCode(socket(2), {})

      const other = await loadReady(restricted)
      await signUpWithBareEmail(other.lib, other.nodebb)
      await other.nodebb.db.setObject('user:2', { email: 'mine@example.com', 'email:confirmed': 1 })
      await other.lib.invites.emailConfirmed({ uid: 2, email: 'mine@example.com' })
      await other.lib.sockets.admin.giveInvites(socket(9), { uid: 2, amount: 1 })
      await other.lib.sockets.user.createCode(socket(2), {})
    })

    test('confirming the invited email lifts the mark even if the invitation was taken back', async () => {
      const { lib, nodebb } = await loadReady(restricted)
      await signUpWithBareEmail(lib, nodebb)
      await lib.invites.uninvite('invited@example.com', 0)
      await nodebb.db.setObject('user:2', { 'email:confirmed': 1 })
      await lib.invites.emailConfirmed({ uid: 2, email: 'invited@example.com' })
      assert.equal(await lib.members.canInvite(2), true)
    })

    test('an invitation link proves the invitation, and without the restriction nothing is marked', async () => {
      const { lib, nodebb } = await loadReady(restricted)
      await lib.invites.invite('invited@example.com', 0, 9)
      const token = await lib.invites.getToken('invited@example.com', 0)
      const caller = { uid: 0, req: { uid: 0, session: { [lib.invites.sessionKey]: token } } }
      const payload = await lib.invites.filterUserCreate({ user: {}, data: { email: 'mine@example.com' }, caller })
      nodebb.addUser(2, { email: 'mine@example.com', 'email:confirmed': 1 })
      payload.user.uid = 2
      await lib.invites.userCreate({ user: payload.user, data: payload.data, caller })
      assert.equal(await lib.members.canInvite(2), true)

      const open = await loadReady()
      await open.lib.invites.invite('invited@example.com', 0, 9)
      const p2 = await open.lib.invites.filterUserCreate({ user: {}, data: { email: 'invited@example.com' }, caller: web })
      open.nodebb.addUser(2, { email: 'invited@example.com' })
      p2.user.uid = 2
      await open.lib.invites.userCreate({ user: p2.user, data: p2.data, caller: web })
      await open.nodebb.db.setObject('user:2', { email: 'mine@example.com', 'email:confirmed': 1 })
      await open.lib.invites.emailConfirmed({ uid: 2, email: 'mine@example.com' })
      assert.equal(await open.lib.members.canInvite(2), true)
    })
  })
})

// #117: banning a member stops their referral codes and invitations from letting anyone in.
describe('banned members', () => {
  const restricted = { settings: { restrictRegistration: 1 } }
  const web = session => ({ uid: 0, req: { uid: 0, session } })
  const ban = (nodebb, uid) => nodebb.db.setObjectField(`user:${uid}`, 'banned', true)

  test('their referral codes stop working while the ban lasts', async () => {
    const { lib, nodebb } = await loadReady(restricted)
    nodebb.addUser(1, { userslug: 'spammer' })
    const { code } = await lib.referrals.create(1)
    await ban(nodebb, 1)

    assert.equal(await lib.referrals.resolve('spammer', code), null)
    await assert.rejects(lib.invites.filterUserCreate({
      user: {}, data: { username: 'x' }, caller: web({ [lib.invites.referralSessionKey]: `spammer/${code}` })
    }), /invite-required/)

    await nodebb.db.setObjectField('user:1', 'banned', false)
    assert.ok(await lib.referrals.resolve('spammer', code))
  })

  test('their invitation links and invited emails don\'t get past restricted registration', async () => {
    const { lib, nodebb } = await loadReady(restricted)
    nodebb.addUser(1, { userslug: 'spammer' })
    nodebb.addUser(3, { userslug: 'friend' })
    await lib.invites.invite('throwaway@example.com', 1)
    await lib.invites.invite('both@example.com', 1)
    await lib.invites.invite('both@example.com', 3)
    const token = await lib.invites.getToken('throwaway@example.com', 1)
    await ban(nodebb, 1)

    assert.equal(await lib.invites.getTokenEmail(token), null)
    await assert.rejects(lib.invites.filterUserCreate({
      user: {}, data: { email: 'throwaway@example.com' }, caller: web({ [lib.invites.sessionKey]: token })
    }), /invite-required/)
    await assert.rejects(lib.invites.registerCheck({ req: { cookies: {}, session: {} }, userData: { email: 'throwaway@example.com' } }), /email-not-invited/)
    // Another member's invitation to the same email still works.
    await lib.invites.registerCheck({ req: { cookies: {}, session: {} }, userData: { email: 'both@example.com' } })
    // The invitation is kept, so it works again if the ban is lifted.
    assert.deepEqual(await lib.invites.getPending(1), ['throwaway@example.com', 'both@example.com'])
  })

  test('a link sent before #44 to an email only a banned member invited doesn\'t work', async () => {
    const { lib, nodebb } = await loadReady(restricted)
    nodebb.addUser(1, { userslug: 'spammer' })
    await lib.invites.invite('throwaway@example.com', 1)
    await nodebb.db.setObjectField('invitation:tokens', 'old-token', 'throwaway@example.com')
    await lib.invites.hashTokens()
    assert.equal(await lib.invites.getTokenEmail('old-token'), 'throwaway@example.com')

    await ban(nodebb, 1)
    assert.equal(await lib.invites.getTokenEmail('old-token'), null)
    await nodebb.db.setObjectField('user:1', 'banned', false)
    assert.equal(await lib.invites.getTokenEmail('old-token'), 'throwaway@example.com')
  })

  test('an email also invited by a banned member credits the other inviter', async () => {
    const { lib, nodebb } = await loadReady(restricted)
    nodebb.addUser(1, { userslug: 'spammer' })
    nodebb.addUser(3, { userslug: 'friend' })
    nodebb.addUser(4, { userslug: 'joiner' })
    await lib.invites.invite('both@example.com', 1)
    await lib.invites.invite('both@example.com', 3)
    await ban(nodebb, 1)

    await lib.invites.userCreate({ user: { uid: 4 }, data: { email: 'both@example.com' } })
    await lib.invites.emailConfirmed({ uid: 4, email: 'both@example.com' })

    assert.deepEqual(await lib.invites.getAcceptedUids(3), ['4'])
    assert.deepEqual(await lib.invites.getAcceptedUids(1), [])
  })
})
