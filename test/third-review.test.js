// Who an account is credited to, and what happens to other invitations, when things don't go the
// usual way: several links, another email, queues, API tokens, bans and deletions.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const { loadReady, socket } = require('./helpers/nodebb')

const ACCEPTED = 'user:invitedby'
const FRIEND = 'friend@example.com'
const web = (session = {}, uid = 0, req = {}) => ({ uid, req: { uid, session, ...req } })

async function setup (restricted = true, options = {}) {
  const loaded = await loadReady({ settings: { restrictRegistration: restricted ? 1 : 0 }, ...options })
  const { lib, nodebb } = loaded
  nodebb.addUser(1, { userslug: 'alice' })
  nodebb.addUser(3, { userslug: 'bob' })
  nodebb.addUser(9, { userslug: 'root', isAdmin: true })
  await lib.invites.invite(FRIEND, 1)
  const token = nodebb.emails[0].params.registerLink.split('/').pop()
  return { ...loaded, linked: { [lib.invites.sessionKey]: token } }
}

const creditedTo = async (nodebb, uid) => (await nodebb.db.sortedSetScores(ACCEPTED, [uid]))[0]

// Registers uid as core does: filter:user.create, the account, action:user.create.
async function register ({ lib, nodebb }, uid, data, caller) {
  const { user } = await lib.invites.filterUserCreate({ user: {}, data, caller })
  nodebb.addUser(uid, { joindate: Date.now() + 1, email: '', 'email:confirmed': 0 })
  return lib.invites.userCreate({ user: Object.assign(user, { uid }), data })
}

describe('one account, one credit', () => {
  test('an invitation link and a referral link together credit only the invitation', async () => {
    const env = await setup(false)
    const { lib, nodebb, linked } = env
    // Core doesn't wait for action:user.create before the first login.
    const created = register(env, 20, { email: FRIEND }, web(linked))
    await new Promise(resolve => setImmediate(resolve))
    await lib.invites.loggedIn({ uid: 20, req: { cookies: { [lib.invites.cookieName]: 'bob' }, session: {} } })
    await created
    assert.equal(await creditedTo(nodebb, 20), 1)
    assert.equal(await lib.invites.getMax(3), 10)
    assert.equal(await nodebb.db.isSetMember('invitation:reflinks', 20), false)
  })

  test('a confirmation link opened twice at once accepts the invitation once', async () => {
    const env = await setup()
    const { lib, nodebb } = env
    await register(env, 20, { email: FRIEND }, web())
    await Promise.all([1, 2].map(() => lib.invites.emailConfirmed({ uid: 20, email: FRIEND })))
    assert.equal(nodebb.firedHooks.filter(({ hook }) => hook === 'action:user-invitations.referred').length, 1)
  })
})

describe('other invitations', () => {
  test('typing an email someone else invited doesn\'t withdraw that invitation', async () => {
    const env = await setup()
    const { lib, nodebb, linked } = env
    await lib.invites.invite('other@example.com', 3)
    await register(env, 20, { email: 'other@example.com' }, web(linked))
    // Core removes the typed email from its list, then fires filter:register.complete.
    await nodebb.db.setRemove('invitation:uid:3', 'other@example.com')
    await nodebb.db.delete('invitation:uid:3:invited:other@example.com')
    const data = { uid: 20, next: '/' }
    assert.equal(await lib.invites.registerComplete(data), data)
    await lib.invites.reconcile()
    assert.equal(await lib.invites.hasInvited(3, 'other@example.com'), true)
  })

  test('an admin who takes back their own invitation keeps the admin page\'s', async () => {
    const { lib } = await setup()
    await lib.invites.invite('a@example.com', 9)
    await lib.invites.invite('a@example.com', 0, 9)
    await lib.invites.uninvite('a@example.com', 9)
    await lib.invites.reconcile()
    assert.equal(await lib.invites.isInvitedByAdmin('a@example.com'), true)
  })

  test('confirming another email first still lets the invited one be accepted', async () => {
    const env = await setup()
    const { lib, nodebb } = env
    await register(env, 20, { email: FRIEND }, web())
    await lib.invites.emailConfirmed({ uid: 20, email: 'own@example.com' })
    await nodebb.db.setObjectField('user:20', 'email:confirmed', 1)
    await assert.rejects(lib.sockets.user.createCode(socket(20), {}), /invited-email-not-confirmed/)
    await lib.invites.emailConfirmed({ uid: 20, email: FRIEND })
    assert.equal(await creditedTo(nodebb, 20), 1)
    await lib.sockets.user.createCode(socket(20), {})
  })

  test('an email added after the account was made accepts its invitation, but not for older accounts', async () => {
    const { lib, nodebb } = await setup(false)
    nodebb.addUser(20, { joindate: Date.now() + 1 })
    await lib.invites.emailConfirmed({ uid: 3, email: FRIEND })
    assert.equal(await creditedTo(nodebb, 3), null)
    // It can't be accepted by anyone else then, so its sender gets it back.
    assert.equal(await lib.invites.isInvited(FRIEND), false)
    await lib.invites.invite(FRIEND, 1)
    await lib.invites.emailConfirmed({ uid: 20, email: FRIEND })
    assert.equal(await creditedTo(nodebb, 20), 1)
  })

  test('an email confirmed while the account is made leaves the credit to the link', async () => {
    const env = await setup(false)
    const { lib, nodebb } = env
    await lib.invites.invite(FRIEND, 3)
    const session = { [lib.invites.sessionKey]: nodebb.emails[1].params.registerLink.split('/').pop() }
    const data = { email: FRIEND }
    const { user } = await lib.invites.filterUserCreate({ user: {}, data, caller: web(session) })
    nodebb.addUser(20, { joindate: Date.now() + 1 })
    await lib.invites.emailConfirmed({ uid: 20, email: FRIEND })
    await lib.invites.userCreate({ user: Object.assign(user, { uid: 20 }), data })
    assert.equal(await creditedTo(nodebb, 20), 3)
  })
})

