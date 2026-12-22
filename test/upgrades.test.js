// Upgrades from older versions, startup, and data NodeBB or its databases treat differently.

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const { load, loadReady, socket } = require('./helpers/nodebb')

const OLD = { defaultInvitations: 7, restrictRegistration: true, inviteGroup: 'invited', invitedUsers: ['a@example.com'] }
const routes = { router: { post () {} }, middleware: {} }

// A database that treats "$" in field names as NodeBB does on MongoDB: it is stored as "＄", and
// not turned back when the object is read.
function onMongo (nodebb) {
  const { db } = nodebb
  const stored = field => String(field).replace(/\$/g, '＄')
  const { setObjectField, deleteObjectFields, deleteObjectField } = db
  db.setObjectField = (key, field, value) => setObjectField(key, stored(field), value)
  db.deleteObjectFields = (key, fields) => deleteObjectFields(key, fields.map(stored))
  db.deleteObjectField = (key, field) => deleteObjectField(key, stored(field))
  nodebb.config.database = 'mongo'
}

describe('startup', () => {
  test('NodeBB waits for the startup tasks, however long they take', () => {
    // It gives up on async functions after 10 seconds, and waits for the promise of others.
    const { lib } = load()
    assert.equal(lib.index.init.constructor.name, 'Function')
  })

  test('a task that fails is reported, and the pages still work', async () => {
    const { lib, nodebb } = load({ oldSettings: JSON.stringify(OLD) })
    nodebb.db.scan = async () => { throw new Error('scan failed') }
    await lib.index.init(routes)
    assert.ok(nodebb.routes.length > 0)
    assert.equal(lib.settings.isRestricted(), true)
    assert.match(nodebb.logs.error.join('\n'), /scan failed/)
  })

  test('two processes run the tasks one after the other', async () => {
    const { lib } = load()
    lib.startup.RETRY = 1
    const steps = []
    const task = name => async () => {
      steps.push(`${name} starts`)
      await new Promise(resolve => setTimeout(resolve, 10))
      steps.push(`${name} ends`)
    }
    await Promise.all([lib.startup.exclusive(task('a')), lib.startup.exclusive(task('b'))])
    assert.deepEqual(steps, ['a starts', 'a ends', 'b starts', 'b ends'])
  })

  test('a lock left by a crash doesn\'t stop the plugin, and a failed task releases it', async () => {
    const { lib, nodebb } = load()
    lib.startup.RETRY = 1
    lib.startup.MAX_WAIT = 5
    await nodebb.db.incrObjectField('invitation:startup-lock', 'count')
    assert.equal(await lib.startup.exclusive(async () => 'ran'), 'ran')
    await assert.rejects(lib.startup.exclusive(async () => { throw new Error('failed') }), /failed/)
    assert.equal(await nodebb.db.exists('invitation:startup-lock'), false)
  })
})

describe('a lock another process holds', () => {
  test('is waited for as long as that process runs', async () => {
    const { lib, nodebb } = load()
    lib.startup.RETRY = 1
    lib.startup.MAX_WAIT = 5
    let running = 0
    const task = async () => {
      running += 1
      assert.equal(running, 1)
      await new Promise(resolve => setTimeout(resolve, 30))
      running -= 1
    }
    await Promise.all([1, 2, 3].map(() => lib.startup.exclusive(task)))
    assert.equal(await nodebb.db.exists('invitation:startup-lock'), false)
  })

  test('is not released by a process that lost it', async () => {
    const { lib, nodebb } = load()
    await lib.startup.exclusive(() => nodebb.db.setObjectField('invitation:startup-lock', 'owner', 'another'))
    assert.equal(await nodebb.db.exists('invitation:startup-lock'), true)
  })
})

