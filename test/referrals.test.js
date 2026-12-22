// lib/referrals.js: referral codes, /ref/<userslug>/<code>.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { fakeSession, loadReady, socket } = require('./helpers/nodebb')

const ACCEPTED = 'user:invitedby'

function fakeRes () {
  const res = { cookies: [] }
  res.status = (code) => { res.statusCode = code; return res }
  res.render = (template, data) => { res.template = template; res.data = data }
  res.cookie = (name, value, options) => res.cookies.push({ name, value, options })
  return res
}

async function setup (options) {
  const loaded = await loadReady(options)
  loaded.nodebb.addUser(1, { userslug: 'alice' })
  loaded.nodebb.addUser(2, { userslug: 'bob' })
  return loaded
}

describe('referral codes', () => {
  test('create checks its options and stores the code', async () => {
    const { lib } = await setup()

    await assert.rejects(lib.referrals.create(0, {}), /not-logged-in/)
    await assert.rejects(lib.referrals.create(1, { expires: 123 }), /invalid-data/)
    await assert.rejects(lib.referrals.create(1, { maxUses: -1 }), /invalid-data/)

    const before = Date.now()
    const data = await lib.referrals.create(1, { expires: '3600', maxUses: '5' })
    assert.match(data.code, /^[A-Za-z0-9_-]{8}$/)
    assert.equal(data.maxUses, 5)
    assert.ok(data.expires >= before + 3600 * 1000)

    const [listed] = await lib.referrals.list(1, 'alice')
    assert.equal(listed.code, data.code)
    assert.equal(listed.link, `http://forum.test/ref/alice/${data.code}`)
    assert.equal(listed.uses, 0)
    assert.equal(listed.usable, true)
  })

  test('a user can only have so many codes', async () => {
    const { lib } = await setup()
    for (let i = 0; i < 50; i += 1) await lib.referrals.create(1)
    await assert.rejects(lib.referrals.create(1), /too-many-codes/)
  })

  test('resolve only accepts a usable code that belongs to the user in the link', async () => {
    const { lib, nodebb } = await setup()
    const { code } = await lib.referrals.create(1, { maxUses: 1 })
    const expired = await lib.referrals.create(1)
    nodebb.db.objects.get(`invitation:code:${expired.code}`).expires = Date.now() - 1

    assert.equal((await lib.referrals.resolve('alice', code)).uid, 1)
    assert.equal(await lib.referrals.resolve('bob', code), null)
    assert.equal(await lib.referrals.resolve('alice', expired.code), null)
    assert.equal(await lib.referrals.resolve('alice', 'nope'), null)
    assert.equal(await lib.referrals.resolve('alice', '../bad'), null)

    await lib.referrals.incrementUses(code)
    assert.equal(await lib.referrals.resolve('alice', code), null, 'used up')
  })
})

describe('/ref/:userslug/:code', () => {
  test('a usable code sets the cookie, lasting no longer than the code', async () => {
    const { lib } = await setup()
    const { code } = await lib.referrals.create(1, { expires: 1800 })
    const res = fakeRes()

    const req = { loggedIn: false, params: { userslug: 'alice', code }, session: fakeSession() }
    await lib.controllers.referral(req, res)

    assert.equal(res.redirected, '/register')
    assert.equal(res.cookies[0].value, `alice/${code}/1`)
    // Also kept in the session, where the check on new accounts (SSO included) reads it.
    assert.equal(req.session[lib.invites.referralSessionKey], `alice/${code}/1`)
    assert.ok(res.cookies[0].options.maxAge <= 1800 * 1000)
  })

  test('a bad code shows an error and sets no cookie', async () => {
    const { lib } = await setup()
    const res = fakeRes()

    await lib.controllers.referral({ loggedIn: false, params: { userslug: 'alice', code: 'nope' } }, res)

    assert.equal(res.statusCode, 400)
    assert.equal(res.data.error, '[[invite:invalid-code]]')
    assert.deepEqual(res.cookies, [])
  })
})