describe('restricted registration', () => {
  test('an administrator\'s API token can create accounts, other API calls can\'t', async () => {
    const { lib } = await setup()
    const create = (method, originalUrl) => lib.invites.filterUserCreate({ user: {}, data: { username: 'x' }, caller: web({}, 0, { method, originalUrl }) })
    await create('POST', '/api/v3/users')
    await create('POST', '/api/v3/users/?_uid=1')
    await assert.rejects(create('POST', '/register'), /invite-required/)
    await assert.rejects(create('POST', '/register?x=/api/v3/users'), /invite-required/)
    await assert.rejects(create('GET', '/api/v3/users'), /invite-required/)
  })

  for (const [who, caller] of [['a global moderator', web({}, 8)], ['the automatic approval', undefined]]) {
    test(`a queued registration ${who} accepts keeps its invitation link`, async () => {
      const env = await setup()
      const { lib, nodebb, linked } = env
      nodebb.addUser(8, { isGlobalMod: true })
      const { userData } = await lib.invites.registerShouldQueue({ req: { cookies: {}, session: linked }, userData: { username: 'x', email: 'x@example.com' } })
      const { data } = await lib.invites.addToApprovalQueue({ data: { username: 'x', email: 'x@example.com' }, userData })
      await register(env, 20, JSON.parse(JSON.stringify(data)), caller)
      assert.equal(await creditedTo(nodebb, 20), 1)
    })
  }

  test('the invitation link works when NodeBB loses the request', async () => {
    const env = await setup()
    const { lib, nodebb, linked } = env
    const { userData } = await lib.invites.registerShouldQueue({ req: { cookies: {}, session: linked }, userData: { email: 'x@example.com' } })
    await register(env, 20, userData, undefined)
    assert.equal(await creditedTo(nodebb, 20), 1)

    const stranger = await lib.invites.registerShouldQueue({ req: { cookies: {}, session: {} }, userData: { email: 'y@example.com', userInvitations: '{"ref":"bob"}' } })
    assert.equal(stranger.userData.userInvitations, undefined)
    await assert.rejects(register(env, 21, stranger.userData, undefined), /invite-required/)
  })

  test('a code still counts after a plain referral link was opened', async () => {
    const { lib } = await setup()
    const { code } = await lib.referrals.create(1)
    const req = { cookies: { [lib.invites.cookieName]: 'bob' }, session: { [lib.invites.referralSessionKey]: `alice/${code}` } }
    await lib.invites.registerCheck({ req, userData: { email: 'x@example.com' } })
  })

  test('a code lets an account in with an invited email someone else claimed, without taking the claim', async () => {
    const env = await setup()
    const { lib, nodebb } = env
    await register(env, 20, { email: FRIEND }, web())
    const { code } = await lib.referrals.create(3)
    await register(env, 21, { email: FRIEND }, web({ [lib.invites.referralSessionKey]: `bob/${code}` }))
    assert.equal(await creditedTo(nodebb, 21), 3)
    assert.equal(await nodebb.db.getObjectField('invitation:claims', FRIEND), 20)
  })

  test('the email can be used again as soon as the account that claimed it is gone', async () => {
    const env = await setup()
    const { lib, nodebb } = env
    await register(env, 20, { email: FRIEND }, web())
    await lib.invites.userDelete({ uid: 20 })
    nodebb.db.objects.delete('user:20')
    await register(env, 21, { email: FRIEND }, web())
  })

  test('the email step explains itself in words on NodeBB 4.14', async () => {
    const { lib, nodebb } = await setup(true, { config: { version: '4.14.2' } })
    nodebb.modules['./src/translator'].translate = async key => `translated ${key}`
    const data = await lib.invites.saveEmail({ registration: true, email: '', allowed: true })
    assert.equal(data.error, 'translated [[invite:email-required]]')
  })
})