describe('claims made with version 0.7.0', () => {
  const EMAIL = 'invited@example.com'
  const restricted = { ...OLD, invitedUsers: [] }
  // Member 1 invited the email, and account 2 registered with it but didn't confirm it.
  const useOld = async (nodebb) => {
    nodebb.addUser(1)
    nodebb.addUser(2, { 'invitation:claim': EMAIL })
    await nodebb.db.sortedSetAdd('group:unverified-users:members', 2, 2)
    await nodebb.db.sortedSetAdd('invitation:uid', 1, EMAIL)
  }

  test('are found at the next start if a step before fails', async () => {
    const { lib, nodebb } = load({ oldSettings: JSON.stringify(restricted) })
    await useOld(nodebb)
    const { sortedSetAdd } = nodebb.db
    nodebb.db.sortedSetAdd = async () => { throw new Error('no database') }
    await lib.index.init(routes)
    assert.equal(await lib.invites.isClaimed(EMAIL), false)

    nodebb.db.sortedSetAdd = sortedSetAdd
    await lib.index.init(routes)
    assert.equal(await lib.invites.isInvited(EMAIL), true)
    assert.equal(await lib.invites.isClaimed(EMAIL), true)
    assert.deepEqual([...nodebb.db.sortedSets.get('invitation:senders').keys()], ['1'])
  })

  test('are found when 0.7.0 ran again after an upgrade', async () => {
    const { lib, nodebb } = load({ oldSettings: JSON.stringify(restricted) })
    // Account 3 registered with this version and proved its email is its own.
    nodebb.addUser(3, { 'invitation:claim': 'proven@example.com' })
    await nodebb.db.sortedSetAdd('group:unverified-users:members', 3, 3)
    await lib.index.init(routes)
    await nodebb.db.deleteObjectField('user:3', 'invitation:unproven')
    await nodebb.db.setObjectField('invitation:claims', 'proven@example.com', 3)

    await useOld(nodebb)
    await nodebb.db.setObjectField('settings:userinvitations', '_', JSON.stringify({ restrictRegistration: 0 }))
    await lib.index.init(routes)
    assert.equal(await lib.invites.isClaimed(EMAIL), true)
    assert.equal(await nodebb.db.getObjectField('user:2', 'invitation:unproven'), EMAIL)
    assert.equal(await nodebb.db.getObjectField('user:3', 'invitation:unproven'), null)
    assert.deepEqual([...nodebb.db.sortedSets.get('invitation:senders').keys()], ['1'])
  })
})

describe('settings from older versions', () => {
  test('they apply before they are moved, and if moving them fails', async () => {
    const { lib, nodebb } = load({ oldSettings: JSON.stringify(OLD) })
    await lib.settings.load()
    assert.equal(lib.settings.isRestricted(), true)

    nodebb.db.sortedSetAdd = async () => { throw new Error('no index') }
    await assert.rejects(lib.settings.migrate())
    assert.equal(lib.settings.isRestricted(), true)
    assert.equal(lib.settings.getDefaultInvitations(), 7)
  })

  test('starting 0.7.0 once more doesn\'t reset the settings', async () => {
    const { lib, nodebb } = await loadReady({ oldSettings: JSON.stringify(OLD) })
    // 0.7.0 finds "_" empty and saves its defaults there. An admin then invites someone.
    await nodebb.db.setObject('settings:userinvitations', {
      _: JSON.stringify({ defaultInvitations: 10, restrictRegistration: 0, inviteGroup: 'registered-users', invitedUsers: ['new@example.com'] })
    })
    await lib.settings.load()
    await lib.settings.migrate()
    assert.equal(lib.settings.isRestricted(), true)
    assert.equal(lib.settings.getDefaultInvitations(), 7)
    assert.deepEqual((await lib.settings.getAdminInvites()).sort(), ['a@example.com', 'new@example.com'])
    assert.equal((await nodebb.db.getObject('settings:userinvitations'))._, '')
  })

  test('a text too long to be an email is dropped', async () => {
    const long = `${'x'.repeat(3000)}@example.com`
    const { lib, nodebb } = await loadReady({ oldSettings: JSON.stringify({ ...OLD, invitedUsers: [long, 'a@example.com'] }) })
    assert.deepEqual(await lib.settings.getAdminInvites(), ['a@example.com'])
    assert.equal(lib.settings.isRestricted(), true)
    assert.equal(nodebb.logs.warn.length, 1)
  })
})

