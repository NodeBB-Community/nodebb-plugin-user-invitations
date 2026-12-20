// lib/members.js: a member needs a confirmed email to invite or make referral codes.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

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
    }), /not-invited/)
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
})
