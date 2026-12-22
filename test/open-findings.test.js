// What the third review found and version 0.8.0 left open: races between two processes, two
// administrators or a deletion, and small mistakes on the pages.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { hooks } = require('../plugin.json')
const { fakeSession, loadReady, socket } = require('./helpers/nodebb')

const ACCEPTED = 'user:invitedby'
const FRIEND = 'friend@example.com'

async function until (check) {
  while (!check()) await new Promise(resolve => setImmediate(resolve))
}

const fakeRes = () => ({ cookies: [], locals: {}, cookie (name, value) { this.cookies.push(value) }, render (template, data) { this.data = data } })

describe('at the same moment', () => {
  test('two raises of a default limit both count', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    // Both see that no limit is stored, and one of them writes later than the other.
    const { setObjectField } = nodebb.db
    let writes = 0
    nodebb.db.setObjectField = async (key, field, value) => {
      if (field === 'invitesmax' && ++writes === 2) await new Promise(resolve => setTimeout(resolve, 5))
      return setObjectField(key, field, value)
    }
    await Promise.all([lib.invites.incMax(1, 1), lib.invites.incMax(1, 5)])
    assert.equal(await lib.invites.getMax(1), 16)
    await lib.invites.incMax(1, -2)
    assert.equal(await lib.invites.getMax(1), 14)
  })

  test('two administrators can\'t send the same list', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(8, { isAdmin: true })
    nodebb.addUser(9, { isAdmin: true })
    const results = await Promise.allSettled([8, 9].map(uid => lib.sockets.admin.send(socket(uid), { emails: [FRIEND] })))
    assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected'])
    assert.equal(nodebb.emails.length, 1)
    // The next send works again.
    await lib.sockets.admin.send(socket(8), { emails: ['b@example.com'] })
  })

  test('two emails for one invitation have the same link', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    const [a, b] = await Promise.all([lib.invites.getToken(FRIEND, 1), lib.invites.getToken(FRIEND, 1)])
    assert.equal(a, b)
    assert.equal(Object.keys(nodebb.db.objects.get('invitation:tokens')).length, 1)
  })

  test('settings read later win', async () => {
    const { lib, nodebb } = await loadReady()
    const { settings } = nodebb.modules['./src/meta']
    const { get } = settings
    let slow
    settings.get = async (hash) => {
      const values = await get(hash)
      if (!slow) await new Promise((resolve) => { slow = resolve })
      return values
    }
    const first = lib.settings.setInviteGroup('first')
    await until(() => slow)
    await lib.settings.setInviteGroup('second')
    slow()
    await first
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(lib.settings.getInviteGroup(), 'second')
  })
})

describe('send locks', () => {
  test('starting another process doesn\'t end them, and a dead process\'s one ends by itself', async () => {
    const { lib, nodebb } = await loadReady()
    let finish
    const running = lib.invites.withSendLock(1, () => new Promise((resolve) => { finish = resolve }))
    await until(() => finish)
    await lib.invites.clearOldSendLocks()
    await assert.rejects(lib.invites.withSendLock(1, async () => {}), /send-in-progress/)
    assert.ok(await nodebb.db.pttl('invitation:sending:1') > 0)
    finish()
    await running

    await nodebb.db.incrObjectField('invitation:sending:2', 'count')
    await assert.rejects(lib.invites.withSendLock(2, async () => {}), /send-in-progress/)
    assert.ok(await nodebb.db.pttl('invitation:sending:2') > 0)

    // MongoDB still has a lock for a while after it ended.
    await nodebb.db.pexpireAt('invitation:sending:2', Date.now() - 10)
    await assert.rejects(lib.invites.withSendLock(2, async () => {}), /send-in-progress/)
    await lib.invites.withSendLock(2, async () => {})
  })
})

