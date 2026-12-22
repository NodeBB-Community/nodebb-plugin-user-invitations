// lib/invites.js: invitation data and the registration hooks.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

const ACCEPTED = 'user:invitedby'
const INVITERS = 'invitation:inviters:'

const sortedSet = (nodebb, key) => Object.fromEntries(nodebb.db.sortedSets.get(key) || [])

// Pending user invitations as { email: [uids of the users who invited it, earliest first] }.
const pending = (nodebb) => {
  const result = {}
  for (const [key, members] of nodebb.db.sortedSets) {
    if (!key.startsWith(INVITERS) || !members.size) continue
    result[key.slice(INVITERS.length)] = [...members].sort((a, b) => a[1] - b[1]).map(([uid]) => parseInt(uid, 10))
  }
  return result
}

// Record a pending user invitation without sending it.
const addPending = async (nodebb, uid, email, time = Date.now()) => {
  await nodebb.db.sortedSetAdd(`invitation:sent:${uid}`, time, email)
  await nodebb.db.sortedSetAdd(`${INVITERS}${email}`, time, uid)
}

// What NodeBB passes to hooks as `caller` for a web request with this session.
const web = session => ({ uid: 0, req: { uid: 0, session } })

// Creates an account as core's user.create does: filter:user.create, then action:user.create
// with the account data the filter returned.
async function createAccount (lib, uid, data, caller) {
  const payload = await lib.invites.filterUserCreate({ user: {}, data, caller })
  payload.user.uid = uid
  await lib.invites.userCreate({ user: payload.user, data: payload.data, caller })
  return payload
}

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
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await assert.rejects(lib.invites.setMax(1, -1), /invalid-data/)
    await assert.rejects(lib.invites.setMax(1, 'x'), /invalid-data/)
    await lib.invites.setMax(1, '2')
    assert.equal(await lib.invites.getMax(1), 2)
  })

  test('incMax adds to the maximum and stops at zero', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.incMax(1, 2)
    assert.equal(await lib.invites.getMax(1), 12)
    await lib.invites.incMax(1, -20)
    assert.equal(await lib.invites.getMax(1), 0)
  })

  test('changes to the maximum at the same moment all count', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { invitesmax: 10 })
    await Promise.all([lib.invites.incMax(1, 1), lib.invites.incMax(1, 1), lib.invites.incMax(1, -1), lib.invites.incMax(1, 1)])
    assert.equal(await lib.invites.getMax(1), 12)
  })

  test('incMax leaves a deleted account alone', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.invites.incMax(5, 1)
    assert.equal(nodebb.db.objects.has('user:5'), false)
  })

  test('getUserInvitations counts pending and accepted against the maximum', async () => {
    const { lib, nodebb } = await loadReady({ settings: { defaultInvitations: 3 } })
    nodebb.addUser(1)
    nodebb.addUser(2, { username: 'joined', userslug: 'joined' })
    await addPending(nodebb, 1, 'a@example.com')
    await addPending(nodebb, 9, 'other@example.com')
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
    await addPending(nodebb, 1, 'pending@example.com')
    const emails = [
      ' New@Example.com ', 'new@example.com', 'not-an-email', '',
      'pending@example.com', 'admin-invited@example.com', 'member@example.com'
    ]

    // Only the inviter's own earlier invitations are unavailable (#44).
    assert.deepEqual(await lib.invites.filterEmails(emails, 1), {
      available: ['new@example.com', 'admin-invited@example.com'],
      unavailable: ['pending@example.com'],
      registered: ['member@example.com'],
      error: ['not-an-email'],
      failed: []
    })
    assert.deepEqual(await lib.invites.filterEmails(emails, 2), {
      available: ['new@example.com', 'pending@example.com', 'admin-invited@example.com'],
      unavailable: [],
      registered: ['member@example.com'],
      error: ['not-an-email'],
      failed: []
    })
    assert.deepEqual(await lib.invites.filterEmails(emails, 0), {
      available: ['new@example.com', 'pending@example.com'],
      unavailable: ['admin-invited@example.com'],
      registered: ['member@example.com'],
      error: ['not-an-email'],
      failed: []
    })
    assert.deepEqual(await lib.invites.filterEmails('not a list'), { available: [], unavailable: [], registered: [], error: [], failed: [] })
  })

  test('only plain addresses can be invited, not ones mail software reads as a name and an address', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(5, { email: 'member@example.com' })
    const odd = [
      '"Friend" <member@example.com>', 'Friend <member@example.com>', 'member@example.com (Friend)',
      'two words@example.com', 'a@example.com\nbcc@example.com', '"quoted"@example.com', '[[x:y]]@example.com',
      'nodot@localhost', 'a@b@example.com', `${'a'.repeat(250)}@example.com`
    ]
    const fine = ["o'brien@example.com", 'first.last+tag@sub.example.co.uk', 'josé@exämple.de']

    const result = await lib.invites.filterEmails(odd.concat(fine), 1)

    assert.deepEqual(result.error, odd.map(email => email.toLowerCase()))
    assert.deepEqual(result.available, fine)
  })

  test('an invited email that has since registered is reported as registered, not invited (#54)', async () => {
    const { lib, nodebb } = await loadReady()
    await addPending(nodebb, 1, 'joined@example.com')
    nodebb.addUser(6, { email: 'joined@example.com' })

    const result = await lib.invites.filterEmails(['joined@example.com'])

    assert.deepEqual(result.registered, ['joined@example.com'])
    assert.deepEqual(result.unavailable, [])
  })

  test('a user\'s invitation is recorded against them and emailed', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { username: 'alice' })

    await lib.invites.invite('Friend@Example.com', 1)

    assert.deepEqual(pending(nodebb), { 'friend@example.com': [1] })
    assert.deepEqual(await lib.invites.getPending(1), ['friend@example.com'])
    assert.equal(await lib.invites.getInviter('friend@example.com'), 1)
    assert.equal(nodebb.emails.length, 1)
    assert.equal(nodebb.emails[0].template, 'user-invitation')
    assert.equal(nodebb.emails[0].email, 'friend@example.com')
    assert.equal(nodebb.emails[0].params.username, 'alice')
    assert.match(nodebb.emails[0].params.registerLink, /^http:\/\/forum\.test\/invitation\/[a-f0-9]{64}$/)
  })

  test('an admin invitation goes in the settings', async () => {
    const { lib, nodebb } = await loadReady()

    await lib.invites.invite('friend@example.com', 0)

    assert.deepEqual(await lib.settings.getAdminInvites(), ['friend@example.com'])
    assert.equal(await lib.invites.isInvitedByAdmin('FRIEND@example.com'), true)
    assert.equal(await lib.invites.getInviter('friend@example.com'), 0)
    assert.equal(nodebb.emails[0].params.username, '[[invite:an-admin]]')
  })

  test('the email uses NodeBB\'s default subject when none is set', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { username: 'alice' })

    await lib.invites.invite('friend@example.com', 1)

    assert.equal(nodebb.emails[0].params.subject, '[[email:invite, Test Forum]]')
  })

  test('the email uses the subject set in the ACP, with its placeholders filled in', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailSubject: '{username} invited you to {site_title} ($&)' } })
    nodebb.addUser(1, { username: 'alice' })

    await lib.invites.invite('friend@example.com', 1)

    assert.equal(nodebb.emails[0].params.subject, 'alice invited you to Test Forum ($&)')
  })

  test('translation keys in the inviter\'s username are not translated in a custom subject (#89)', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailSubject: '[[invite:custom]] from {username}' } })
    nodebb.addUser(1, { username: '[[global:home]]' })

    await lib.invites.invite('friend@example.com', 1)

    const { subject } = nodebb.emails[0].params
    // The admin's own text is kept, the username can't form a translation key.
    assert.match(subject, /^\[\[invite:custom\]\] from /)
    assert.doesNotMatch(subject.slice('[[invite:custom]]'.length), /\[\[|\]\]/)
  })

  test('an email that fails to send is logged, not thrown', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.emailError = new Error('no SMTP')

    assert.equal(await lib.invites.invite('friend@example.com', 1), false)

    assert.equal(await lib.invites.isInvited('friend@example.com'), true)
    assert.match(nodebb.logs.warn[0], /no SMTP/)
  })

  test('uninvite removes a user or admin invitation', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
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
    const { lib, nodebb } = await loadReady({ settings: { restrictRegistration: 1, invitedUsers: ['admin@example.com'] } })
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)

    await assert.rejects(lib.invites.registerCheck({ userData: { email: 'stranger@example.com' } }), /email-not-invited/)
    await assert.rejects(lib.invites.registerCheck({ userData: { email: '' } }), /email-required/)
    await lib.invites.registerCheck({ userData: { email: 'Friend@example.com' } })
    await lib.invites.registerCheck({ userData: { email: 'admin@example.com' } })
    // Without an email the check waits for the email step (filter:user.saveEmail).
    await lib.invites.registerCheck({ userData: { username: 'someone' } })
  })

  test('filter:user.saveEmail refuses emails that were not invited at registration', async () => {
    const { lib, nodebb } = await loadReady({ settings: { restrictRegistration: 1 } })
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)

    const refused = await lib.invites.saveEmail({ registration: true, email: 'stranger@example.com' })
    assert.equal(refused.allowed, false)
    assert.match(refused.error, /email-not-invited/)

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
    nodebb.addGroup('invited')
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'Friend@example.com' } })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], 'friend@example.com')
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})

    await lib.invites.emailConfirmed({ uid: 2, email: 'friend@example.com' })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], undefined)
    assert.deepEqual(pending(nodebb), {})
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.deepEqual(nodebb.groupJoins, [{ group: 'invited', uid: 2 }])
    assert.deepEqual(nodebb.rewardChecks, [{ uid: 1, condition: 'invite/accepted-invitations', value: 1 }])
  })

  test('an account created with a confirmed email accepts at once', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
  })

  test('confirming a different email drops the claim', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    await lib.invites.emailConfirmed({ uid: 2, email: 'other@example.com' })

    assert.equal(nodebb.db.objects.get('user:2')['invitation:claim'], undefined)
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
    assert.deepEqual(pending(nodebb), { 'friend@example.com': [1] })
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

    assert.deepEqual(await lib.settings.getAdminInvites(), [])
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

    const { users: accepted, count } = await lib.invites.getAllAccepted()
    assert.equal(count, 4)

    assert.deepEqual(accepted.map(u => [
      u.username,
      u.invitedByAdmin ? 'admin' : u.inviter.username,
      u.referral
    ]), [
      ['dave', 'alice', true],
      ['carol', 'admin', false],
      ['bob', 'alice', false]
    ])

    // A page of them (#90).
    assert.deepEqual((await lib.invites.getAllAccepted(1, 1)).users.map(u => u.username), ['carol'])
  })

  test('getAllAccepted is empty when nothing was accepted', async () => {
    const { lib } = await loadReady()
    assert.deepEqual(await lib.invites.getAllAccepted(), { users: [], count: 0 })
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

  // #86: one new user credited twice.
  test('no credit for an account that registered with an invited email, which is credited once confirmed', async () => {
    const { lib, nodebb, req } = await setup()
    nodebb.addUser(3)
    await lib.invites.invite('friend@example.com', 3)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    await lib.invites.loggedIn({ uid: 2, req })
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
    assert.equal(await lib.invites.getMax(1), 10)

    await lib.invites.emailConfirmed({ uid: 2, email: 'friend@example.com' })
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 3 })
    assert.equal(await nodebb.db.isSetMember('invitation:reflinks', 2), false)
    assert.deepEqual(nodebb.firedHooks.filter(h => h.hook === 'action:user-invitations.referred').map(h => h.params.method), ['invitation'])
  })

  test('deleting a referred account takes back the extra invitation (#86)', async () => {
    const { lib, req } = await setup()
    await lib.invites.loggedIn({ uid: 2, req })
    assert.equal((await lib.invites.getUserInvitations(1)).available, 10)

    await lib.invites.userDelete({ uid: 2 })

    assert.equal(await lib.invites.getMax(1), 10)
    assert.equal((await lib.invites.getUserInvitations(1)).available, 10)
  })
})

