// Invitations that add the new user to a chosen group (issue #26).

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady, socket } = require('./helpers/nodebb')

const GROUPS = 'invitation:groups'

// The group stored for uid's invitation to email (uid 0 for the admin page).
const groupsField = (nodebb, email, uid) => (nodebb.db.objects.get(GROUPS) || {})[`${uid}:${email}`]

// uid 1 belongs to every group below; it owns only owned-private.
async function setup (options) {
  const loaded = await loadReady(options)
  const { nodebb } = loaded
  nodebb.addUser(1, { username: 'alice', userslug: 'alice' })
  nodebb.addGroup('public', { members: [1], displayName: 'Public Group' })
  nodebb.addGroup('member-private', { members: [1], private: 1 })
  nodebb.addGroup('owned-private', { members: [1], owners: [1], private: 1 })
  nodebb.addGroup('member-hidden', { members: [1], hidden: 1 })
  nodebb.addGroup('Global Moderators', { members: [1], system: 1 })
  nodebb.addGroup('cid:1:privileges:find', { members: [1] })
  nodebb.addGroup('not-a-member')
  return loaded
}

describe('which groups an invitation may name', () => {
  test('a user may pick public groups they belong to and private or hidden groups they own', async () => {
    const { lib } = await setup()
    const names = (await lib.invites.getInvitableGroups(1, false)).map(g => g.name)
    assert.deepEqual(names.sort(), ['owned-private', 'public'])
  })

  test('an admin may pick any group that is not a system group', async () => {
    const { lib } = await setup()
    const names = (await lib.invites.getInvitableGroups(99, true)).map(g => g.name)
    assert.deepEqual(names.sort(), ['member-hidden', 'member-private', 'not-a-member', 'owned-private', 'public'])
  })
})

describe('sending with a group', () => {
  test('a user cannot name a group they may not invite to, and nothing is sent', async () => {
    const { lib, nodebb } = await setup()
    for (const group of ['member-private', 'member-hidden', 'not-a-member', 'administrators', 'Global Moderators', 'registered-users']) {
      await assert.rejects(lib.sockets.user.send(socket(1), { emails: ['friend@example.com'], group }), /invalid-group/, group)
    }
    assert.equal(nodebb.emails.length, 0)
    assert.equal(await lib.invites.isInvited('friend@example.com'), false)
  })

  test('a user invitation keeps the group and the pending list shows it', async () => {
    const { lib, nodebb } = await setup()
    await lib.sockets.user.send(socket(1), { emails: ['Friend@example.com'], group: 'public' })

    assert.equal(groupsField(nodebb, 'friend@example.com', 1), 'public')
    assert.equal(await lib.invites.getInviteGroup('FRIEND@example.com', 1), 'public')
    assert.deepEqual(await lib.invites.describe(['friend@example.com'], 1), [
      { email: 'friend@example.com', group: 'public', groupName: 'Public Group' }
    ])
  })

  test('no group means only the invite group from the settings', async () => {
    const { lib, nodebb } = await setup()
    await lib.sockets.user.send(socket(1), { emails: ['friend@example.com'] })
    assert.equal(groupsField(nodebb, 'friend@example.com', 1), undefined)
  })

  test('an admin invitation may name a private group', async () => {
    const { lib, nodebb } = await setup()
    await lib.sockets.admin.send(socket(99), { emails: ['friend@example.com'], group: 'member-private' })
    assert.equal(groupsField(nodebb, 'friend@example.com', 0), 'member-private')
    await assert.rejects(lib.sockets.admin.send(socket(99), { emails: ['x@example.com'], group: 'administrators' }), /invalid-group/)
  })
})

describe('accepting and removing', () => {
  test('the new user joins the invite group and the chosen group', async () => {
    const { lib, nodebb } = await setup({ settings: { inviteGroup: 'registered-users' } })
    await lib.sockets.user.send(socket(1), { emails: ['friend@example.com'], group: 'public' })
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(nodebb.groupJoins, [{ group: 'registered-users', uid: 2 }, { group: 'public', uid: 2 }])
    assert.equal(groupsField(nodebb, 'friend@example.com', 1), undefined)
  })

  test('with several inviters, the credited invitation\'s group and the admin page\'s are joined', async () => {
    const { lib, nodebb } = await setup({ settings: { inviteGroup: 'registered-users' } })
    nodebb.addUser(3, { username: 'carol', userslug: 'carol' })
    nodebb.addGroup('carols', { members: [3] })
    await lib.sockets.user.send(socket(1), { emails: ['friend@example.com'], group: 'public' })
    await lib.sockets.user.send(socket(3), { emails: ['friend@example.com'], group: 'carols' })
    await lib.sockets.admin.send(socket(99), { emails: ['friend@example.com'], group: 'member-private' })
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    // uid 1 invited first, so is credited; carol's invitation is withdrawn with its group.
    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['registered-users', 'public', 'member-private'])
    assert.deepEqual(nodebb.db.objects.get(GROUPS), {})
  })

  test('a group deleted since the invitation is skipped', async () => {
    const { lib, nodebb } = await setup()
    await lib.sockets.admin.send(socket(99), { emails: ['friend@example.com'], group: 'public' })
    nodebb.groups.delete('public')
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['registered-users'])
  })

  test('uninvite, uninvite all and deleting the inviter forget the group', async () => {
    const { lib, nodebb } = await setup()
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com', 'b@example.com'], group: 'public' })
    await lib.sockets.admin.send(socket(99), { emails: ['c@example.com'], group: 'public' })

    await lib.sockets.user.uninvite(socket(1), { email: 'a@example.com' })
    assert.equal(groupsField(nodebb, 'a@example.com', 1), undefined)

    await lib.sockets.admin.uninviteAll(socket(99))
    assert.equal(groupsField(nodebb, 'c@example.com', 0), undefined)

    await lib.invites.userDelete({ uid: 1 })
    assert.deepEqual(nodebb.db.objects.get(GROUPS), {})
  })
})