describe('bans and deletions', () => {
  test('a send stops when its sender is banned', async () => {
    const { lib, nodebb } = await setup()
    const { sendEmail } = lib.invites
    lib.invites.sendEmail = async (...args) => {
      nodebb.db.objects.get('user:1').banned = true
      return sendEmail(...args)
    }
    const result = await lib.sockets.user.send(socket(1), { emails: ['a@example.com', 'b@example.com'] })
    assert.deepEqual(result.available, ['a@example.com'])
    assert.equal(await lib.invites.isInvited('b@example.com'), false)
  })

  test('"Resend all" skips invitations withdrawn meanwhile', async () => {
    const { lib, nodebb } = await setup()
    await lib.invites.invite('a@example.com', 0, 9)
    await lib.invites.invite('b@example.com', 0, 9)
    nodebb.emails.length = 0
    const { sendEmail } = lib.invites
    lib.invites.sendEmail = async (...args) => {
      await lib.invites.uninvite('b@example.com', 0)
      return sendEmail(...args)
    }
    await lib.sockets.admin.reinviteAll(socket(9))
    assert.equal(nodebb.emails.length, 1)
  })

  test('a banned member who confirms the invited email joins no groups', async () => {
    const env = await setup()
    const { lib, nodebb } = env
    await register(env, 20, { email: FRIEND }, web())
    nodebb.db.objects.get('user:20').banned = true
    await lib.invites.emailConfirmed({ uid: 20, email: FRIEND })
    assert.equal(await creditedTo(nodebb, 20), 1)
    assert.deepEqual(nodebb.groupJoins, [])
  })

  test('deleting a member removes the emails they invited, and accounts from other servers are skipped', async () => {
    const { lib, nodebb } = await setup()
    await lib.invites.userDelete({ uid: 1 })
    assert.equal([...nodebb.db.strings.keys()].some(key => key.includes(FRIEND)), false)
    nodebb.db.sortedSetsRemoveRangeByScore = () => assert.fail('called')
    await lib.invites.userDelete({ uid: 'https://example.org/users/a' })
  })
})

describe('amounts', () => {
  test('are read as the number field shows them, and must be sensible', async () => {
    const { lib } = await setup()
    await lib.sockets.admin.setInvites(socket(9), { uid: 1, invites: '1e2' })
    assert.equal(await lib.invites.getMax(1), 100)
    for (const invites of ['', '-5', '1.5', '1e300', 'x', null]) {
      await assert.rejects(lib.sockets.admin.setInvites(socket(9), { uid: 1, invites }), /invalid-data/)
    }
    await assert.rejects(lib.sockets.admin.giveInvites(socket(9), { uid: 1, amount: '1e300' }), /invalid-data/)
  })

  test('a limit stored as text can be raised on MongoDB', async () => {
    const { lib, nodebb } = await setup(true, { config: { database: 'mongo' } })
    await nodebb.db.setObjectField('user:1', 'invitesmax', '7')
    const { incrObjectFieldBy } = nodebb.db
    nodebb.db.incrObjectFieldBy = async (key, field, value) => {
      if (typeof await nodebb.db.getObjectField(key, field) === 'string') throw new Error('Cannot apply $inc to a value of non-numeric type')
      return incrObjectFieldBy(key, field, value)
    }
    await lib.invites.incMax(1, 1)
    assert.equal(await lib.invites.getMax(1), 8)
  })
})

describe('the invite box', () => {
  const context = { define: (name, deps, factory) => { context.common = factory({}, {}, {}) } }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), 'utf8'), context)
  const parse = text => [...context.common.parseEmails(text)]

  test('finds only the emails that were typed', () => {
    assert.deepEqual(parse('John Smith john@x.com'), ['john@x.com'])
    assert.deepEqual(parse('a@x.com b@x.com;c@x.com\nD@x.com, a@x.com'), ['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com'])
    assert.deepEqual(parse('"Smith, John" <john@x.com>, \'ann@x.com\', mailto:o\'brien@x.com.'), ['john@x.com', 'ann@x.com', 'o\'brien@x.com'])
    assert.deepEqual(parse('\u200bann@x.com\u200b'), ['ann@x.com'])
    assert.deepEqual(parse('nobody'), [])
  })
})