test('static:user.delete removes the user\'s invitations and their place in others\'', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(3)
  await lib.invites.invite('mine@example.com', 1)
  await lib.invites.invite('theirs@example.com', 3)
  await nodebb.db.sortedSetAdd(ACCEPTED, 1, 4)
  await nodebb.db.sortedSetAdd(ACCEPTED, 3, 1)
  await nodebb.db.setAdd('invitation:reflinks', 1)

  await lib.invites.userDelete({ uid: 1 })

  assert.deepEqual(pending(nodebb), { 'theirs@example.com': [3] })
  assert.deepEqual(await lib.invites.getPending(1), [])
  assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
  assert.equal(await nodebb.db.isSetMember('invitation:reflinks', 1), false)
  // uid 1 was referred by uid 3, who loses the invitation the referral gave them.
  assert.equal(await lib.invites.getMax(3), 9)
})

// #56: an error from the rewards check took NodeBB down when a new user registered.
describe('a failing reward or group does not stop an invitation', () => {
  const breakRewardsAndGroups = (nodebb) => {
    nodebb.modules['./src/rewards'].checkConditionAndRewardUser = async () => { throw new Error('rewards broke') }
    nodebb.modules['./src/groups'].join = async () => { throw new Error('groups broke') }
  }

  test('an invitation is still accepted, and the errors are logged', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })
    breakRewardsAndGroups(nodebb)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(pending(nodebb), {})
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

// #44: several users may invite the same email. The inviter whose link is used gets the credit,
// or without a link, the one who invited it first.
describe('several invitations to one email', () => {
  async function setup () {
    const loaded = await loadReady()
    const { lib, nodebb } = loaded
    nodebb.addUser(1, { username: 'alice', userslug: 'alice' })
    nodebb.addUser(3, { username: 'bob', userslug: 'bob' })
    await addPending(nodebb, 1, 'friend@example.com', 1000)
    await lib.invites.sendEmail('friend@example.com', 1)
    await addPending(nodebb, 3, 'friend@example.com', 2000)
    await lib.invites.sendEmail('friend@example.com', 3)
    const [aliceToken, bobToken] = nodebb.emails.map(email => email.params.registerLink.split('/').pop())
    return { ...loaded, aliceToken, bobToken }
  }

  test('another user can invite an email that is already invited, but not the same user twice', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(3)

    const first = await lib.invites.inviteAll(await lib.invites.filterEmails(['friend@example.com'], 1), 1)
    const second = await lib.invites.inviteAll(await lib.invites.filterEmails(['friend@example.com'], 3), 3)
    const again = await lib.invites.filterEmails(['friend@example.com'], 3)

    assert.deepEqual(first.available, ['friend@example.com'])
    assert.deepEqual(second.available, ['friend@example.com'])
    assert.deepEqual(again.unavailable, ['friend@example.com'])
    assert.deepEqual(Object.keys(pending(nodebb)), ['friend@example.com'])
    assert.deepEqual([...pending(nodebb)['friend@example.com']].sort(), [1, 3])
    assert.deepEqual(await lib.invites.getPending(3), ['friend@example.com'])
  })

  test('each inviter\'s email has its own link', async () => {
    const { lib, aliceToken, bobToken } = await setup()
    assert.notEqual(aliceToken, bobToken)
    assert.deepEqual(await lib.invites.getTokenInvitation(aliceToken), { email: 'friend@example.com', uid: 1 })
    assert.deepEqual(await lib.invites.getTokenInvitation(bobToken), { email: 'friend@example.com', uid: 3 })
  })

  test('the inviter whose link was used gets the credit, and every invitation to the email is used up', async () => {
    const { lib, nodebb, aliceToken, bobToken } = await setup()
    nodebb.addUser(2)

    await createAccount(lib, 2, {}, web({ [lib.invites.sessionKey]: bobToken }))

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 3 })
    assert.equal(nodebb.db.objects.get('user:2').invitedBy, 3)
    assert.deepEqual(pending(nodebb), {})
    assert.deepEqual(await lib.invites.getPending(1), [])
    assert.deepEqual(await lib.invites.getPending(3), [])
    assert.equal(await lib.invites.getTokenEmail(aliceToken), null)
    assert.equal(await lib.invites.getTokenEmail(bobToken), null)
    assert.deepEqual(nodebb.rewardChecks.map(check => check.uid), [3])
  })

  test('without a link, the user who invited the email first gets the credit', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(2)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })
    await lib.invites.emailConfirmed({ uid: 2, email: 'friend@example.com' })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.deepEqual(pending(nodebb), {})
    assert.deepEqual(await lib.invites.getPending(3), [])
  })

  test('withdrawing one invitation leaves the other one and its link', async () => {
    const { lib, nodebb, aliceToken, bobToken } = await setup()

    await lib.invites.uninvite('friend@example.com', 1)

    assert.deepEqual(pending(nodebb), { 'friend@example.com': [3] })
    assert.equal(await lib.invites.getTokenEmail(aliceToken), null)
    assert.equal(await lib.invites.getTokenEmail(bobToken), 'friend@example.com')
    assert.equal(await lib.invites.isInvited('friend@example.com'), true)
  })

  test('an admin invitation and a user invitation to the same email are separate', async () => {
    const { lib, nodebb } = await setup()

    assert.deepEqual((await lib.invites.filterEmails(['friend@example.com'], 0)).available, ['friend@example.com'])
    await lib.invites.invite('friend@example.com', 0, 9)
    await lib.invites.uninvite('friend@example.com', 0)

    assert.deepEqual(await lib.settings.getAdminInvites(), [])
    assert.deepEqual(Object.keys(pending(nodebb)), ['friend@example.com'])
  })

  test('a link sent before #44 still works and credits the first inviter', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2)
    await addPending(nodebb, 1, 'friend@example.com')
    await nodebb.db.setObjectField('invitation:tokens', 'old-token', 'friend@example.com')
    await nodebb.db.setObjectField('invitation:token', 'friend@example.com', 'old-token')
    // At startup, tokens stored as they were before #106 are hashed.
    await lib.invites.hashTokens()

    assert.equal(await lib.invites.getTokenEmail('old-token'), 'friend@example.com')
    await createAccount(lib, 2, {}, web({ [lib.invites.sessionKey]: 'old-token' }))

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.equal(await lib.invites.getTokenEmail('old-token'), null)
    assert.deepEqual(nodebb.db.objects.get('invitation:tokens') || {}, {})
    assert.deepEqual(nodebb.db.objects.get('invitation:token') || {}, {})
  })

  test('syncCoreList moves invitations pending before #44 to the new keys', async () => {
    const { lib, nodebb } = await loadReady()
    await nodebb.db.sortedSetAdd('invitation:uid', 1, 'a@example.com')
    await nodebb.db.sortedSetAdd('invitation:uid', 3, 'b@example.com')

    await lib.invites.syncCoreList()

    assert.deepEqual(pending(nodebb), { 'a@example.com': [1], 'b@example.com': [3] })
    assert.deepEqual(await lib.invites.getPending(1), ['a@example.com'])
    assert.equal(await nodebb.db.exists('invitation:uid'), false)
    assert.equal(await nodebb.db.get('invitation:uid:1:invited:a@example.com'), 'nodebb-plugin-user-invitations')
  })
})

