// lib/sockets.js

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady, socket } = require('./helpers/nodebb')

describe('user sockets', () => {
  test('send needs a logged-in user and a list of emails', async () => {
    const { lib } = await loadReady()
    await assert.rejects(lib.sockets.user.send(socket(0), { emails: ['a@example.com'] }), /not-logged-in/)
    await assert.rejects(lib.sockets.user.send(socket(1), {}), /invalid-data/)
    await assert.rejects(lib.sockets.user.send(socket(1), { emails: [] }), /invalid-data/)
  })

  test('send invites the available emails', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)

    const result = await lib.sockets.user.send(socket(1), { emails: ['a@example.com', 'bad'] })

    assert.deepEqual(result, { available: ['a@example.com'], unavailable: [], registered: [], error: ['bad'], failed: [] })
    assert.deepEqual(await lib.invites.getPending(1), ['a@example.com'])
    assert.equal(nodebb.emails.length, 1)
  })

  test('send reports emails the mail server refused, and keeps them pending', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.emailError = new Error('421 throttled')

    const result = await lib.sockets.user.send(socket(1), { emails: ['a@example.com'] })

    assert.deepEqual(result, { available: [], unavailable: [], registered: [], error: [], failed: ['a@example.com'] })
    assert.deepEqual(await lib.invites.getPending(1), ['a@example.com'])
    await assert.rejects(lib.sockets.user.reinvite(socket(1), { email: 'a@example.com' }), /invite:email-failed/)
  })

  test('send refuses more emails than the user has invitations', async () => {
    const { lib, nodebb } = await loadReady({ settings: { defaultInvitations: 1 } })
    nodebb.addUser(1)

    await assert.rejects(
      lib.sockets.user.send(socket(1), { emails: ['a@example.com', 'b@example.com'] }),
      /not-enough-invites/
    )
    assert.deepEqual(await lib.invites.getPending(1), [])
  })

  test('reinvite and uninvite only work on the user\'s own invitations', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2)
    await lib.invites.invite('mine@example.com', 1)
    await lib.invites.invite('theirs@example.com', 2)
    nodebb.emails.length = 0

    await assert.rejects(lib.sockets.user.reinvite(socket(1), { email: 'theirs@example.com' }), /not-your-invite/)
    await assert.rejects(lib.sockets.user.uninvite(socket(1), { email: 'theirs@example.com' }), /not-your-invite/)
    await assert.rejects(lib.sockets.user.reinvite(socket(0), { email: 'mine@example.com' }), /not-logged-in/)
    await assert.rejects(lib.sockets.user.reinvite(socket(1), {}), /invalid-data/)

    assert.deepEqual(await lib.sockets.user.reinvite(socket(1), { email: 'Mine@example.com' }), { available: ['mine@example.com'] })
    assert.equal(nodebb.emails.length, 1)
    await assert.rejects(lib.sockets.user.reinvite(socket(1), { email: 'mine@example.com' }), /resend-cooldown/)

    await lib.sockets.user.uninvite(socket(1), { email: 'mine@example.com' })
    assert.equal(await lib.invites.isInvited('mine@example.com'), false)
    assert.equal(await lib.invites.isInvited('theirs@example.com'), true)
  })
})

