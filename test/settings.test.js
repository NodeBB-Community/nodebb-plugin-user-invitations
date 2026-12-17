// lib/settings.js

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

test('defaults', async () => {
  const { lib } = await loadReady()
  assert.equal(lib.settings.isRestricted(), false)
  assert.equal(lib.settings.getDefaultInvitations(), 10)
  assert.equal(lib.settings.getInviteGroup(), 'registered-users')
  assert.deepEqual(lib.settings.getAdminInvites(), [])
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
  await lib.settings.setAdminInvites(['A@example.com', 'a@example.com', 'b@example.com'])
  assert.deepEqual(lib.settings.getAdminInvites(), ['a@example.com', 'b@example.com'])
  assert.deepEqual(nodebb.settings.invitedUsers, ['a@example.com', 'b@example.com'])
})

test('save stores and cleans the admin page settings', async () => {
  const { lib, nodebb } = await loadReady()
  await lib.settings.save({ restrictRegistration: 'on', inviteGroup: 'invited', defaultInvitations: '5' })
  assert.equal(lib.settings.isRestricted(), true)
  assert.equal(lib.settings.getInviteGroup(), 'invited')
  assert.equal(lib.settings.getDefaultInvitations(), 5)
  assert.equal(nodebb.persistCount, 1)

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