describe('invitations from older versions', () => {
  test('those of deleted accounts are removed', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await nodebb.db.sortedSetAdd('invitation:uid', 1, 'kept@example.com')
    await nodebb.db.sortedSetAdd('invitation:uid', 66, 'gone@example.com')
    await lib.invites.syncCoreList()
    await lib.invites.reconcile()
    assert.equal(await lib.invites.isInvited('kept@example.com'), true)
    assert.equal(await lib.invites.isInvited('gone@example.com'), false)
    assert.deepEqual([...nodebb.db.sets.get('invitation:uids')], ['1'])
  })

  test('a limit below zero is no invitations, not the default', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { invitesmax: -3 })
    assert.equal(await lib.invites.getMax(1), 0)
    await lib.invites.incMax(1, 2)
    assert.equal(await lib.invites.getMax(1), 2)
  })
})

describe('NodeBB\'s own invitation list', () => {
  test('the token of an invitation sent with NodeBB\'s own button is kept', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    const key = 'invitation:uid:1:invited:a@example.com'
    await nodebb.db.set(key, 'core-token')
    await lib.invites.invite('a@example.com', 1)
    assert.equal(await nodebb.db.get(key), 'core-token')

    // Taking the plugin's invitation back leaves the other one alone.
    await lib.invites.uninvite('a@example.com', 1)
    assert.equal(await nodebb.db.get(key), 'core-token')
  })

  test('being stopped halfway doesn\'t make an invitation look deleted', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    await lib.invites.reconcile()
    const { set } = nodebb.db
    nodebb.db.set = async () => { throw new Error('stopped') }
    await assert.rejects(lib.invites.invite('a@example.com', 1))
    nodebb.db.set = set
    await lib.invites.reconcile()
    assert.equal(await lib.invites.hasInvited(1, 'a@example.com'), true)
  })
})

describe('"$" in field names on MongoDB', () => {
  test('an invitation to an email with a "$" works like any other', async () => {
    const { lib, nodebb } = await loadReady()
    onMongo(nodebb)
    nodebb.addUser(1)
    nodebb.addGroup('big $penders', { members: [1] })
    const email = 'a$b@example.com'
    await lib.invites.invite(email, 1, 0, 'big $penders')
    assert.equal(await lib.invites.getInviteGroup(email, 1), 'big $penders')
    assert.equal(await lib.invites.getToken(email, 1), await lib.invites.getToken(email, 1))

    await nodebb.db.delete(`invitation:uid:1:invited:${email}`)
    await lib.invites.reconcile()
    assert.equal(await lib.invites.isInvited(email), false)
    assert.deepEqual(await nodebb.db.getObject('invitation:tokens'), {})
  })

  test('only one account can claim it', async () => {
    const { lib, nodebb } = await loadReady()
    onMongo(nodebb)
    nodebb.addUser(1)
    nodebb.addUser(2)
    await lib.invites.invite('a$b@example.com', 1)
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a$b@example.com' } })
    assert.equal(await lib.invites.isClaimed('a$b@example.com'), true)
  })

  test('a group with a "$" keeps its email template', async () => {
    const { lib, nodebb } = await loadReady()
    onMongo(nodebb)
    await lib.templates.set('big $penders', { subject: 'Hello' })
    assert.equal((await lib.templates.get('big $penders')).subject, 'Hello')
    assert.equal((await lib.templates.getMany(['big $penders']))['big $penders'].subject, 'Hello')
    await lib.templates.rename('big $penders', 'more $')
    assert.equal(await lib.templates.get('big $penders'), null)
    assert.equal((await lib.templates.get('more $')).subject, 'Hello')
  })
})