describe('an account deleted meanwhile', () => {
  test('leaves no invitation, code or credit', async () => {
    const { lib, nodebb } = await loadReady()
    // As if NodeBB took account 1 out of its list after the first checks.
    nodebb.addUser(1)
    await nodebb.db.sortedSetRemove('users:joindate', 1)
    assert.equal(await lib.invites.invite(FRIEND, 1), false)
    assert.equal(nodebb.emails.length, 0)
    assert.equal(await lib.invites.isInvited(FRIEND), false)
    await assert.rejects(lib.referrals.create(1), /no-user/)
    assert.deepEqual(await lib.referrals.list(1, 'user1'), [])

    nodebb.addUser(2)
    await lib.invites.invite(FRIEND, 2)
    nodebb.addUser(3, { email: FRIEND, 'email:confirmed': 1 })
    await nodebb.db.sortedSetRemove('users:joindate', 3)
    await lib.invites.userCreate({ user: { uid: 3 }, data: { email: FRIEND } })
    assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 3), null)
    assert.equal(await lib.invites.isInvited(FRIEND), true)
  })

  test('a send skips emails that registered since it started', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    const result = await lib.invites.filterEmails(['a@example.com', FRIEND], 1)
    nodebb.addUser(2, { email: FRIEND, 'email:confirmed': 1 })
    await lib.invites.inviteAll(result, 1)
    assert.deepEqual([result.available, result.registered], [['a@example.com'], [FRIEND]])
  })
})

describe('referral links', () => {
  test('still count after their owner changed username, also if someone took the old one', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { userslug: 'alice' })
    const { code } = await lib.referrals.create(1)
    const open = async (params) => {
      const res = fakeRes()
      await lib.controllers.referral({ loggedIn: false, params, session: fakeSession() }, res)
      return res.cookies[0]
    }
    const [plain, coded] = [await open({ userslug: 'Alice' }), await open({ userslug: 'alice', code })]
    nodebb.db.objects.get('user:1').userslug = 'anna'
    nodebb.addUser(2, { userslug: 'alice' })

    for (const [uid, cookie] of [[20, plain], [21, coded]]) {
      nodebb.addUser(uid, { joindate: Date.now() })
      await lib.invites.loggedIn({ uid, req: { cookies: { [lib.invites.cookieName]: cookie }, session: {} } })
      assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, uid), 1, cookie)
    }
    const req = { cookies: { [lib.invites.cookieName]: coded } }
    assert.equal((await lib.referrals.fromRequest(req, lib.invites.cookieName)).code, code)
  })

  test('cookies from version 0.8.0 still work', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { userslug: 'alice' })
    const { code } = await lib.referrals.create(1)
    assert.deepEqual(lib.referrals.parseCookie('alice'), { userslug: 'alice', code: '', uid: 0 })
    assert.equal((await lib.referrals.fromRequest({ cookies: { c: `alice/${code}` } }, 'c')).uid, 1)
  })
})

// A browser follows the redirect at once. On PostgreSQL, 37 of 60 invitations were lost that way.
test('the session is saved before a link sends the visitor on', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(1, { userslug: 'alice' })
  const { code } = await lib.referrals.create(1)
  const token = await lib.invites.getToken(FRIEND, 1)
  await lib.invites.invite(FRIEND, 1)
  const helpers = nodebb.modules['./src/controllers/helpers']
  let session
  helpers.redirect = (res) => { res.savedThen = { ...session.saved } }

  for (const [open, params, key] of [
    [lib.controllers.invitation, { token }, lib.invites.sessionKey],
    [lib.controllers.referral, { userslug: 'alice', code }, lib.invites.referralSessionKey]
  ]) {
    session = fakeSession()
    const res = fakeRes()
    await open({ loggedIn: false, params, session }, res)
    assert.ok(res.savedThen[key], key)
  }
})

describe('several referral links', () => {
  const setup = async (settings) => {
    const { lib, nodebb } = await loadReady({ settings })
    nodebb.addUser(1, { userslug: 'alice' })
    nodebb.addUser(2, { userslug: 'bob' })
    const { code } = await lib.referrals.create(1, { maxUses: 1 })
    const req = { cookies: { [lib.invites.cookieName]: 'bob//2' }, session: { [lib.invites.referralSessionKey]: `alice/${code}/1` } }
    return { lib, nodebb, code, req }
  }

  test('a queued registration keeps the code opened before a plain link', async () => {
    const { lib, nodebb, code, req } = await setup({ restrictRegistration: 1 })
    const userData = {}
    await lib.invites.registerShouldQueue({ req, userData })
    const { data } = await lib.invites.addToApprovalQueue({ data: {}, userData })
    const { user } = await lib.invites.filterUserCreate({ user: {}, data, caller: null })
    nodebb.addUser(20, { joindate: Date.now() })
    await lib.invites.userCreate({ user: Object.assign(user, { uid: 20 }), data })
    assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 1)
    assert.equal((await lib.referrals.get(code)).uses, 1)
  })

  test('a code that stopped working doesn\'t keep a later plain link from counting', async () => {
    const { lib, nodebb, code, req } = await setup({})
    await lib.referrals.remove(code)
    nodebb.addUser(20, { joindate: Date.now() })
    await lib.invites.loggedIn({ uid: 20, req })
    assert.equal(await nodebb.db.sortedSetScore(ACCEPTED, 20), 2)
  })
})

