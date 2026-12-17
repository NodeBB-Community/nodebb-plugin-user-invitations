// lib/invites.js: invitation data and the registration hooks.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

const PENDING = 'invitation:uid'
const ACCEPTED = 'user:invitedby'

const sortedSet = (nodebb, key) => Object.fromEntries(nodebb.db.sortedSets.get(key) || [])

describe('invitation counts', () => {
  test('getMax uses the user\'s own maximum, or the default', async () => {
    const { lib, nodebb } = await loadReady({ settings: { defaultInvitations: 4 } })
    nodebb.addUser(1)
    nodebb.addUser(2, { invitesmax: '7' })
    nodebb.addUser(3, { invitesmax: 0 })

    assert.equal(await lib.invites.getMax(1), 4)
    assert.equal(await lib.invites.getMax(2), 7)
    assert.equal(await lib.invites.getMax(3), 0)
  })

  test('setMax rejects bad amounts', async () => {
    const { lib } = await loadReady()
    await assert.rejects(lib.invites.setMax(1, -1), /invalid-data/)
    await assert.rejects(lib.invites.setMax(1, 'x'), /invalid-data/)
    await lib.invites.setMax(1, '2')
    assert.equal(await lib.invites.getMax(1), 2)
  })

  test('incMax adds to the maximum and stops at zero', async () => {
    const { lib } = await loadReady()
    await lib.invites.incMax(1, 2)
    assert.equal(await lib.invites.getMax(1), 12)
    await lib.invites.incMax(1, -20)
    assert.equal(await lib.invites.getMax(1), 0)
  })

  test('getUserInvitations counts pending and accepted against the maximum', async () => {
    const { lib, nodebb } = await loadReady({ settings: { defaultInvitations: 3 } })
    nodebb.addUser(1)
    nodebb.addUser(2, { username: 'joined', userslug: 'joined' })
    await nodebb.db.sortedSetAdd(PENDING, 1, 'a@example.com')
    await nodebb.db.sortedSetAdd(PENDING, 9, 'other@example.com')
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 2)
    // An accepted user that has since been deleted still counts, but is not listed.
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 99)

    const result = await lib.invites.getUserInvitations(1)
    assert.deepEqual(result.pending, ['a@example.com'])
    assert.deepEqual(result.accepted.map(u => u.username), ['joined'])
    assert.equal(result.max, 3)
    assert.equal(result.available, 0)
  })
})

describe('sending invitations', () => {
  test('filterEmails sorts emails into available, unavailable, registered and error', async () => {
    const { lib, nodebb } = await loadReady({ settings: { invitedUsers: ['admin-invited@example.com'] } })
    nodebb.addUser(5, { email: 'member@example.com' })
    await nodebb.db.sortedSetAdd(PENDING, 1, 'pending@example.com')

    const result = await lib.invites.filterEmails([
      ' New@Example.com ', 'new@example.com', 'not-an-email', '',
      'pending@example.com', 'admin-invited@example.com', 'member@example.com',
    ])

    assert.deepEqual(result, {
      available: ['new@example.com'],
      unavailable: ['pending@example.com', 'admin-invited@example.com'],
      registered: ['member@example.com'],
      error: ['not-an-email'],
      failed: [],
    })
    assert.deepEqual(await lib.invites.filterEmails('not a list'), { available: [], unavailable: [], registered: [], error: [], failed: [] })
  })

  test('an invited email that has since registered is reported as registered, not invited (#54)', async () => {
    const { lib, nodebb } = await loadReady()
    await nodebb.db.sortedSetAdd(PENDING, 1, 'joined@example.com')
    nodebb.addUser(6, { email: 'joined@example.com' })

    const result = await lib.invites.filterEmails(['joined@example.com'])

    assert.deepEqual(result.registered, ['joined@example.com'])
    assert.deepEqual(result.unavailable, [])
  })

  test('a user\'s invitation is recorded against them and emailed', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { username: 'alice' })

    await lib.invites.invite('Friend@Example.com', 1)

    assert.deepEqual(sortedSet(nodebb, PENDING), { 'friend@example.com': 1 })
    assert.equal(await lib.invites.getInviter('friend@example.com'), 1)
    assert.equal(nodebb.emails.length, 1)
    assert.equal(nodebb.emails[0].template, 'user-invitation')
    assert.equal(nodebb.emails[0].email, 'friend@example.com')
    assert.equal(nodebb.emails[0].params.username, 'alice')
    assert.equal(nodebb.emails[0].params.registerLink, 'http://forum.test/invitation/uuid-1')
  })

  test('an admin invitation goes in the settings', async () => {
    const { lib, nodebb } = await loadReady()

    await lib.invites.invite('friend@example.com', 0)

    assert.deepEqual(lib.settings.getAdminInvites(), ['friend@example.com'])
    assert.equal(lib.invites.isInvitedByAdmin('FRIEND@example.com'), true)
    assert.equal(await lib.invites.getInviter('friend@example.com'), 0)
    assert.equal(nodebb.emails[0].params.username, '[[invite:an-admin]]')
  })

  test('an email that fails to send is logged, not thrown', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.emailError = new Error('no SMTP')

    assert.equal(await lib.invites.invite('friend@example.com', 1), false)

    assert.equal(await lib.invites.isInvited('friend@example.com'), true)
    assert.match(nodebb.logs.warn[0], /no SMTP/)
  })

  test('uninvite removes a user or admin invitation', async () => {
    const { lib } = await loadReady()
    assert.equal(await lib.invites.invite('a@example.com', 1), true)
    await lib.invites.invite('b@example.com', 0)

    await lib.invites.uninvite('A@example.com', 1)
    await lib.invites.uninvite('b@example.com', 0)

    assert.equal(await lib.invites.isInvited('a@example.com'), false)
    assert.equal(await lib.invites.isInvited('b@example.com'), false)
  })

  test('checkCooldown allows one resend every five minutes', async () => {
    const { lib } = await loadReady()
    await lib.invites.checkCooldown(1)
    await assert.rejects(lib.invites.checkCooldown(1), /resend-cooldown/)
    await lib.invites.checkCooldown(2)
  })
})

