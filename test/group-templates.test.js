// Per-group invitation email templates (issue #31).

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady, socket } = require('./helpers/nodebb')

async function setup (options) {
  const loaded = await loadReady(options)
  const { nodebb } = loaded
  nodebb.addUser(1, { username: 'alice', userslug: 'alice' })
  nodebb.addGroup('public', { members: [1], displayName: 'Public Group' })
  nodebb.addGroup('other', { members: [1] })
  return loaded
}

const lastEmail = nodebb => nodebb.emails[nodebb.emails.length - 1]

describe('saving group templates', () => {
  test('an admin saves a template, and an empty one removes it', async () => {
    const { lib } = await setup()
    await lib.sockets.admin.saveTemplates(socket(99), {
      templates: [{ group: 'public', subject: '  Join {group}  ', message: 'Hi\r\nthere' }]
    })
    assert.deepEqual(await lib.templates.get('public'), { subject: 'Join {group}', message: 'Hi\nthere' })

    await lib.sockets.admin.saveTemplates(socket(99), { templates: [{ group: 'public', subject: '', message: ' ' }] })
    assert.equal(await lib.templates.get('public'), null)
  })

  test('a group that is gone doesn\'t keep the others from being saved', async () => {
    const { lib } = await setup()
    await assert.rejects(lib.sockets.admin.saveTemplates(socket(99), {
      templates: [{ group: 'missing', subject: 'a' }, { group: 'public', subject: 'b' }]
    }), /template-group-gone/)
    assert.equal((await lib.templates.get('public')).subject, 'b')
  })

  test('a system group is refused, and nothing is saved', async () => {
    const { lib } = await setup()
    await assert.rejects(lib.sockets.admin.saveTemplates(socket(99), {
      templates: [{ group: 'public', subject: 'a' }, { group: 'administrators', subject: 'b' }]
    }), /invalid-group/)
    assert.equal(await lib.templates.get('public'), null)
    await assert.rejects(lib.sockets.admin.saveTemplates(socket(99), {}), /invalid-data/)
  })

  test('long text is cut to the limits', async () => {
    const { lib } = await setup()
    await lib.templates.set('public', { subject: 'x'.repeat(1000), message: 'y'.repeat(10000) })
    const template = await lib.templates.get('public')
    assert.equal(template.subject.length, lib.templates.MAX_SUBJECT)
    assert.equal(template.message.length, lib.templates.MAX_MESSAGE)
  })
})

describe('sending with a group template', () => {
  test('an invitation to a group with a template uses its subject and message', async () => {
    const { lib, nodebb } = await setup()
    await lib.templates.set('public', { subject: 'Join {group} on {site}', message: '{inviter} wants you in {group}. {unknown}' })

    await lib.sockets.user.send(socket(1), { emails: ['friend@example.com'], group: 'public' })
    const { params } = lastEmail(nodebb)
    assert.match(params.subject, /^Join Public Group on /)
    assert.equal(params.groupMessage, 'alice wants you in Public Group. {unknown}')
  })

  test('a resend uses the template too', async () => {
    const { lib, nodebb } = await setup()
    await lib.templates.set('public', { message: 'Welcome' })
    await lib.sockets.admin.send(socket(99), { emails: ['friend@example.com'], group: 'public' })
    nodebb.emails.length = 0
    await lib.sockets.admin.reinvite(socket(99), { email: 'friend@example.com' })
    assert.equal(lastEmail(nodebb).params.groupMessage, 'Welcome')
    assert.match(lastEmail(nodebb).params.subject, /^\[\[email:invite/)
  })

  test('no group, or a group without a template, sends the default email', async () => {
    const { lib, nodebb } = await setup()
    await lib.templates.set('public', { subject: 'Custom', message: 'Custom' })

    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'] })
    assert.match(lastEmail(nodebb).params.subject, /^\[\[email:invite/)
    assert.equal(lastEmail(nodebb).params.groupMessage, undefined)

    await lib.sockets.user.send(socket(1), { emails: ['b@example.com'], group: 'other' })
    assert.match(lastEmail(nodebb).params.subject, /^\[\[email:invite/)
    assert.equal(lastEmail(nodebb).params.groupMessage, undefined)
  })

  test('the site-wide subject from the settings is used unless the group template has its own', async () => {
    const { lib, nodebb } = await setup({ settings: { emailSubject: 'Custom for {site_title}' } })
    await lib.templates.set('public', { message: 'Only a message' })
    await lib.templates.set('other', { subject: 'Group subject' })

    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'], group: 'public' })
    assert.match(lastEmail(nodebb).params.subject, /^Custom for /)
    assert.equal(lastEmail(nodebb).params.groupMessage, 'Only a message')

    await lib.sockets.user.send(socket(1), { emails: ['b@example.com'], group: 'other' })
    assert.equal(lastEmail(nodebb).params.subject, 'Group subject')
  })

  test('translation keys in the text are not translated', async () => {
    const { lib, nodebb } = await setup()
    await lib.templates.set('public', { subject: '[[global:home]]', message: 'See [[error:invalid-data]]' })
    await lib.sockets.user.send(socket(1), { emails: ['a@example.com'], group: 'public' })
    const { params } = lastEmail(nodebb)
    assert.doesNotMatch(params.subject, /\[\[/)
    assert.doesNotMatch(params.groupMessage, /\[\[|\]\]/)
  })
})

describe('group changes', () => {
  test('a renamed group keeps its template, a deleted group loses it', async () => {
    const { lib } = await setup()
    await lib.templates.set('public', { message: 'Hello' })

    await lib.index.groupRename({ old: 'public', new: 'renamed' })
    assert.equal(await lib.templates.get('public'), null)
    assert.deepEqual(await lib.templates.get('renamed'), { subject: '', message: 'Hello' })

    await lib.index.groupsDestroy({ groups: [{ name: 'renamed' }] })
    assert.equal(await lib.templates.get('renamed'), null)
  })
})

describe('pages', () => {
  test('the admin page and the profile page list each group with its template', async () => {
    const { lib, nodebb } = await setup()
    await lib.templates.set('public', { subject: 'S', message: 'M' })

    let rendered
    const res = { render: (template, data) => { rendered = data } }
    nodebb.addUser(99, { isAdmin: true })
    await lib.controllers.renderAdmin({ uid: 99 }, res)
    const pub = rendered.invitableGroups.find(group => group.name === 'public')
    assert.deepEqual([pub.templateSubject, pub.templateMessage, pub.hasTemplate], ['S', 'M', true])
    assert.equal(rendered.invitableGroups.find(group => group.name === 'other').hasTemplate, false)
    assert.match(rendered.templatePlaceholders, /\{inviter\}/)

    await lib.controllers.renderAccount({ uid: 1, params: { userslug: 'alice' }, query: {} }, res, () => {})
    assert.equal(rendered.invitableGroups.find(group => group.name === 'public').templateMessage, 'M')
  })
})
