// lib/magic-login.js: logging in with an email link.

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

const fakeRes = () => {
  const res = {}
  res.redirect = (status, url) => { res.status = status; res.redirected = url }
  return res
}
// The link is sent in the background.
const settle = () => new Promise(resolve => setImmediate(resolve))

async function ask (lib, ip, email) {
  const res = fakeRes()
  await lib.magicLogin.request({ ip, body: { email } }, res, () => { throw new Error('next() called') })
  await settle()
  return res
}

// #105: one IP address could have a login link emailed to every member.
test('one IP address can only ask for so many login links, with the same answer either way', async () => {
  const { lib, nodebb } = await loadReady({ settings: { magicLogin: 1 } })
  const limit = lib.magicLogin.IP_LIMIT
  for (let uid = 1; uid <= limit + 2; uid += 1) nodebb.addUser(uid, { email: `u${uid}@example.com` })

  const answers = []
  for (let uid = 1; uid <= limit + 2; uid += 1) answers.push((await ask(lib, '203.0.113.5', `u${uid}@example.com`)).redirected)

  assert.equal(nodebb.emails.length, limit)
  assert.equal(new Set(answers).size, 1)

  // Another address is not affected.
  await ask(lib, '198.51.100.7', `u${limit + 1}@example.com`)
  assert.equal(nodebb.emails.length, limit + 1)
  assert.deepEqual(nodebb.emails.map(sent => sent.template), Array(limit + 1).fill('user-invitations-login'))
})

test('the per-IP count does not keep the address itself', async () => {
  const { lib, nodebb } = await loadReady({ settings: { magicLogin: 1 } })
  await ask(lib, '203.0.113.5', 'nobody@example.com')

  const keys = [...nodebb.db.objects.keys()].filter(key => key.startsWith('invitation:login-requests:'))
  assert.equal(keys.length, 1)
  assert.doesNotMatch(keys[0], /203\.0\.113\.5/)
})

// Requests for one account from many addresses at the same moment were all let through by a
// check made before any of them was recorded.
test('requests for one account at the same moment send one link', async () => {
  const { lib, nodebb } = await loadReady({ settings: { magicLogin: 1 } })
  nodebb.addUser(1, { email: 'member@example.com' })

  await Promise.all(['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.4'].map(ip => ask(lib, ip, 'member@example.com')))

  assert.equal(nodebb.emails.length, 1)
})

test('IPv6 addresses count by their /64 network, IPv4 written as IPv6 as itself', async () => {
  const { lib, nodebb } = await loadReady({ settings: { magicLogin: 1 } })
  const { ipRange, IP_LIMIT } = lib.magicLogin
  assert.equal(ipRange('2001:db8:1:2:aaaa::1'), ipRange('2001:db8:1:2:ffff:ffff:ffff:ffff'))
  assert.equal(ipRange('2001:db8:1:2::1'), '2001:db8:1:2::/64')
  assert.equal(ipRange('2001:0db8:0001:0002::'), '2001:db8:1:2::/64')
  assert.equal(ipRange('fe80::1%eth0'), 'fe80:0:0:0::/64')
  assert.equal(ipRange('::'), '0:0:0:0::/64')
  assert.equal(ipRange('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64')
  assert.notEqual(ipRange('2001:db8:1:2::1'), ipRange('2001:db8:1:3::1'))
  assert.equal(ipRange('::ffff:198.51.100.7'), '198.51.100.7')
  assert.equal(ipRange('198.51.100.7'), '198.51.100.7')

  for (let uid = 1; uid <= IP_LIMIT + 1; uid += 1) nodebb.addUser(uid, { email: `u${uid}@example.com` })
  for (let uid = 1; uid <= IP_LIMIT + 1; uid += 1) await ask(lib, `2001:db8:1:2::${uid.toString(16)}`, `u${uid}@example.com`)
  assert.equal(nodebb.emails.length, IP_LIMIT)
})

test('the confirm page names the account the link logs in to', async () => {
  const { lib, nodebb } = await loadReady({ settings: { magicLogin: 1 } })
  nodebb.addUser(1, { email: 'member@example.com', username: 'member' })
  await ask(lib, '203.0.113.5', 'member@example.com')
  const token = nodebb.emails[0].params.loginLink.split('/').pop()

  const res = { render: (template, data) => { res.data = data } }
  await lib.magicLogin.renderConfirm({ params: { token } }, res, () => { throw new Error('next() called') })

  assert.equal(res.data.confirm, true)
  assert.equal(res.data.username, 'member')
})
