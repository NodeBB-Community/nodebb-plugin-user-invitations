// lib/controllers.js

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

// A request from an administrator, uid 900.
function admin (nodebb) {
  nodebb.addUser(900, { isAdmin: true })
  return { uid: 900 }
}

const fakeRes = () => {
  const res = { cookies: [] }
  res.render = (template, data) => { res.template = template; res.data = data }
  res.cookie = (name, value, options) => res.cookies.push({ name, value, options })
  return res
}

test('the referral link sets a cookie for guests and sends them to register', async () => {
  const { lib } = await loadReady()
  const res = fakeRes()

  await lib.controllers.referral({ loggedIn: false, params: { userslug: 'alice' } }, res)

  assert.equal(res.redirected, '/register')
  assert.equal(res.cookies.length, 1)
  assert.equal(res.cookies[0].name, lib.invites.cookieName)
  assert.equal(res.cookies[0].value, 'alice')
  assert.equal(res.cookies[0].options.httpOnly, true)
  assert.equal(res.cookies[0].options.secure, false)
})

test('the referral link sends logged-in users home without a cookie', async () => {
  const { lib } = await loadReady()
  const res = fakeRes()

  await lib.controllers.referral({ loggedIn: true, params: { userslug: 'alice' } }, res)

  assert.equal(res.redirected, '/')
  assert.deepEqual(res.cookies, [])
})

test('the admin page lists groups and admin invitations', async () => {
  const { lib, nodebb } = await loadReady({ settings: { invitedUsers: ['a@example.com'], inviteGroup: 'invited' } })
  nodebb.addGroup('invited')
  nodebb.addGroup('Global Moderators', { system: 1 })
  const res = fakeRes()

  await lib.controllers.renderAdmin(admin(nodebb), res)

  assert.equal(res.template, 'admin/plugins/user-invitations')
  // System groups other than registered-users can't be the invite group (#87).
  assert.deepEqual(res.data.groups.map(g => `${g.name}${g.selected ? '*' : ''}`), ['registered-users', 'invited*'])
  assert.deepEqual(res.data.invitesPending, [{ email: 'a@example.com', group: '', groupName: '' }])
  assert.equal(res.data.defaultInvitations, 10)
  assert.equal(res.data.emailSubject, '')
  assert.deepEqual(res.data.invitesAccepted, [])
})

test('the admin page lists accepted invitations', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(1, { userslug: 'alice' })
  nodebb.addUser(2, { userslug: 'bob' })
  await nodebb.db.sortedSetAdd('user:invitedby', 1, 2)
  const res = fakeRes()

  await lib.controllers.renderAdmin(admin(nodebb), res)

  assert.equal(res.data.invitesAccepted.length, 1)
  assert.equal(res.data.invitesAccepted[0].userslug, 'bob')
  assert.equal(res.data.invitesAccepted[0].inviter.userslug, 'alice')
  assert.equal(res.data.invitesAccepted[0].invitedByAdmin, false)
})

test('the admin page escapes the email subject for its raw input value', async () => {
  const { lib, nodebb } = await loadReady({ settings: { emailSubject: '"Hi" <b> [[invite:title]]' } })
  const res = fakeRes()
  await lib.controllers.renderAdmin(admin(nodebb), res)

  assert.equal(res.data.emailSubject, '&quot;Hi&quot; &lt;b&gt; &lsqb;&lsqb;invite:title&rsqb;&rsqb;')
})

test('the admin page shows referral statistics per inviter', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(1, { userslug: 'alice' })
  await lib.invites.invite('friend@example.com', 1)
  const res = fakeRes()

  await lib.controllers.renderAdmin(admin(nodebb), res)

  assert.deepEqual(res.data.referralStats.map(row => [row.userslug, row.pending, row.accepted]), [['alice', 1, 0]])
  assert.equal(res.data.referralTotals.pending, 1)
})

test('the account page shows pending emails only to the user and admins', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(1, { userslug: 'alice' })
  nodebb.addUser(2, { userslug: 'bob' })
  nodebb.addUser(3, { userslug: 'admin', isAdmin: true })
  await lib.invites.invite('friend@example.com', 1)

  const render = async (callerUid) => {
    const res = fakeRes()
    await lib.controllers.renderAccount({ params: { userslug: 'alice' }, uid: callerUid, query: {} }, res, () => {})
    return res
  }

  const self = await render(1)
  assert.equal(self.template, 'account/invitations')
  assert.deepEqual(self.data.invitesPending, [{ email: 'friend@example.com', group: '', groupName: '' }])
  assert.equal(self.data.numInvitesPending, 1)
  assert.equal(self.data.invitesAvailable, 9)
  assert.equal(self.data.reflink, 'http://forum.test/ref/alice')

  const other = await render(2)
  assert.deepEqual(other.data.invitesPending, [])
  assert.equal(other.data.numInvitesPending, 1)

  const admin = await render(3)
  assert.equal(admin.data.isInviteAdmin, true)
  assert.deepEqual(admin.data.invitesPending, [{ email: 'friend@example.com', group: '', groupName: '' }])
})

test('the account page for an unknown user falls through to a 404', async () => {
  const { lib } = await loadReady()
  let nextCalled = false
  await lib.controllers.renderAccount({ params: { userslug: 'nobody' }, uid: 1, query: {} }, fakeRes(), () => { nextCalled = true })
  assert.equal(nextCalled, true)
})

test('the admin page shows accepted invitations a page at a time (#90)', async () => {
  const { lib, nodebb } = await loadReady()
  lib.controllers.PER_PAGE = 2
  nodebb.addUser(1, { userslug: 'alice' })
  for (const uid of [2, 3, 4, 5, 6]) {
    nodebb.addUser(uid, { joindate: Date.now() - uid * 1000 })
    await nodebb.db.sortedSetAdd('user:invitedby', 1, uid)
  }
  const res = fakeRes()

  await lib.controllers.renderAdmin({ ...admin(nodebb), query: { acceptedPage: '2' } }, res)

  assert.deepEqual(res.data.invitesAccepted.map(u => u.uid), [4, 5])
  assert.deepEqual(res.data.acceptedPager, {
    show: true,
    page: 2,
    pageCount: 3,
    prev: '/admin/plugins/user-invitations',
    next: '/admin/plugins/user-invitations?acceptedPage=3'
  })
  assert.equal(res.data.statsPager.show, false)
  assert.equal(res.data.referralTotals.accepted, 5)
})

test('only administrators can see the admin page, not other users with admin:settings (#106)', async () => {
  const { lib, nodebb } = await loadReady({ settings: { invitedUsers: ['a@example.com'] } })
  nodebb.addUser(5)
  const res = fakeRes()

  await lib.controllers.renderAdmin({ uid: 5 }, res)

  assert.equal(res.notAllowed, true)
  assert.equal(res.data, undefined)
})

test('the referral cookie is secure on an https forum (#106)', async () => {
  const { lib } = await loadReady({ config: { url: 'https://forum.test', secure: true } })
  const res = fakeRes()

  await lib.controllers.referral({ loggedIn: false, params: { userslug: 'alice' }, session: {} }, res)

  assert.equal(res.cookies[0].options.secure, true)
})