test('a limit saved as empty or odd text can be raised', async () => {
  for (const [stored, max] of [['', 12], ['-3', 2], ['5.5', 7], ['4', 6]]) {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { invitesmax: stored })
    const { incrObjectFieldBy } = nodebb.db
    nodebb.db.incrObjectFieldBy = async (key, field, value) => {
      const before = nodebb.db.objects.get(key)[field]
      if (before !== undefined && !/^-?\d+$/.test(String(before))) throw new Error('hash value is not an integer')
      return incrObjectFieldBy(key, field, value)
    }
    await lib.invites.incMax(1, 2)
    assert.equal(await lib.invites.getMax(1), max, stored)
  }
})

test('NodeBB records a new account\'s invitation before other plugins hear of the account', () => {
  assert.equal(hooks.find(({ hook }) => hook === 'action:user.create').priority, 1)
})

describe('pages', () => {
  test('an address with capitals goes to the lower-case one', async () => {
    const { lib } = await loadReady()
    const res = fakeRes()
    await lib.controllers.renderAccount({ params: { userslug: 'Bob' }, query: {} }, res)
    assert.equal(res.redirected, '/user/bob/invitations')
  })

  test('a page past the end of a list shows the last one', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(9, { isAdmin: true })
    nodebb.addUser(20)
    await nodebb.db.sortedSetAdd(ACCEPTED, 0, 20)
    const res = fakeRes()
    await lib.controllers.renderAdmin({ uid: 9, query: { acceptedPage: '7', statsPage: '3' } }, res)
    assert.equal(res.data.invitesAccepted.length, 1)
    assert.equal(res.data.acceptedPager.page, 1)
  })

  test('confirming an invited email whose invitation is gone leaves no claim behind', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.invite(FRIEND, 1)
    nodebb.addUser(2, { email: '', 'email:confirmed': 0 })
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: FRIEND } })
    await lib.invites.uninvite(FRIEND, 1)
    await lib.invites.emailConfirmed({ uid: 2, email: FRIEND })
    assert.deepEqual(nodebb.db.objects.get('invitation:claims'), {})
  })

  test('the string: comparison matches a number typed in the reward', async () => {
    const { lib, nodebb } = await loadReady()
    await lib.rewards.init()
    const { method } = nodebb.registeredHooks.find(({ hook }) => hook.endsWith(':string'))
    assert.equal(await method({ left: 5, right: '5' }), true)
    assert.equal(await method({ left: 5, right: '6' }), false)
  })
})

// Loads one of the page scripts with stand-ins for what NodeBB gives it.
function loadScript (file, deps, globals) {
  let made
  const code = fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8')
  const define = (name, names, factory) => { made = factory(...deps) }
  new Function('define', ...Object.keys(globals), code)(define, ...Object.values(globals)) // eslint-disable-line no-new-func
  return made
}

test('a confirmation is asked once at a time, and goes away with the page', () => {
  const handlers = {}
  const events = { on: (name, fn) => { handlers[name] = fn }, off: (name) => { delete handlers[name] } }
  const dialogs = []
  const bootbox = {
    confirm (text, answer) {
      const dialog = { answer, on: (name, fn) => { dialog[name.split('.')[0]] = fn }, modal: () => { dialog.closed = true } }
      dialogs.push(dialog)
      return dialog
    }
  }
  const translator = { translate: (key, fn) => fn(key) }
  const common = loadScript('common.js', [{}, translator, bootbox], { $: () => events, window: {} })
  let answers = 0
  const ask = () => common.confirm('[[x]]', () => { answers += 1 })

  ask()
  ask()
  assert.equal(dialogs.length, 1)
  dialogs[0].answer(true)
  dialogs[0].hidden()
  assert.equal(answers, 1)

  ask()
  assert.equal(dialogs.length, 2)
  handlers['action:ajaxify.start']()
  assert.equal(dialogs[1].closed, true)
  // It was still opening, so it is closed again once it has opened.
  dialogs[1].closed = false
  dialogs[1].shown()
  assert.equal(dialogs[1].closed, true)
  ask()
  assert.equal(dialogs.length, 3)
})
