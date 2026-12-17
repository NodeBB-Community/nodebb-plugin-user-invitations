// nodebb-plugin-user-invitations
// Pages.

const nconf = require.main.require('nconf')

const groups = require.main.require('./src/groups')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const accountHelpers = require.main.require('./src/controllers/accounts/helpers')
const controllerHelpers = require.main.require('./src/controllers/helpers')

const invites = require('./invites')
const settings = require('./settings')

exports.renderAdmin = async (req, res) => {
  const inviteGroup = settings.getInviteGroup()
  const [groupData, invitableGroups, invitesPending] = await Promise.all([
    groups.getNonPrivilegeGroups('groups:createtime', 0, -1),
    invites.getInvitableGroups(req.uid, true),
    invites.describe(settings.getAdminInvites()),
  ])

  res.render('admin/plugins/user-invitations', {
    title: '[[invite:plugin-title]]',
    restrictRegistration: settings.isRestricted(),
    magicLogin: settings.isMagicLoginEnabled(),
    defaultInvitations: settings.getDefaultInvitations(),
    groups: groupData
      .filter(group => group && group.name !== 'guests' && group.name !== 'spiders')
      .map(group => ({ name: group.name, displayName: group.displayName, selected: group.name === inviteGroup })),
    invitableGroups,
    invitesPending,
  })
}

exports.renderAccount = async (req, res, next) => {
  const { userslug } = req.params
  const userData = await accountHelpers.getUserDataByUserSlug(userslug, req.uid, req.query)
  if (!userData) return next()

  const [invitations, isAdmin] = await Promise.all([
    invites.getUserInvitations(userData.uid),
    user.isAdministrator(req.uid),
  ])
  const viewInvited = userData.isSelf || isAdmin
  const [invitableGroups, invitesPending] = await Promise.all([
    userData.isSelf ? invites.getInvitableGroups(userData.uid, false) : [],
    viewInvited ? invites.describe(invitations.pending) : [],
  ])

  res.render('account/invitations', {
    ...userData,
    title: `${userData.username} - ${await translator.translate('[[invite:title]]')}`,
    breadcrumbs: controllerHelpers.buildBreadcrumbs([
      { text: userData.username, url: `/user/${userData.userslug}` },
      { text: '[[invite:title]]' },
    ]),
    isInviteAdmin: isAdmin,
    viewInvited,
    reflink: `${nconf.get('url')}/ref/${userData.userslug}`,
    maxInvites: invitations.max,
    invitesAvailable: invitations.available,
    numInvitesPending: invitations.pending.length,
    numInvitesAccepted: invitations.accepted.length,
    invitableGroups,
    invitesPending,
    invitesAccepted: invitations.accepted,
  })
}

// Remembers who referred a visitor, then sends them to the registration page.
exports.referral = async (req, res) => {
  if (!req.loggedIn) {
    res.cookie(invites.cookieName, String(req.params.userslug), {
      maxAge: 7 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      path: nconf.get('relative_path') || '/',
    })
  }

  controllerHelpers.redirect(res, req.loggedIn ? '/' : '/register')
}
