// Invitation links (/invitation/<token>) and the filter:user.create check that also covers
// accounts SSO plugins create (#15).

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { fakeSession, loadReady } = require('./helpers/nodebb')

const ACCEPTED = 'user:invitedby'

const sortedSet = (nodebb, key) => Object.fromEntries(nodebb.db.sortedSets.get(key) || [])

// What NodeBB passes to hooks as `caller` for a web request: the uid and a copy of the request,
// with its session but without cookies.
const web = (session = {}, uid = 0) => ({ uid, req: { uid, session } })

async function setup (restricted = true) {
  const loaded = await loadReady({ settings: { restrictRegistration: restricted ? 1 : 0 } })
  loaded.nodebb.addUser(1, { userslug: 'alice', username: 'alice' })
  loaded.nodebb.addUser(9, { userslug: 'root', isAdmin: true })
  await loaded.lib.invites.invite('friend@example.com', 1)
  const token = loaded.nodebb.emails[0].params.registerLink.split('/').pop()
  const linked = { [loaded.lib.invites.sessionKey]: token }
  return { ...loaded, token, linked }
}

const create = (lib, data, caller) => lib.invites.filterUserCreate({ user: {}, data, caller })

describe('invitation links', () => {
  test('the email links to /invitation/<token>, the same token on every resend', async () => {
    const { lib, nodebb, token } = await setup()
    assert.equal(nodebb.emails[0].params.registerLink, `http://forum.test/invitation/${token}`)
    await lib.invites.sendEmail('friend@example.com', 1)
    assert.equal(nodebb.emails[1].params.registerLink, `http://forum.test/invitation/${token}`)
    assert.equal(await lib.invites.getTokenEmail(token), 'friend@example.com')
  })

  test('opening the link remembers a valid token in the session and goes to /register', async () => {
    const { lib, token } = await setup()
    const res = {}

    const req = { loggedIn: false, params: { token }, session: fakeSession() }
    await lib.controllers.invitation(req, res)
    assert.equal(res.redirected, '/register')
    assert.equal(req.session[lib.invites.sessionKey], token)

    const bad = { loggedIn: false, params: { token: 'nope' }, session: {} }
    await lib.controllers.invitation(bad, {})
    assert.deepEqual(bad.session, {})
  })

  test('uninviting forgets the token', async () => {
    const { lib, token } = await setup()
    await lib.invites.uninvite('friend@example.com', 1)
    assert.equal(await lib.invites.getTokenEmail(token), null)
  })
})

describe('filter:user.create (SSO sign-ups)', () => {
  test('does nothing while registration is open', async () => {
    const { lib } = await setup(false)
    await create(lib, { username: 'anyone' }, web())
  })

  test('refuses an account with no email, or an email that was not invited', async () => {
    const { lib } = await setup()
    await assert.rejects(create(lib, { username: 'tw' }, web()), /invite-required/)
    await assert.rejects(create(lib, { email: 'stranger@example.com' }, web()), /invite-required/)
    await assert.rejects(create(lib, {}, web({ [lib.invites.sessionKey]: 'nope' })), /invite-required/)
  })

  test('lets through an invited email, an invitation link or a usable referral code', async () => {
    const { lib, linked } = await setup()
    await create(lib, { email: 'Friend@example.com' }, web())
    await create(lib, { username: 'no-email' }, web(linked))

    const { code } = await lib.referrals.create(1)
    await create(lib, {}, web({ [lib.invites.referralSessionKey]: `alice/${code}` }))
    await assert.rejects(create(lib, {}, web({ [lib.invites.referralSessionKey]: 'alice' })), /invite-required/)
  })

  test('does not restrict administrators or accounts made outside a web request', async () => {
    const { lib } = await setup()
    await create(lib, { username: 'by-admin' }, web({}, 9))
    await create(lib, { username: 'cli' }, undefined)
    await assert.rejects(create(lib, { username: 'by-member' }, web({}, 1)), /invite-required/)
  })

  test('the form steps accept an invitation link with any email', async () => {
    const { lib, linked } = await setup()
    await lib.invites.registerCheck({ req: { session: linked }, userData: { email: 'other@example.com' } })
    await assert.rejects(lib.invites.registerCheck({ req: { session: {} }, userData: { email: 'other@example.com' } }), /email-not-invited/)

    const data = await lib.invites.saveEmail({ registration: true, email: 'other@example.com', allowed: true, caller: web(linked) })
    assert.equal(data.allowed, true)
  })

  test('creating an account with the link accepts the invitation at once and uses up the link', async () => {
    const { lib, nodebb, token, linked } = await setup()

    const payload = await create(lib, { username: 'sso-user' }, web(linked))
    payload.user.uid = 2
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: payload.user, data: payload.data, caller: web(linked) })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.equal(await lib.invites.isInvited('friend@example.com'), false)
    assert.equal(await lib.invites.getTokenEmail(token), null)
    assert.equal(nodebb.db.objects.get('user:2') && nodebb.db.objects.get('user:2').invitedBy, 1)
    await assert.rejects(create(lib, {}, web(linked)), /invite-required/)
  })
})

