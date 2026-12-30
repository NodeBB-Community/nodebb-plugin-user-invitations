// nodebb-plugin-user-invitations

const nconf = require.main.require('nconf')
const winston = require.main.require('winston')

const routeHelpers = require.main.require('./src/routes/helpers')
const socketAdmin = require.main.require('./src/socket.io/admin')
const socketPlugins = require.main.require('./src/socket.io/plugins')

const controllers = require('./controllers')
const invites = require('./invites')
const magicLogin = require('./magic-login')
const rewards = require('./rewards')
const settings = require('./settings')
const sockets = require('./sockets')
const startup = require('./startup')
const templates = require('./templates')

// Data left by older versions, and what a crash can leave behind. Every step can run again.
// Some rely on the ones before them and only run once: if a step fails, the rest wait for the
// next start, or they would for example miss the claims on invitations that weren't moved yet.
const startupTasks = {
  'remove the old send locks': invites.clearOldSendLocks,
  'move the settings': async () => {
    if (await settings.isOld()) await invites.indexAgain()
    await settings.migrate()
  },
  'move the pending invitations': invites.syncCoreList,
  'index the claimed emails': invites.indexClaims,
  "check NodeBB's invitation list": () => invites.reconcile(),
  'index the inviters': invites.indexSenders,
  'hash the link tokens': invites.hashTokens,
  'remove unused link tokens': invites.pruneTokens
}

// Hook: static:app.load
// Not an async function: NodeBB stops waiting for those after 10 seconds, which is not always
// enough for the startup tasks on a large forum. It would then open without the plugin's pages,
// and people who follow an invitation link would get a 404. It waits for a returned promise.
exports.init = params => start(params)

async function start ({ router, middleware }) {
  await settings.load()
  await rewards.init()
  await startup.exclusive(async () => {
    for (const [name, task] of Object.entries(startupTasks)) {
      try {
        await task()
      } catch (err) {
        winston.error(`[user-invitations] Could not ${name}. This and the steps after it are tried again the next time NodeBB starts. ${err.stack}`)
        break
      }
    }
  })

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
  router.post('/login/email', middleware.applyCSRF, middleware.applyBlacklist, routeHelpers.tryRoute(magicLogin.request))
  router.post('/login/email/:token', middleware.applyCSRF, middleware.applyBlacklist, routeHelpers.tryRoute(magicLogin.login))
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
  // Accounts from other servers (ActivityPub) have a URL as their uid, and no invitations.
  if (data.uid !== undefined && Number.isNaN(Number(data.uid))) return data
  data.links.push({
    id: 'user-invitations-link',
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

// Hook: filter:middleware.registrationComplete
// NodeBB sends a visitor who is halfway through registering from every other page to the email
// step. Let these links through first: they may be what that step says is missing.
exports.registrationComplete = async (data) => {
  data.allowed.push('/ref/', '/invitation/')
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
exports.registerComplete = invites.registerComplete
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
