// nodebb-plugin-user-invitations

const nconf = require.main.require('nconf')

const routeHelpers = require.main.require('./src/routes/helpers')
const socketAdmin = require.main.require('./src/socket.io/admin')
const socketPlugins = require.main.require('./src/socket.io/plugins')

const controllers = require('./controllers')
const invites = require('./invites')
const magicLogin = require('./magic-login')
const rewards = require('./rewards')
const settings = require('./settings')
const sockets = require('./sockets')
const templates = require('./templates')

// Hook: static:app.load
exports.init = async ({ router, middleware }) => {
  await settings.load()
  await rewards.init()
  await invites.clearSendLocks()
  await invites.syncCoreList()
  await invites.indexClaims()
  await invites.reconcile()
  await invites.indexSenders()
  await invites.hashTokens()
  await invites.pruneTokens()

  socketPlugins.invitation = sockets.user
  socketAdmin.invitation = sockets.admin

  routeHelpers.setupAdminPageRoute(router, '/admin/plugins/user-invitations', controllers.renderAdmin)
  routeHelpers.setupPageRoute(router, '/user/:userslug/invitations', [
    middleware.exposeUid,
    middleware.canViewUsers
  ], controllers.renderAccount)
  routeHelpers.setupPageRoute(router, '/ref/:userslug', controllers.referral)
  routeHelpers.setupPageRoute(router, '/ref/:userslug/:code', controllers.referral)
  routeHelpers.setupPageRoute(router, '/invitation/:token', controllers.invitation)

  routeHelpers.setupPageRoute(router, '/login/email', magicLogin.renderRequest)
  routeHelpers.setupPageRoute(router, '/login/email/:token', magicLogin.renderConfirm)
  router.post('/login/email', middleware.applyCSRF, routeHelpers.tryRoute(magicLogin.request))
  router.post('/login/email/:token', middleware.applyCSRF, routeHelpers.tryRoute(magicLogin.login))
}

// Hook: filter:admin.header.build
exports.adminHeaderBuild = async (header) => {
  header.plugins.push({
    route: '/plugins/user-invitations',
    icon: 'fa-envelope',
    name: 'User Invitations'
  })

  return header
}

// Hook: filter:user.profileMenu
exports.userProfileMenu = async (data) => {
  data.links.push({
    id: 'userinvitations',
    route: 'invitations',
    icon: 'fa-envelope',
    name: '[[invite:title]]',
    visibility: {
      self: true,
      other: true,
      moderator: true,
      globalMod: true,
      admin: true,
      canViewInfo: true
    }
  })

  return data
}

// Hook: filter:middleware.render
// Clear the referral cookie once the visitor is logged in. It isn't needed after that.
exports.middlewareRender = async (data) => {
  const { req, res } = data
  if (req.uid > 0 && req.cookies && req.cookies[invites.cookieName] && !res.headersSent) {
    res.clearCookie(invites.cookieName, { path: nconf.get('relative_path') || '/' })
  }

  return data
}

exports.loginBuild = magicLogin.loginBuild

exports.registerCheck = invites.registerCheck
exports.registerShouldQueue = invites.registerShouldQueue
exports.addToApprovalQueue = invites.addToApprovalQueue
exports.saveEmail = invites.saveEmail
exports.registerInterstitial = invites.registerInterstitial
exports.filterUserCreate = invites.filterUserCreate
exports.userCreate = invites.userCreate
exports.emailConfirmed = invites.emailConfirmed
exports.loggedIn = invites.loggedIn
exports.userDelete = invites.userDelete

exports.getConditionals = rewards.getConditionals
exports.getConditions = rewards.getConditions
exports.getRewards = rewards.getRewards
exports.giveInvitations = rewards.giveInvitations

exports.groupRename = async ({ old: oldName, new: newName }) => {
  await templates.rename(oldName, newName)
  await invites.groupRename(oldName, newName)
}
exports.groupsDestroy = async ({ groups }) => {
  const names = (groups || []).map(group => group && group.name).filter(Boolean)
  await templates.remove(names)
  await invites.groupsDestroy(names)
}