// #55: referral statistics on the admin page.
describe('referral statistics', () => {
  test('getReferralStats counts each inviter\'s pending, invited and referred users', async () => {
    const { lib, nodebb } = await loadReady({ settings: { defaultInvitations: 5 } })
    nodebb.addUser(1, { userslug: 'alice' })
    nodebb.addUser(2, { userslug: 'bob', invitesmax: '2' })
    nodebb.addUser(3, { userslug: 'carol' })
    nodebb.addUser(4, { userslug: 'dave' })
    nodebb.addUser(5, { userslug: 'erin' })
    nodebb.addUser(6, { userslug: 'frank' })

    // alice: two pending, carol joined by email, dave through her referral link.
    await lib.invites.invite('p1@example.com', 1)
    await lib.invites.invite('p2@example.com', 1)
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 3)
    await nodebb.db.sortedSetAdd(ACCEPTED, 1, 4)
    await nodebb.db.setAdd('invitation:reflinks', 4)
    // bob: one pending, to an email alice also invited.
    await lib.invites.invite('p1@example.com', 2)
    // An admin-page invitation (uid 0) and a deleted inviter (uid 99) are left out.
    await lib.invites.invite('admin@example.com', 0, 1)
    await nodebb.db.sortedSetAdd(ACCEPTED, 0, 5)
    await nodebb.db.sortedSetAdd(ACCEPTED, 99, 6)

    const { inviters, totals } = await lib.invites.getReferralStats()

    assert.deepEqual(inviters.map(row => ({
      username: row.username,
      pending: row.pending,
      invitations: row.invitations,
      referrals: row.referrals,
      accepted: row.accepted,
      available: row.available,
      max: row.max
    })), [
      { username: 'alice', pending: 2, invitations: 1, referrals: 1, accepted: 2, available: 1, max: 5 },
      { username: 'bob', pending: 1, invitations: 0, referrals: 0, accepted: 0, available: 1, max: 2 }
    ])
    assert.deepEqual(totals, { inviters: 2, pending: 3, accepted: 2, invitations: 1, referrals: 1 })
  })

  test('getReferralStats is empty when nobody has invited anyone', async () => {
    const { lib } = await loadReady()

    assert.deepEqual(await lib.invites.getReferralStats(), {
      inviters: [],
      totals: { inviters: 0, pending: 0, accepted: 0, invitations: 0, referrals: 0 },
      count: 0
    })
  })

  test('getReferralStats loads one page, with totals over all of them (#90)', async () => {
    const { lib, nodebb } = await loadReady()
    for (const uid of [1, 2, 3]) {
      nodebb.addUser(uid)
      for (let i = 0; i < uid; i += 1) await lib.invites.invite(`u${uid}-${i}@example.com`, uid)
    }

    const { inviters, totals, count } = await lib.invites.getReferralStats(1, 1)

    assert.equal(count, 3)
    assert.deepEqual(inviters.map(row => [row.uid, row.pending]), [[2, 2]])
    assert.equal(totals.pending, 6)
  })

  test('inviters from before the senders index are found once it is built', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await addPending(nodebb, 1, 'old@example.com')

    assert.equal((await lib.invites.getReferralStats()).count, 0)
    await lib.invites.indexSenders()
    assert.equal((await lib.invites.getReferralStats()).count, 1)
  })
})