// #82: one invited email let any number of unconfirmed accounts register.
describe('one unconfirmed account per invited email', () => {
  test('a second sign-up with a bare invited email is refused while the first holds its claim', async () => {
    const { lib, nodebb, linked } = await setup()
    await create(lib, { email: 'friend@example.com' }, web())
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    await assert.rejects(create(lib, { email: 'friend@example.com' }, web()), /already-claimed/)
    await assert.rejects(lib.invites.registerCheck({ userData: { email: 'friend@example.com' } }), /already-claimed/)
    const saved = await lib.invites.saveEmail({ registration: true, email: 'friend@example.com' })
    assert.equal(saved.allowed, false)
    assert.match(saved.error, /already-claimed/)

    // The invitation link still works.
    await create(lib, { email: 'friend@example.com' }, web(linked))
  })

  test('the email can be used again once the claiming account is deleted', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    await lib.invites.userDelete({ uid: 2 })
    nodebb.db.objects.delete('user:2')

    await create(lib, { email: 'friend@example.com' }, web())
  })

  test('the email can be used again once the claiming account confirms another email', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    await lib.invites.emailConfirmed({ uid: 2, email: 'other@example.com' })

    assert.equal(await lib.invites.isClaimed('friend@example.com'), false)
    await create(lib, { email: 'friend@example.com' }, web())
  })
})

// #106: invitation link tokens are stored hashed.
describe('stored invitation tokens', () => {
  test('the database does not hold the token in the link', async () => {
    const { nodebb, token } = await setup()
    const stored = JSON.stringify([nodebb.db.objects.get('invitation:tokens'), nodebb.db.objects.get('invitation:token')])
    assert.equal(stored.includes(token), false)
  })

  test('a token stored as it was before is hashed and keeps working; a resend gets a new link', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(3)
    await lib.invites.invite('old@example.com', 3)
    // How a token was stored before #106.
    nodebb.db.objects.set('invitation:tokens', { 'plain-uuid': '3:old@example.com' })
    nodebb.db.objects.set('invitation:token', { '3:old@example.com': 'plain-uuid' })

    await lib.invites.hashTokens()

    assert.equal(JSON.stringify(nodebb.db.objects.get('invitation:tokens')).includes('plain-uuid'), false)
    assert.equal(await lib.invites.getTokenEmail('plain-uuid'), 'old@example.com')
    const fresh = await lib.invites.getToken('old@example.com', 3)
    assert.notEqual(fresh, 'plain-uuid')
    assert.equal(await lib.invites.getTokenEmail(fresh), 'old@example.com')

    await lib.invites.uninvite('old@example.com', 3)
    assert.equal(await lib.invites.getTokenEmail('plain-uuid'), null)
    assert.equal(await lib.invites.getTokenEmail(fresh), null)
    assert.deepEqual(nodebb.db.objects.get('invitation:token'), {})
  })
})

// One invitation link, or one bare invited email, can't be used by several registrations at the
// same moment: it is reserved for the first account being created with it.
describe('registrations at the same moment', () => {
  // Creates an account as core's user.create does: the filter, then the action.
  async function signUp (lib, nodebb, uid, data, caller) {
    const payload = await create(lib, data, caller)
    nodebb.addUser(uid, { joindate: Date.now() })
    payload.user.uid = uid
    await lib.invites.userCreate({ user: payload.user, data: payload.data, caller })
  }

  test('with restricted registration, one invitation link lets one account in', async () => {
    const { lib, linked } = await setup()

    const results = await Promise.allSettled([1, 2, 3].map(() => create(lib, {}, web({ ...linked }))))

    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    for (const r of results.filter(r => r.status === 'rejected')) assert.match(r.reason.message, /invitation-in-use/)
  })

  test('without the restriction, only the first account is credited and joins the invitation\'s group', async () => {
    const { lib, nodebb } = await setup(false)
    nodebb.addGroup('club', { members: [1] })
    await lib.invites.invite('pal@example.com', 1, 0, 'club')
    const token = await lib.invites.getToken('pal@example.com', 1)
    const session = { [lib.invites.sessionKey]: token }

    await Promise.all([2, 3, 4].map(uid => signUp(lib, nodebb, uid, {}, web({ ...session }))))

    assert.equal(Object.keys(sortedSet(nodebb, ACCEPTED)).length, 1)
    assert.equal(nodebb.groupJoins.filter(join => join.group === 'club').length, 1)
  })

  test('one bare invited email lets one account in, also before the first holds its claim', async () => {
    const { lib } = await setup()

    const results = await Promise.allSettled([1, 2, 3].map(() => create(lib, { email: 'friend@example.com' }, web())))

    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  })
})

// The registration form's fields end up in the account data the hooks see, so the plugin's own
// fields must not be taken from it.
describe('fields a registration form can set', () => {
  test('an invitation or a counted code in the form data is ignored', async () => {
    const { lib, nodebb, token } = await setup(false)
    nodebb.addUser(5, { userslug: 'bob', username: 'bob' })
    const data = {
      userInvitations: JSON.stringify({ token, ref: 'bob' }),
      _userInvitationsCodeUsed: 'bob'
    }

    const payload = await create(lib, data, web())
    nodebb.addUser(2, { joindate: Date.now() })
    payload.user.uid = 2
    await lib.invites.userCreate({ user: payload.user, data: payload.data, caller: web() })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
    assert.equal(await lib.invites.getTokenEmail(token), 'friend@example.com')
  })

  test('a queued registration keeps only what the plugin put there', async () => {
    const { lib } = await setup(false)
    const userData = { username: 'new', email: 'x@example.com', _userInvitations: JSON.stringify({ ref: 'bob' }) }

    const result = await lib.invites.registerShouldQueue({ req: { cookies: {}, session: {} }, userData, queue: true })

    assert.equal(result.userData._userInvitations, undefined)
  })
})
