// plugin.json and lib/index.js: the hooks NodeBB calls exist, and static:app.load wires
// everything up.

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { loadReady, socket } = require('./helpers/nodebb')

const ROOT = path.join(__dirname, '..')
const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'))
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

test('package.json main is lib/index.js', () => {
  assert.equal(packageJson.main, 'lib/index.js')
})

test('every hook in plugin.json has a method in lib/index.js', async () => {
  const { lib } = await loadReady()
  for (const { hook, method } of pluginJson.hooks) {
    assert.equal(typeof lib.index[method], 'function', `${hook} -> ${method}`)
  }
})

test('every file plugin.json names exists', () => {
  const paths = [
    ...pluginJson.scss,
    ...Object.values(pluginJson.modules),
    pluginJson.templates,
    path.join(pluginJson.languages, pluginJson.defaultLang),
  ]
  for (const file of paths) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file)
  }
})

test('static:app.load sets up routes and socket namespaces', async () => {
  const { lib, nodebb } = await loadReady()
  const middleware = { exposeUid: () => {}, canViewUsers: () => {} }

  const posts = []
  const router = { post: route => posts.push(route) }
  await lib.index.init({ router, middleware: { ...middleware, applyCSRF: () => {} } })

  assert.deepEqual(nodebb.routes.map(({ type, route }) => `${type} ${route}`), [
    'admin /admin/plugins/user-invitations',
    'page /user/:userslug/invitations',
    'page /ref/:userslug',
    'page /ref/:userslug/:code',
    'page /login/email',
    'page /login/email/:token',
  ])
  assert.deepEqual(posts, ['/login/email', '/login/email/:token'])
  assert.equal(nodebb.modules['./src/socket.io/plugins'].invitation, lib.sockets.user)
  assert.equal(nodebb.modules['./src/socket.io/admin'].invitation, lib.sockets.admin)

  // The socket methods NodeBB will expose are callable.
  await assert.rejects(nodebb.modules['./src/socket.io/plugins'].invitation.send(socket(0), {}), /not-logged-in/)
})

test('filter:admin.header.build adds the admin page', async () => {
  const { lib } = await loadReady()
  const header = await lib.index.adminHeaderBuild({ plugins: [] })
  assert.deepEqual(header.plugins.map(p => p.route), ['/plugins/user-invitations'])
})

test('filter:user.profileMenu adds the invitations tab', async () => {
  const { lib } = await loadReady()
  const data = await lib.index.userProfileMenu({ links: [] })
  assert.equal(data.links.length, 1)
  assert.equal(data.links[0].route, 'invitations')
})

test('filter:middleware.render clears the referral cookie once logged in', async () => {
  const { lib } = await loadReady()
  const cleared = []
  const res = { headersSent: false, clearCookie: name => cleared.push(name) }
  const cookies = { [lib.invites.cookieName]: 'someone' }

  await lib.index.middlewareRender({ req: { uid: 0, cookies }, res })
  assert.deepEqual(cleared, [], 'guests keep the cookie')

  await lib.index.middlewareRender({ req: { uid: 5, cookies }, res })
  assert.deepEqual(cleared, [lib.invites.cookieName])
})