describe('admin sockets', () => {
  test('send invites as the admin', async () => {
    const { lib } = await loadReady()
    await assert.rejects(lib.sockets.admin.send(socket(1), {}), /invalid-data/)

    const result = await lib.sockets.admin.send(socket(1), { emails: ['a@example.com', 'b@example.com'] })

    assert.deepEqual(result.available, ['a@example.com', 'b@example.com'])
    assert.deepEqual(await lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com'])
  })

  test('send reports emails the mail server refused, and keeps them pending', async () => {
    const { lib, nodebb } = await loadReady()
    let n = 0
    const { sendToEmail } = nodebb.modules['./src/emailer']
    nodebb.modules['./src/emailer'].sendToEmail = async (...args) => {
      if (++n === 2) throw new Error('421 throttled')
      return sendToEmail(...args)
    }

    const result = await lib.sockets.admin.send(socket(1), { emails: ['a@example.com', 'b@example.com', 'c@example.com'] })

    assert.deepEqual(result.available, ['a@example.com', 'c@example.com'])
    assert.deepEqual(result.failed, ['b@example.com'])
    assert.deepEqual(await lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com', 'c@example.com'])

    nodebb.emailError = new Error('421 throttled')
    await assert.rejects(lib.sockets.admin.reinvite(socket(1), { email: 'b@example.com' }), /invite:email-failed/)
  })

  test('reinvite, reinviteAll, uninvite and uninviteAll', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.sockets.admin.send(socket(1), { emails: ['a@example.com', 'b@example.com'] })
    nodebb.emails.length = 0

    await assert.rejects(lib.sockets.admin.reinvite(socket(1), { email: 'c@example.com' }), /invalid-data/)
    await lib.sockets.admin.reinvite(socket(1), { email: 'a@example.com' })
    assert.equal(nodebb.emails.length, 1)

    assert.deepEqual(await lib.sockets.admin.reinviteAll(socket(1)), { available: ['a@example.com', 'b@example.com'], failed: [] })
    assert.equal(nodebb.emails.length, 3)

    await lib.sockets.admin.uninvite(socket(1), { email: 'a@example.com' })
    assert.deepEqual(await lib.settings.getAdminInvites(), ['b@example.com'])

    await lib.sockets.admin.uninviteAll(socket(1))
    assert.deepEqual(await lib.settings.getAdminInvites(), [])
  })

  test('reinviteAll resends emails that are already invited (#39)', async () => {
    const { lib, nodebb } = await loadReady({ settings: { invitedUsers: ['a@example.com', 'b@example.com'] } })

    assert.deepEqual(await lib.sockets.admin.reinviteAll(socket(1)), { available: ['a@example.com', 'b@example.com'], failed: [] })
    assert.deepEqual(nodebb.emails.map(sent => sent.email), ['a@example.com', 'b@example.com'])
    assert.deepEqual(await lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com'])
  })

  test('reinviteAll reports the emails the mail server refused (#88)', async () => {
    const { lib, nodebb } = await loadReady({ settings: { invitedUsers: ['a@example.com', 'b@example.com', 'c@example.com'] } })
    const send = nodebb.modules['./src/emailer'].sendToEmail
    nodebb.modules['./src/emailer'].sendToEmail = async (template, email, ...rest) => {
      if (email === 'b@example.com') throw new Error('throttled')
      return send(template, email, ...rest)
    }

    assert.deepEqual(await lib.sockets.admin.reinviteAll(socket(1)), {
      available: ['a@example.com', 'c@example.com'],
      failed: ['b@example.com']
    })
    // The invitation stays pending, so it can be resent later.
    assert.deepEqual(await lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com', 'c@example.com'])
  })

  test('reinviteAll with no pending invitations says so', async () => {
    const { lib, nodebb } = await loadReady()

    await assert.rejects(lib.sockets.admin.reinviteAll(socket(1)), /no-pending-invites/)
    assert.equal(nodebb.emails.length, 0)
  })

  test('saveSettings', async () => {
    const { lib, nodebb } = await loadReady()
    await assert.rejects(lib.sockets.admin.saveSettings(socket(1)), /invalid-data/)
    await assert.rejects(lib.sockets.admin.saveSettings(socket(1), { inviteGroup: 'g' }), /invalid-group/)
    await assert.rejects(lib.sockets.admin.saveSettings(socket(1), { inviteGroup: 'administrators' }), /invalid-group/)
    nodebb.addGroup('g')
    await lib.sockets.admin.saveSettings(socket(1), { restrictRegistration: true, inviteGroup: 'g', defaultInvitations: 2 })
    assert.equal(lib.settings.isRestricted(), true)
    assert.equal(lib.settings.getInviteGroup(), 'g')
    await lib.sockets.admin.saveSettings(socket(1), { inviteGroup: '' })
    assert.equal(lib.settings.getInviteGroup(), 'registered-users')
  })

  test('setInvites and giveInvites change a user\'s maximum', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(7)

    await assert.rejects(lib.sockets.admin.setInvites(socket(1), { uid: 0, invites: 5 }), /invalid-data/)
    await lib.sockets.admin.setInvites(socket(1), { uid: '7', invites: '5' })
    assert.equal(await lib.invites.getMax(7), 5)

    await assert.rejects(lib.sockets.admin.giveInvites(socket(1), { uid: 7, amount: 0 }), /invalid-data/)
    await assert.rejects(lib.sockets.admin.giveInvites(socket(1), { uid: 0, amount: 2 }), /invalid-data/)
    await lib.sockets.admin.giveInvites(socket(1), { uid: 7, amount: '2' })
    assert.equal(await lib.invites.getMax(7), 7)
  })
})

// #83: sending and taking back invitations over and over emailed without limit.
describe('invitation email limit', () => {
  const emails = (n, prefix = 'a') => Array.from({ length: n }, (_, i) => `${prefix}${i}@example.com`)

  test('uninviting does not give emails back', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailLimit: 3 } })
    nodebb.addUser(1)

    await lib.sockets.user.send(socket(1), { emails: emails(3) })
    for (const email of emails(3)) await lib.sockets.user.uninvite(socket(1), { email })

    await assert.rejects(lib.sockets.user.send(socket(1), { emails: emails(1, 'b') }), /invite:email-limit, 3/)
    assert.deepEqual(await lib.invites.getPending(1), [])
    assert.equal(nodebb.emails.length, 3)
  })

  test('resends count, and emails older than 24 hours do not', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailLimit: 2 } })
    nodebb.addUser(1)
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'] })
    await lib.sockets.user.reinvite(socket(1), { email: 'a@example.com' })

    await nodebb.db.setObjectField('user:1', 'user-reinvite-cooldown', 0)
    await assert.rejects(lib.sockets.user.reinvite(socket(1), { email: 'a@example.com' }), /email-limit/)

    // A day later.
    for (const [value] of nodebb.db.sortedSets.get('invitation:emails:1')) {
      nodebb.db.sortedSets.get('invitation:emails:1').set(value, Date.now() - 25 * 60 * 60 * 1000)
    }
    assert.equal(await lib.invites.getEmailsLeft(1), 2)
    await lib.sockets.user.reinvite(socket(1), { email: 'a@example.com' })
  })

  test('the limit is checked before anything is sent', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailLimit: 2 } })
    nodebb.addUser(1)

    await assert.rejects(lib.sockets.user.send(socket(1), { emails: emails(3) }), /email-limit/)
    assert.equal(nodebb.emails.length, 0)
    assert.equal(await lib.invites.getEmailsLeft(1), 2)
  })

  // Send says which emails belong to an account. Without counting those, a member with no
  // invitations left could ask about one email at a time, for free and without limit: "not enough
  // invitations" meant no account, an answer meant one.
  test('emails that belong to an account count against both limits', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailLimit: 3, defaultInvitations: 2 } })
    nodebb.addUser(1)
    nodebb.addUser(2, { email: 'member@example.com', 'email:confirmed': 1 })

    const result = await lib.sockets.user.send(socket(1), { emails: ['member@example.com'] })
    assert.deepEqual(result.registered, ['member@example.com'])
    assert.equal(nodebb.emails.length, 0)
    assert.equal(await lib.invites.getEmailsLeft(1), 2)

    // With no invitations left, the answer is the same whether or not the email has an account.
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com', 'b@example.com'] })
    await assert.rejects(lib.sockets.user.send(socket(1), { emails: ['member@example.com'] }), /not-enough-invites/)
    await assert.rejects(lib.sockets.user.send(socket(1), { emails: ['c@example.com'] }), /not-enough-invites/)

    // Once the day's emails are used up, the same again.
    await lib.sockets.user.uninvite(socket(1), { email: 'a@example.com' })
    await assert.rejects(lib.sockets.user.send(socket(1), { emails: ['member@example.com'] }), /email-limit/)
    await assert.rejects(lib.sockets.user.send(socket(1), { emails: ['c@example.com'] }), /email-limit/)
  })

  test('administrators and a limit of 0 have no limit', async () => {
    const { lib, nodebb } = await loadReady({ settings: { emailLimit: 1, defaultInvitations: 5 } })
    nodebb.addUser(1, { isAdmin: true })
    await lib.sockets.user.send(socket(1), { emails: emails(3) })
    assert.equal(nodebb.emails.length, 3)

    const other = await loadReady({ settings: { emailLimit: 0, defaultInvitations: 5 } })
    other.nodebb.addUser(2)
    await other.lib.sockets.user.send(socket(2), { emails: emails(5) })
    assert.equal(other.nodebb.emails.length, 5)
  })

  test('two sends at once can\'t both pass the limits', async () => {
    const { lib, nodebb } = await loadReady({ settings: { defaultInvitations: 1 } })
    nodebb.addUser(1)

    const results = await Promise.allSettled([
      lib.sockets.user.send(socket(1), { emails: ['a@example.com'] }),
      lib.sockets.user.send(socket(1), { emails: ['b@example.com'] })
    ])

    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected'])
    assert.equal((await lib.invites.getPending(1)).length, 1)
    // The lock is released afterwards. Those of version 0.8.0 and older are removed at startup.
    assert.equal(await nodebb.db.exists('invitation:sending:1'), false)
    await nodebb.db.setObject('locks', { 'user-invitations:send:1': 1, other: 1 })
    await lib.invites.clearOldSendLocks()
    assert.deepEqual(nodebb.db.objects.get('locks'), { other: 1 })
  })

  test('the limit is an ACP setting', async () => {
    const { lib } = await loadReady()
    assert.equal(lib.settings.getEmailLimit(), 20)
    await lib.settings.save({ emailLimit: '5' })
    assert.equal(lib.settings.getEmailLimit(), 5)
    await lib.settings.save({ emailLimit: '-1' })
    assert.equal(lib.settings.getEmailLimit(), 20)
  })
})

// #106: a send is refused before any lookup if it lists too many emails.
test('send refuses an overly long list of emails up front', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(1)
  const many = n => Array.from({ length: n }, (_, i) => `x${i}@example.com`)

  await assert.rejects(lib.sockets.user.send(socket(1), { emails: many(lib.sockets.MAX_USER_EMAILS + 1) }), /too-many-emails/)
  await assert.rejects(lib.sockets.admin.send(socket(9), { emails: many(lib.sockets.MAX_ADMIN_EMAILS + 1) }), /too-many-emails/)
  assert.equal(nodebb.emails.length, 0)
})
