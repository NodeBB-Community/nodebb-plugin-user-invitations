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
    assert.deepEqual(lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com'])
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
    assert.deepEqual(lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com', 'c@example.com'])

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
    assert.deepEqual(lib.settings.getAdminInvites(), ['b@example.com'])

    await lib.sockets.admin.uninviteAll(socket(1))
    assert.deepEqual(lib.settings.getAdminInvites(), [])
  })

  test('reinviteAll resends emails that are already invited (#39)', async () => {
    const { lib, nodebb } = await loadReady({ settings: { invitedUsers: ['a@example.com', 'b@example.com'] } })

    assert.deepEqual(await lib.sockets.admin.reinviteAll(socket(1)), { available: ['a@example.com', 'b@example.com'], failed: [] })
    assert.deepEqual(nodebb.emails.map(sent => sent.email), ['a@example.com', 'b@example.com'])
    assert.deepEqual(lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com'])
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
      failed: ['b@example.com'],
    })
    // The invitation stays pending, so it can be resent later.
    assert.deepEqual(lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com', 'c@example.com'])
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
    const { lib } = await loadReady()

    await assert.rejects(lib.sockets.admin.setInvites(socket(1), { uid: 0, invites: 5 }), /invalid-data/)
    await lib.sockets.admin.setInvites(socket(1), { uid: '7', invites: '5' })
    assert.equal(await lib.invites.getMax(7), 5)

    await assert.rejects(lib.sockets.admin.giveInvites(socket(1), { uid: 7, amount: 0 }), /invalid-data/)
    await assert.rejects(lib.sockets.admin.giveInvites(socket(1), { uid: 0, amount: 2 }), /invalid-data/)
    await lib.sockets.admin.giveInvites(socket(1), { uid: 7, amount: '2' })
    assert.equal(await lib.invites.getMax(7), 7)
  })
})
