// lib/settings.js

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

test('defaults', async () => {
  const { lib } = await loadReady()
  assert.equal(lib.settings.isRestricted(), false)
  assert.equal(lib.settings.getDefaultInvitations(), 10)
  assert.equal(lib.settings.getInviteGroup(), 'registered-users')
  assert.deepEqual(await lib.settings.getAdminInvites(), [])
})

test('isRestricted reads the ways the setting can be stored', async () => {
  for (const value of [1, '1', true, 'true', 'on']) {
    const { lib } = await loadReady({ settings: { restrictRegistration: value } })
    assert.equal(lib.settings.isRestricted(), true, JSON.stringify(value))
  }
  for (const value of [0, '0', false, 'false', '', null]) {
    const { lib } = await loadReady({ settings: { restrictRegistration: value } })
    assert.equal(lib.settings.isRestricted(), false, JSON.stringify(value))
  }
})

test('getDefaultInvitations falls back on a bad value', async () => {
  assert.equal((await loadReady({ settings: { defaultInvitations: '3' } })).lib.settings.getDefaultInvitations(), 3)
  assert.equal((await loadReady({ settings: { defaultInvitations: 0 } })).lib.settings.getDefaultInvitations(), 0)
  assert.equal((await loadReady({ settings: { defaultInvitations: -1 } })).lib.settings.getDefaultInvitations(), 10)
  assert.equal((await loadReady({ settings: { defaultInvitations: 'x' } })).lib.settings.getDefaultInvitations(), 10)
})

test('admin invites are stored lowercase and without duplicates', async () => {
  const { lib, nodebb } = await loadReady()
  await Promise.all(['A@example.com', 'a@example.com', 'b@example.com'].map((email, i) => lib.settings.addAdminInvite(email, i)))
  assert.deepEqual(await lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com'])
  assert.deepEqual(await nodebb.db.getSortedSetRange('invitation:admin', 0, -1), ['a@example.com', 'b@example.com'])
})

test('save stores and cleans the admin page settings', async () => {
  const { lib, nodebb } = await loadReady()
  await lib.settings.save({ restrictRegistration: 'on', inviteGroup: 'invited', defaultInvitations: '5' })
  assert.equal(lib.settings.isRestricted(), true)
  assert.equal(lib.settings.getInviteGroup(), 'invited')
  assert.equal(lib.settings.getDefaultInvitations(), 5)
  assert.deepEqual(await nodebb.db.getObject('settings:userinvitations'), {
    restrictRegistration: 1, magicLogin: 0, inviteGroup: 'invited', defaultInvitations: 5, emailSubject: ''
  })

  await lib.settings.save({ restrictRegistration: false, inviteGroup: '', defaultInvitations: 'nope' })
  assert.equal(lib.settings.isRestricted(), false)
  assert.equal(lib.settings.getInviteGroup(), 'registered-users')
  assert.equal(lib.settings.getDefaultInvitations(), 10)
})

test('save stores the email subject, trimmed, and empty when not given', async () => {
  const { lib } = await loadReady()
  assert.equal(lib.settings.getEmailSubject(), '')

  await lib.settings.save({ emailSubject: '  Join {site_title}  ' })
  assert.equal(lib.settings.getEmailSubject(), 'Join {site_title}')

  await lib.settings.save({})
  assert.equal(lib.settings.getEmailSubject(), '')
})

test('settings saved by version 0.7.0 are moved once', async () => {
  const oldSettings = JSON.stringify({
    defaultInvitations: 7,
    restrictRegistration: true,
    inviteGroup: 'invited',
    invitedUsers: ['B@example.com', 'a@example.com']
  })
  const { lib, nodebb } = await loadReady({ oldSettings })
  assert.equal(lib.settings.isRestricted(), true)
  assert.equal(lib.settings.getDefaultInvitations(), 7)
  assert.equal(lib.settings.getInviteGroup(), 'invited')
  assert.equal(lib.settings.getEmailLimit(), 20)
  assert.deepEqual(await lib.settings.getAdminInvites(), ['b@example.com', 'a@example.com'])

  // A restart keeps what changed since.
  await lib.settings.save({ restrictRegistration: false, defaultInvitations: 3 })
  await lib.settings.removeAdminInvite('a@example.com')
  await lib.settings.load()
  assert.equal(lib.settings.isRestricted(), false)
  assert.equal(lib.settings.getDefaultInvitations(), 3)
  assert.deepEqual(await lib.settings.getAdminInvites(), ['b@example.com'])
  assert.equal(nodebb.logs.info.filter(message => message.includes('Moved the settings')).length, 1)
})

test('unreadable old settings are reported and don\'t stop the plugin', async () => {
  const { lib, nodebb } = await loadReady({ oldSettings: '{broken' })
  assert.equal(lib.settings.getDefaultInvitations(), 10)
  assert.equal(nodebb.logs.error.length, 1)
})

test('settings saved by another process are picked up', async () => {
  const { lib, nodebb } = await loadReady()
  await nodebb.modules['./src/meta'].settings.set('userinvitations', { magicLogin: 1 }, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(lib.settings.isMagicLoginEnabled(), true)
})