// #87: renamed and deleted groups, and system groups as the invite group.
describe('group renames and the invite group setting', () => {
  test('a renamed group is renamed in pending invitations and the invite group setting', async () => {
    const { lib, nodebb } = await setup({ settings: { inviteGroup: 'public' } })
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'], group: 'public' })
    await lib.sockets.admin.send(socket(99), { emails: ['b@example.com'], group: 'public' })
    await lib.sockets.admin.send(socket(99), { emails: ['c@example.com'], group: 'member-private' })

    nodebb.groups.set('renamed', { ...nodebb.groups.get('public'), name: 'renamed' })
    nodebb.groups.delete('public')
    await lib.index.groupRename({ old: 'public', new: 'renamed' })

    assert.equal(groupsField(nodebb, 'a@example.com', 1), 'renamed')
    assert.equal(groupsField(nodebb, 'b@example.com', 0), 'renamed')
    assert.equal(groupsField(nodebb, 'c@example.com', 0), 'member-private')
    assert.equal(lib.settings.getInviteGroup(), 'renamed')

    nodebb.addUser(2, { email: 'a@example.com', 'email:confirmed': 1 })
    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })
    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['renamed', 'renamed'])
  })

  test('a deleted group is dropped from pending invitations and resets the invite group setting', async () => {
    const { lib, nodebb } = await setup({ settings: { inviteGroup: 'public' } })
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'], group: 'public' })

    await lib.index.groupsDestroy({ groups: [{ name: 'public' }] })

    assert.equal(groupsField(nodebb, 'a@example.com', 1), undefined)
    assert.equal(lib.settings.getInviteGroup(), 'registered-users')
    assert.match(nodebb.logs.warn.join('\n'), /"public" was deleted/)
  })

  test('the setting offers registered-users and non-system groups only', async () => {
    const { lib } = await setup()
    const names = (await lib.invites.getInviteGroupChoices(99)).map(group => group.name)
    assert.equal(names[0], 'registered-users')
    for (const name of ['administrators', 'Global Moderators', 'guests', 'spiders', 'cid:1:privileges:find']) {
      assert.equal(names.includes(name), false, name)
    }
    assert.equal(names.includes('public'), true)
  })

  test('an invite group that no longer exists is not joined', async () => {
    // NodeBB 4.17.0 renamed "Global Moderators", and doesn't tell plugins.
    const { lib, nodebb } = await setup({ settings: { inviteGroup: 'Old name' } })
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'] })
    nodebb.addUser(2, { email: 'a@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })

    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['registered-users'])
    assert.match(nodebb.logs.warn.join('\n'), /"Old name" doesn't exist/)
  })

  test('an invite group set to a system group before #87 is not joined', async () => {
    const { lib, nodebb } = await setup({ settings: { inviteGroup: 'administrators' } })
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'] })
    nodebb.addUser(2, { email: 'a@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })

    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['registered-users'])
    assert.match(nodebb.logs.warn.join('\n'), /system group "administrators"/)
  })
})

// #106: the group an invitation names is checked again when it is accepted.
describe('extra groups at acceptance', () => {
  test('the group is skipped if the inviter may no longer name it', async () => {
    const { lib, nodebb } = await setup()
    await lib.sockets.user.send(socket(1), { emails: ['friend@example.com'], group: 'public' })
    // alice leaves the group.
    nodebb.groups.get('public').members = []
    nodebb.addUser(2, { email: 'friend@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'friend@example.com' } })

    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['registered-users'])
    assert.match(nodebb.logs.warn.join('\n'), /may no longer invite/)
  })

  test('a system or privilege group stored with an invitation is never joined', async () => {
    const { lib, nodebb } = await setup()
    nodebb.addUser(9, { isAdmin: true })
    await lib.sockets.admin.send(socket(9), { emails: ['a@example.com'] })
    await nodebb.db.setObjectField(GROUPS, '0:a@example.com', 'administrators')
    nodebb.addUser(2, { email: 'a@example.com', 'email:confirmed': 1 })

    await lib.invites.userCreate({ user: { uid: 2 }, data: { email: 'a@example.com' } })

    assert.deepEqual(nodebb.groupJoins.map(j => j.group), ['registered-users'])
  })
})