// #84: deleting an invitation in core's Invitations table revokes it.
describe('invitations deleted in core\'s list', () => {
  const MIRROR = 'nodebb-plugin-user-invitations'
  // What core's User.deleteInvitation does to its copy.
  const coreDelete = async (nodebb, uid, email) => {
    await nodebb.db.setRemove(`invitation:uid:${uid}`, email)
    await nodebb.db.delete(`invitation:uid:${uid}:invited:${email}`)
  }

  test('a user invitation core deleted is revoked, the others stay', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.invite('a@example.com', 1)
    await lib.invites.invite('b@example.com', 1)
    const token = await lib.invites.getToken('a@example.com', 1)

    await coreDelete(nodebb, 1, 'a@example.com')
    await lib.invites.reconcile()

    assert.deepEqual(await lib.invites.getPending(1), ['b@example.com'])
    assert.equal(await lib.invites.isInvited('a@example.com'), false)
    assert.equal(await lib.invites.getTokenEmail(token), null)
    assert.equal(await nodebb.db.get('invitation:uid:1:invited:b@example.com'), MIRROR)
    assert.match(nodebb.logs.info.join('\n'), /a@example\.com from uid 1 was deleted/)
  })

  test('an admin-page invitation core deleted is revoked', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(9, { isAdmin: true })
    await lib.invites.invite('a@example.com', 0, 9)

    await coreDelete(nodebb, 9, 'a@example.com')
    await lib.invites.reconcile()

    assert.deepEqual(await lib.settings.getAdminInvites(), [])
  })

  test('the account page only checks that user\'s invitations', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2)
    await lib.invites.invite('a@example.com', 1)
    await lib.invites.invite('b@example.com', 2)
    await coreDelete(nodebb, 1, 'a@example.com')
    await coreDelete(nodebb, 2, 'b@example.com')

    await lib.invites.reconcile(2)

    assert.deepEqual(await lib.invites.getPending(1), ['a@example.com'])
    assert.deepEqual(await lib.invites.getPending(2), [])
  })

  test('core removing the mirrors when an account registers with the email does not revoke it', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2)
    await lib.invites.invite('a@example.com', 1)

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })
    // Core's deleteInvitationKey after registration.
    await coreDelete(nodebb, 1, 'a@example.com')
    await lib.invites.reconcile()
    assert.deepEqual(await lib.invites.getPending(1), ['a@example.com'])

    await lib.invites.emailConfirmed({ uid: 2, email: 'a@example.com' })
    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.deepEqual(nodebb.db.objects.get('invitation:mirrors'), {})
    assert.deepEqual(nodebb.db.objects.get('invitation:claims'), {})
  })

  test('an account that gives up its claim gets the email mirrored again', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2)
    await lib.invites.invite('a@example.com', 1)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })
    await coreDelete(nodebb, 1, 'a@example.com')

    await lib.invites.userDelete({ uid: 2 })

    assert.equal(await nodebb.db.get('invitation:uid:1:invited:a@example.com'), MIRROR)
    await lib.invites.reconcile()
    assert.deepEqual(await lib.invites.getPending(1), ['a@example.com'])
  })

  test('invitations pending before the check are mirrored again once, not revoked', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await addPending(nodebb, 1, 'old@example.com')

    await lib.invites.reconcile()

    assert.deepEqual(await lib.invites.getPending(1), ['old@example.com'])
    assert.equal(await nodebb.db.get('invitation:uid:1:invited:old@example.com'), MIRROR)

    await coreDelete(nodebb, 1, 'old@example.com')
    await lib.invites.reconcile()
    assert.deepEqual(await lib.invites.getPending(1), [])
  })

  test('uninviting forgets the mirror record', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.invite('a@example.com', 1)
    await lib.invites.uninvite('a@example.com', 1)

    assert.deepEqual(nodebb.db.objects.get('invitation:mirrors'), {})
  })
})