describe('restricted registration', () => {
  test('lets anyone register when registration is open', async () => {
    const { lib } = await loadReady()
    await lib.invites.registerCheck({ userData: { email: 'stranger@example.com' } })
    const data = await lib.invites.saveEmail({ registration: true, email: 'stranger@example.com' })
    assert.equal(data.allowed, undefined)
  })

  test('filter:register.check refuses emails that were not invited', async () => {
    const { lib } = await loadReady({ settings: { restrictRegistration: 1, invitedUsers: ['admin@example.com'] } })
    await lib.invites.invite('friend@example.com', 1)

    await assert.rejects(lib.invites.registerCheck({ userData: { email: 'stranger@example.com' } }), /not-invited/)
    await assert.rejects(lib.invites.registerCheck({ userData: { email: '' } }), /email-required/)
    await lib.invites.registerCheck({ userData: { email: 'Friend@example.com' } })
    await lib.invites.registerCheck({ userData: { email: 'admin@example.com' } })
    // Without an email the check waits for the email step (filter:user.saveEmail).
    await lib.invites.registerCheck({ userData: { username: 'someone' } })
  })

  test('filter:user.saveEmail refuses emails that were not invited at registration', async () => {
    const { lib } = await loadReady({ settings: { restrictRegistration: 1 } })
    await lib.invites.invite('friend@example.com', 1)

    const refused = await lib.invites.saveEmail({ registration: true, email: 'stranger@example.com' })
    assert.equal(refused.allowed, false)
    assert.match(refused.error, /not-invited/)

    const allowed = await lib.invites.saveEmail({ registration: true, email: 'friend@example.com' })
    assert.equal(allowed.allowed, undefined)

    // Changing the email on an existing account is not restricted.
    const change = await lib.invites.saveEmail({ registration: false, email: 'stranger@example.com' })
    assert.equal(change.allowed, undefined)
  })
})

describe('accepting invitations', () => {
  test('a new account claims the invitation until its email is confirmed', async () => {
    const { lib, nodebb } = await loadReady({ settings: { inviteGroup: 'invited' } })
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'Friend@example.com' } })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], 'friend@example.com')
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})

    await lib.invites.emailConfirmed({ uid: 2, email: 'friend@example.com' })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], undefined)
    assert.deepEqual(sortedSet(nodebb, PENDING), {})
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.deepEqual(nodebb.groupJoins, [{ group: 'invited', uid: 2 }])
    assert.deepEqual(nodebb.rewardChecks, [{ uid: 1, condition: 'invite/accepted-invitations', value: 1 }])
  })

  test('an account created with a confirmed email accepts at once', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
  })

  test('confirming a different email drops the claim', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    await lib.invites.emailConfirmed({ uid: 2, email: 'other@example.com' })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], undefined)
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
    assert.deepEqual(sortedSet(nodebb, PENDING), { 'friend@example.com': 1 })
  })

  test('an uninvited account is left alone', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'stranger@example.com' } })
    await lib.invites.emailConfirmed({ uid: 2, email: 'stranger@example.com' })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], undefined)
    assert.deepEqual(nodebb.groupJoins, [])
  })

  test('accepting an admin invitation removes it from the settings', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.invites.invite('friend@example.com', 0)
    nodebb.addUser(2)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })
    await lib.invites.emailConfirmed({ uid: 2, email: 'friend@example.com' })

    assert.deepEqual(lib.settings.getAdminInvites(), [])
    assert.deepEqual(nodebb.groupJoins, [{ group: 'registered-users', uid: 2 }])
    // Recorded under uid 0, so the admin page can list it.
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 0 })
    assert.deepEqual(await lib.invites.getAcceptedUids(0), ['2'])
  })
})