describe('restricted registration with a code', () => {
  const restricted = { settings: { restrictRegistration: 1 } }

  test('filter:register.check lets a usable code through, but not the plain link', async () => {
    const { lib } = await setup(restricted)
    const { code } = await lib.referrals.create(1)
    const check = cookie => lib.invites.registerCheck({
      req: { cookies: { [lib.invites.cookieName]: cookie } },
      userData: { email: 'stranger@example.com' }
    })

    await check(`alice/${code}`)
    await assert.rejects(check('alice'), /email-not-invited/)
    await assert.rejects(check(`bob/${code}`), /email-not-invited/)
  })

  test('the email step lets a usable code through', async () => {
    const { lib } = await setup(restricted)
    const { code } = await lib.referrals.create(1)

    // Stands in for NodeBB's email interstitial, which fires filter:user.saveEmail without the request.
    const emailStep = async () => {
      const result = await lib.invites.saveEmail({ registration: true, email: 'stranger@example.com', allowed: true })
      return result.allowed
    }
    const run = async (cookie) => {
      const data = await lib.index.registerInterstitial({
        req: { uid: 0, cookies: cookie ? { [lib.invites.cookieName]: cookie } : {} },
        userData: {},
        interstitials: [{ callback: emailStep }]
      })
      return data.interstitials[0].callback({}, {})
    }

    assert.equal(await run(`alice/${code}`), true)
    assert.equal(await run('alice'), false)
    assert.equal(await run(null), false)
  })
})

describe('crediting a code', () => {
  test('the first login counts a use of the code', async () => {
    const { lib, nodebb } = await setup()
    const { code } = await lib.referrals.create(1)
    nodebb.addUser(3, { joindate: Date.now() })

    await lib.invites.loggedIn({ uid: 3, req: { cookies: { [lib.invites.cookieName]: `alice/${code}` } } })

    assert.equal((await lib.referrals.get(code)).uses, 1)
    assert.equal(Object.fromEntries(nodebb.db.sortedSets.get(ACCEPTED))[3], 1)
  })

  test('a code in a link of another user is not counted', async () => {
    const { lib, nodebb } = await setup()
    const { code } = await lib.referrals.create(1)
    nodebb.addUser(3, { joindate: Date.now() })

    await lib.invites.loggedIn({ uid: 3, req: { cookies: { [lib.invites.cookieName]: `bob/${code}` } } })

    assert.equal((await lib.referrals.get(code)).uses, 0)
  })

  test('deleting a user deletes their codes', async () => {
    const { lib } = await setup()
    const { code } = await lib.referrals.create(1)

    await lib.invites.userDelete({ uid: 1 })

    assert.equal(await lib.referrals.get(code), null)
    assert.deepEqual(await lib.referrals.list(1, 'alice'), [])
  })
})

describe('referral code sockets', () => {
  test('only the owner or an admin can delete a code', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(9, { isAdmin: true })
    const { sockets } = lib

    await assert.rejects(sockets.user.createCode(socket(0), {}), /not-logged-in/)
    const first = await sockets.user.createCode(socket(1), { maxUses: 1 })
    const second = await sockets.user.createCode(socket(1), {})

    await assert.rejects(sockets.user.deleteCode(socket(2), { code: first.code }), /no-privileges/)
    await sockets.user.deleteCode(socket(1), { code: first.code })
    await sockets.user.deleteCode(socket(9), { code: second.code })
    await assert.rejects(sockets.user.deleteCode(socket(1), { code: first.code }), /invalid-data/)

    assert.deepEqual(await lib.referrals.list(1, 'alice'), [])
  })

  test('the account page lists codes only for the user and admins', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(9, { isAdmin: true })
    await lib.referrals.create(1)
    const render = async (uid) => {
      const res = fakeRes()
      await lib.controllers.renderAccount({ params: { userslug: 'alice' }, uid, query: {} }, res, () => {})
      return res.data
    }

    assert.equal((await render(1)).referralCodes.length, 1)
    assert.equal((await render(9)).referralCodes.length, 1)
    assert.deepEqual((await render(2)).referralCodes, [])
    assert.equal((await render(2)).hasReferralCodes, false)
  })
})