// #85: the admin approval queue creates the account in the admin's request, later.
describe('registrations queued for admin approval', () => {
  // Runs the two queue hooks as core's createOrQueue and addToApprovalQueue do, and returns
  // what core stores as the queue entry.
  const queue = async (lib, req, userData) => {
    const result = await lib.invites.registerShouldQueue({ req, userData, queue: true })
    const entry = { username: userData.username, email: userData.email }
    const { data } = await lib.invites.addToApprovalQueue({ data: entry, userData: { ...result.userData, ip: '::1' } })
    return data
  }
  // The admin accepting it: core's User.create(entry) in the admin's request.
  const admin = { uid: 9, req: { uid: 9, session: {} } }
  const loadQueue = async () => {
    const loaded = await loadReady()
    loaded.nodebb.addUser(9, { isAdmin: true })
    return loaded
  }

  test('a referral link is credited when the registration is accepted', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1, { userslug: 'alice' })
    const code = await lib.referrals.create(1, { maxUses: 1 })
    const req = { cookies: { [lib.invites.cookieName]: `alice/${code.code}` }, session: {} }

    const entry = await queue(lib, req, { username: 'new', email: 'new@example.com' })
    nodebb.addUser(2, { joindate: Date.now() })
    await createAccount(lib, 2, entry, admin)

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.equal(await lib.invites.getMax(1), 11)
    assert.equal((await lib.referrals.get(code.code)).uses, 1)
    // Logging in later doesn't credit it again.
    await lib.invites.loggedIn({ uid: 2, req })
    assert.equal(await lib.invites.getMax(1), 11)
  })

  test('an invitation link is accepted when the registration is accepted, whatever the email', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    const token = await lib.invites.getToken('friend@example.com', 1)
    const req = { cookies: {}, session: { [lib.invites.sessionKey]: token } }

    const entry = await queue(lib, req, { username: 'new', email: 'other@example.com' })
    nodebb.addUser(2)
    await createAccount(lib, 2, entry, admin)

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
    assert.deepEqual(await lib.invites.getPending(1), [])
  })

  test('an invitation withdrawn while the registration waited is not accepted', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    const token = await lib.invites.getToken('friend@example.com', 1)

    const entry = await queue(lib, { session: { [lib.invites.sessionKey]: token } }, { username: 'new', email: 'other@example.com' })
    await lib.invites.uninvite('friend@example.com', 1)
    nodebb.addUser(2)
    await createAccount(lib, 2, entry, admin)

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
  })

  test('the admin\'s own session is not used for a queued registration', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    const token = await lib.invites.getToken('friend@example.com', 1)

    const entry = await queue(lib, { cookies: { [lib.invites.cookieName]: 'nobody' }, session: {} }, { username: 'new', email: 'x@example.com' })
    nodebb.addUser(2)
    await createAccount(lib, 2, entry, { uid: 9, req: { session: { [lib.invites.sessionKey]: token } } })

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), {})
  })

  test('only the hash of the invitation link is kept with the queued registration', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    const token = await lib.invites.getToken('friend@example.com', 1)

    const entry = await queue(lib, { cookies: {}, session: { [lib.invites.sessionKey]: token } }, { username: 'new', email: 'other@example.com' })

    assert.equal(JSON.stringify(entry).includes(token), false)
  })

  test('a registration queued with the token itself, before only the hash was kept, still works', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    const token = await lib.invites.getToken('friend@example.com', 1)
    const entry = { username: 'new', email: 'other@example.com', userInvitations: JSON.stringify({ token }) }

    nodebb.addUser(2)
    await createAccount(lib, 2, entry, admin)

    assert.deepEqual(sortedSet(nodebb, ACCEPTED), { 2: 1 })
  })

  test('two queued registrations with the same link: the first one accepted gets the invitation', async () => {
    const { lib, nodebb } = await loadQueue()
    nodebb.addUser(1)
    await lib.invites.invite('friend@example.com', 1)
    const token = await lib.invites.getToken('friend@example.com', 1)
    const req = () => ({ cookies: {}, session: { [lib.invites.sessionKey]: token } })
    const first = await queue(lib, req(), { username: 'one', email: 'one@example.com' })
    const second = await queue(lib, req(), { username: 'two', email: 'two@example.com' })

    nodebb.addUser(2)
    nodebb.addUser(3)
    await Promise.all([createAccount(lib, 2, first, admin), createAccount(lib, 3, second, admin)])

    assert.equal(Object.keys(sortedSet(nodebb, ACCEPTED)).length, 1)
  })

  test('nothing is added to a registration without a link or cookie', async () => {
    const { lib } = await loadQueue()
    const entry = await queue(lib, { cookies: {}, session: {} }, { username: 'new', email: 'x@example.com' })
    assert.deepEqual(entry, { username: 'new', email: 'x@example.com' })
  })
})

// #90: deleting a user only touches that user's links.
describe('links of deleted users', () => {
  test('deleting a user forgets the links of their invitations, and only those', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2)
    await lib.invites.invite('a@example.com', 1)
    await lib.invites.invite('a@example.com', 2)
    await lib.invites.invite('b@example.com', 1)
    const mine = await lib.invites.getToken('b@example.com', 1)
    const theirs = await lib.invites.getToken('a@example.com', 2)
    // A token whose invitation is gone, left by an older version: not checked on delete.
    await nodebb.db.setObjectField('invitation:tokens', 'stale', '7:gone@example.com')

    await lib.invites.userDelete({ uid: 1 })

    assert.equal(await lib.invites.getTokenEmail(mine), null)
    assert.equal(await lib.invites.getTokenEmail(theirs), 'a@example.com')
    assert.equal(Object.keys(nodebb.db.objects.get('invitation:tokens')).length, 2)
    assert.equal('stale' in nodebb.db.objects.get('invitation:tokens'), true)

    // The startup clean-up removes it.
    await lib.invites.pruneTokens()
    assert.equal(Object.keys(nodebb.db.objects.get('invitation:tokens')).length, 1)
    assert.equal(await lib.invites.getTokenEmail(theirs), 'a@example.com')
  })
})
