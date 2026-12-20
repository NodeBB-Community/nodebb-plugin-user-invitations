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