describe('all accepted invitations', () => {
  test('getAllAccepted lists every accepted invitation, newest account first', async () => {
    const { lib, nodebb } = await loadReady()
    const day = 24 * 60 * 60 * 1000
    nodebb.addUser(1, { userslug: 'alice' })
    nodebb.addUser(2, { userslug: 'bob', joindate: Date.now() - (3 * day) })
    nodebb.addUser(3, { userslug: 'carol', joindate: Date.now() - (2 * day) })
    nodebb.addUser(4, { userslug: 'dave', joindate: Date.now() - day })
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 2)
    await nodebb.db.sortedSetAdd(ACCEPTED, 0, 3)
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 4)
    await nodebb.db.setAdd('invitation:reflinks', 4)
    // A joined account that has since been deleted is left out.
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 99)

    const accepted = await lib.invites.getAllAccepted()

    assert.deepEqual(accepted.map(u => [
      u.username,
      u.invitedByAdmin ? 'admin' : u.inviter.username,
      u.referral,
    ]), [
      ['dave', 'alice', true],
      ['carol', 'admin', false],
      ['bob', 'alice', false],
    ])
  })

  test('getAllAccepted is empty when nothing was accepted', async () => {
    const { lib } = await loadReady()
    assert.deepEqual(await lib.invites.getAllAccepted(), [])
  })
})

describe('referral links', () => {
  async function setup () {
    const loaded = await loadReady()
    loaded.nodebb.addUser(1, { userslug: 'alice' })
    loaded.nodebb.addUser(2, { joindate: Date.now() })
    loaded.req = { cookies: { [loaded.lib.invites.cookieName]: 'alice' } }
    return loaded
  }

  test('the first login of a new account credits the referrer', async () => {
    const { lib, nodebb, req } = await setup()

    await lib.invites.loggedIn({ uid: 2, req })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.equal(await lib.invites.getMax(1), 11, 'the referrer gets the invitation back')
    assert.deepEqual(nodebb.groupJoins, [{ group: 'registered-users', uid: 2 }])
    assert.equal(nodebb.rewardChecks.length, 1)

    // Only once.
    await lib.invites.loggedIn({ uid: 2, req })
    assert.equal(await lib.invites.getMax(1), 11)
  })

  test('no credit for an old account, a self-referral, an unknown user or no cookie', async () => {
    const { lib, nodebb, req } = await setup()
    nodebb.addUser(3, { joindate: Date.now() - (2 * 60 * 1000) })

    await lib.invites.loggedIn({ uid: 3, req })
    await lib.invites.loggedIn({ uid: 1, req })
    await lib.invites.loggedIn({ uid: 2, req: { cookies: { [lib.invites.cookieName]: 'nobody' } } })
    await lib.invites.loggedIn({ uid: 2, req: { cookies: {} } })
    await lib.invites.loggedIn({ uid: 2 })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
    assert.equal(await lib.invites.getMax(1), 10)
  })

  test('no credit for an account that already accepted an invitation', async () => {
    const { lib, nodebb, req } = await setup()
    await nodebb.db.sortedSetAdd(ACCEPTED, 5, 2)

    await lib.invites.loggedIn({ uid: 2, req })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 5 })
  })
})

test('static:user.delete removes the user\'s invitations and their place in others\'', async () => {
  const { lib, nodebb } = await loadReady()
  await lib.invites.invite('mine@example.com', 1)
  await lib.invites.invite('theirs@example.com', 3)
  await nodebb.db.sortedSetAdd(ACCEPTED, 1, 4)
  await nodebb.db.sortedSetAdd(ACCEPTED, 3, 1)
  await nodebb.db.setAdd('invitation:reflinks', 1)

  await lib.invites.userDelete({ uid: 1 })

  assert.deepEqual(sortedSet(nodebb, PENDING), { 'theirs@example.com': 3 })
  assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
  assert.equal(await nodebb.db.isSetMember('invitation:reflinks', 1), false)
})

// #56: an error from the rewards check took NodeBB down when a new user registered.
describe('a failing reward or group does not stop an invitation', () => {
  const breakRewardsAndGroups = (nodebb) => {
    nodebb.modules['./src/rewards'].checkConditionAndRewardUser = async () => { throw new Error('rewards broke') }
    nodebb.modules['./src/groups'].join = async () => { throw new Error('groups broke') }
  }

  test('an invitation is still accepted, and the errors are logged', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })
    breakRewardsAndGroups(nodebb)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(sortedSet(nodebb, PENDING), {})
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.equal(nodebb.logs.error.length, 2)
    assert.match(nodebb.logs.error.join('\n'), /groups broke[\s\S]*rewards broke/)
  })

  test('a referral is still credited, and the errors are logged', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { userslug: 'alice' })
    nodebb.addUser(2, { joindate: Date.now() })
    breakRewardsAndGroups(nodebb)

    await lib.invites.loggedIn({ uid: 2, req: { cookies: { [lib.invites.cookieName]: 'alice' } } })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.equal(nodebb.logs.error.length, 2)
  })
})