describe('members', () => {
  test('a banned group owner\'s invitation doesn\'t add anyone to the group', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1)
    nodebb.addUser(2, { email: 'a@example.com', 'email:confirmed': 1 })
    nodebb.addGroup('private', { private: 1, members: [1], owners: [1] })
    await lib.invites.invite('a@example.com', 1, 0, 'private')
    nodebb.db.objects.get('user:1').banned = true
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })
    assert.deepEqual(nodebb.groupJoins.map(join => join.group), ['registered-users'])
  })

  test('a referral code still works after its owner\'s username changed', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { userslug: 'new-name' })
    nodebb.addUser(2)
    const { code } = await lib.referrals.create(1)
    assert.equal((await lib.referrals.resolve('old-name', code)).uid, 1)
    nodebb.db.objects.get('user:2').joindate = Date.now()
    await lib.invites.loggedIn({ uid: 2, req: { cookies: { [lib.invites.cookieName]: `old-name/${code}` } } })
    assert.deepEqual(await lib.invites.getAcceptedUids(1), ['2'])

    // Unless someone else has that name now.
    nodebb.addUser(3, { userslug: 'old-name' })
    assert.equal(await lib.referrals.resolve('old-name', code), null)
  })

  test('accounts from other servers have no invitations', async () => {
    const { lib, nodebb } = await loadReady()
    const data = await lib.index.userProfileMenu({ uid: 'https://example.org/users/a', links: [] })
    assert.deepEqual(data.links, [])
    nodebb.modules['./src/controllers/accounts/helpers'].getUserDataByUserSlug = async () => ({ uid: 'https://example.org/users/a' })
    let skipped = false
    await lib.controllers.renderAccount({ params: { userslug: 'a@example.org' }, query: {} }, {}, () => { skipped = true })
    assert.equal(skipped, true)
  })

  test('the limit of a deleted account can\'t be set', async () => {
    const { lib, nodebb } = await loadReady()
    await assert.rejects(lib.sockets.admin.setInvites(socket(9), { uid: 5, invites: 3 }), /no-user/)
    assert.equal(await nodebb.db.exists('user:5'), false)
  })
})

describe('emails', () => {
  test('a forum title keeps its commas and apostrophes in the subject', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(1, { email: 'member@example.com' })
    nodebb.modules['./src/meta'].config.title = "Tim's cats, dogs [[x]]"
    // As NodeBB does: arguments end at a comma and are escaped.
    nodebb.modules['./src/translator'].translate = async text => text.replace(/^\[\[([\w:-]+), ([^,\]]*).*\]\]$/, (match, key, arg) => `${key} ${arg.replace(/'/g, '&#x27;')}`)
    await lib.invites.invite('a@example.com', 1)
    assert.equal(nodebb.emails[0].params.subject, "email:invite Tim's cats, dogs [​[x]​]")
  })

  test('an admin sending the same list twice at once emails everyone once', async () => {
    const { lib, nodebb } = await loadReady()
    nodebb.addUser(9, { isAdmin: true })
    const send = () => lib.sockets.admin.send(socket(9), { emails: ['a@example.com'] })
    const results = await Promise.allSettled([send(), send()])
    assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
    assert.equal(nodebb.emails.length, 1)
  })
})

describe('buttons', () => {
  // Loads public/js/common.js with stand-ins for the browser.
  const client = () => {
    const state = { sent: [], errors: [], lost: null, props: {} }
    const button = { prop: (name, value) => (value === undefined ? state.props[name] : (state.props[name] = value)) }
    const context = {
      $: () => button,
      navigator: {},
      socket: {
        connected: true,
        once: (event, fn) => { state.lost = fn },
        off: () => { state.lost = null },
        emit: (method, data, answer) => state.sent.push({ method, data, answer })
      },
      define: (name, deps, factory) => { state.common = factory({ error: key => state.errors.push(key) }) }
    }
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), 'utf8'), context)
    return { ...state, state, socket: context.socket }
  }

  test('a double click sends once', () => {
    const { common, state } = client()
    let answers = 0
    common.request({}, 'send', {}, () => { answers += 1 })
    common.request({}, 'send', {}, () => { answers += 1 })
    assert.equal(state.sent.length, 1)
    state.sent[0].answer(null)
    assert.equal(answers, 1)
    assert.equal(state.props.disabled, false)
  })

  test('nothing is sent while the connection is down', () => {
    const { common, state, socket } = client()
    socket.connected = false
    common.request({}, 'send', {}, () => {})
    assert.equal(state.sent.length, 0)
    assert.deepEqual(state.errors, ['[[invite:not-connected]]'])
  })

  test('the button works again if the connection drops before the answer', () => {
    const { common, state } = client()
    common.request({}, 'send', {}, () => assert.fail('answered after all'))
    state.lost()
    assert.equal(state.props.disabled, false)
    assert.deepEqual(state.errors, ['[[invite:connection-lost]]'])
    state.sent[0].answer(null)
  })
})