// #104: a code's use is counted when the account is created, in one step with the limit check.
describe('code use limits', () => {
  const web = session => ({ uid: 0, req: { uid: 0, session } })

  async function signUp (lib, nodebb, uid, session) {
    const payload = await lib.invites.filterUserCreate({ user: {}, data: { username: `u${uid}` }, caller: web(session) })
    nodebb.addUser(uid, { joindate: Date.now() })
    payload.user.uid = uid
    await lib.invites.userCreate({ user: payload.user, data: payload.data, caller: web(session) })
  }

  test('a single-use code admits one SSO sign-up, counted at creation without the cookie', async () => {
    const { lib, nodebb } = await setup({ settings: { restrictRegistration: 1 } })
    const { code } = await lib.referrals.create(1, { maxUses: 1 })
    const session = { [lib.invites.referralSessionKey]: `alice/${code}` }

    await signUp(lib, nodebb, 3, session)
    assert.equal((await lib.referrals.get(code)).uses, 1)
    assert.equal(Object.fromEntries(nodebb.db.sortedSets.get(ACCEPTED))[3], 1)

    await assert.rejects(
      lib.invites.filterUserCreate({ user: {}, data: {}, caller: web({ ...session }) }),
      /invite-required|invalid-code/
    )
    assert.equal((await lib.referrals.get(code)).uses, 1)
  })

  test('the first login after signing up with a code does not count or credit the code again', async () => {
    const { lib, nodebb } = await setup()
    const { code } = await lib.referrals.create(1, { maxUses: 5 })
    const session = { [lib.invites.referralSessionKey]: `alice/${code}` }

    await signUp(lib, nodebb, 3, session)
    await lib.invites.loggedIn({ uid: 3, req: { session, cookies: { [lib.invites.cookieName]: `alice/${code}` } } })

    assert.equal((await lib.referrals.get(code)).uses, 1)
    assert.equal(await lib.invites.getMax(1), 11)
  })

  test('registrations at the same moment can\'t both take the last use', async () => {
    const { lib } = await setup({ settings: { restrictRegistration: 1 } })
    const { code } = await lib.referrals.create(1, { maxUses: 1 })
    const session = () => ({ [lib.invites.referralSessionKey]: `alice/${code}` })

    const results = await Promise.allSettled([1, 2, 3].map(() =>
      lib.invites.filterUserCreate({ user: {}, data: {}, caller: web(session()) })))

    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal((await lib.referrals.get(code)).uses, 1)
  })

  test('useCode counts up to the limit and no further', async () => {
    const { lib } = await setup()
    const { code } = await lib.referrals.create(1, { maxUses: 2 })
    assert.deepEqual([await lib.referrals.useCode(code), await lib.referrals.useCode(code), await lib.referrals.useCode(code)], [true, true, false])
    assert.equal((await lib.referrals.get(code)).uses, 2)
  })

  test('without the restriction, a used-up code lets the account in but credits nobody', async () => {
    const { lib, nodebb } = await setup()
    const { code } = await lib.referrals.create(1, { maxUses: 1 })
    await lib.referrals.useCode(code)
    const req = { cookies: { [lib.invites.cookieName]: `alice/${code}` } }

    await signUp(lib, nodebb, 3, { [lib.invites.referralSessionKey]: `alice/${code}` })
    await lib.invites.loggedIn({ uid: 3, req })

    assert.equal(nodebb.db.sortedSets.has(ACCEPTED) && nodebb.db.sortedSets.get(ACCEPTED).has('3'), false)
    assert.equal((await lib.referrals.get(code)).uses, 1)
  })
})
