// nodebb-plugin-user-invitations
// Pages.

const nconf = require.main.require('nconf')
const validator = require.main.require('validator')

const groups = require.main.require('./src/groups')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const accountHelpers = require.main.require('./src/controllers/accounts/helpers')
const controllerHelpers = require.main.require('./src/controllers/helpers')

const invites = require('./invites')
const referrals = require('./referrals')
const settings = require('./settings')
const templates = require('./templates')

// Each group with its email template (issue #31), if it has one.
async function withTemplates (groupList) {
  const stored = await templates.getMany(groupList.map(group => group.name))
  return groupList.map(group => ({
    ...group,
    templateSubject: (stored[group.name] && stored[group.name].subject) || '',
    templateMessage: (stored[group.name] && stored[group.name].message) || '',
    hasTemplate: !!stored[group.name]
  }))
}

exports.renderAdmin = async (req, res) => {
  // Invitations deleted in core's own list since the last check are revoked first (#84).
  await invites.reconcile()
  const inviteGroup = settings.getInviteGroup()
  const [groupData, invitableGroups, invitesPending, invitesAccepted, referralStats] = await Promise.all([
    groups.getNonPrivilegeGroups('groups:createtime', 0, -1),
    invites.getInvitableGroups(req.uid, true),
    invites.describe(settings.getAdminInvites(), 0),
    invites.getAllAccepted(),
    invites.getReferralStats(),
  ])

  res.render('admin/plugins/user-invitations', {
    title: '[[invite:plugin-title]]',
    restrictRegistration: settings.isRestricted(),
    magicLogin: settings.isMagicLoginEnabled(),
    defaultInvitations: settings.getDefaultInvitations(),
    // Escaped here and printed raw, so translation keys in it show as typed.
    emailSubject: translator.escape(validator.escape(settings.getEmailSubject())),
    groups: groupData
      .filter(group => group && group.name !== 'guests' && group.name !== 'spiders')
      .map(group => ({ name: group.name, displayName: group.displayName, selected: group.name === inviteGroup })),
    invitableGroups: await withTemplates(invitableGroups),
    templatePlaceholders: templates.placeholders.map(name => `{${name}}`).join(' '),
    maxSubject: templates.MAX_SUBJECT,
    maxMessage: templates.MAX_MESSAGE,
    invitesPending,
    invitesAccepted,
    referralStats: referralStats.inviters,
    referralTotals: referralStats.totals,
  })
}

exports.renderAccount = async (req, res, next) => {
  const { userslug } = req.params
  const userData = await accountHelpers.getUserDataByUserSlug(userslug, req.uid, req.query)
  if (!userData) return next()

  await invites.reconcile(userData.uid)
  const [invitations, isAdmin, codes] = await Promise.all([
    invites.getUserInvitations(userData.uid),
    user.isAdministrator(req.uid),
    referrals.list(userData.uid, userData.userslug),
  ])
  const viewInvited = userData.isSelf || isAdmin
  const [invitableGroups, invitesPending] = await Promise.all([
    userData.isSelf ? invites.getInvitableGroups(userData.uid, false) : [],
    viewInvited ? invites.describe(invitations.pending, userData.uid) : [],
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
    invitableGroups: await withTemplates(invitableGroups),
    invitesPending,
    invitesAccepted: invitations.accepted,
    referralCodes: viewInvited ? codes : [],
    hasReferralCodes: viewInvited && codes.length > 0,
    referralExpiryOptions: referrals.expiryOptions.map(seconds => ({ seconds, label: `[[invite:expiry-${seconds}]]` })),
    referralMaxUsesOptions: referrals.maxUsesOptions.map(uses => ({ uses })),
  })
}

// The link in an invitation email. Remembers the invitation in the session, so registering in
// this browser by any means (the form or an SSO provider) is allowed and credits the inviter.
exports.invitation = async (req, res) => {
  if (!req.loggedIn && await invites.getTokenEmail(req.params.token)) {
    req.session[invites.sessionKey] = String(req.params.token)
  }

  controllerHelpers.redirect(res, req.loggedIn ? '/' : '/register')
}

// Remembers who referred a visitor, then sends them to the registration page.
// A link with a code only works while the code has not expired or run out of uses.
exports.referral = async (req, res) => {
  const { userslug, code } = req.params
  let maxAge = 7 * 24 * 60 * 60 * 1000

  if (code !== undefined && !req.loggedIn) {
    const data = await referrals.resolve(userslug, code)
    if (!data) {
      return res.status(400).render('400', { error: '[[invite:invalid-code]]' })
    }
    if (data.expires) maxAge = Math.min(maxAge, data.expires - Date.now())
  }

  if (!req.loggedIn) {
    // Kept in the session as well, where the check on new accounts (SSO included) can read it.
    if (code !== undefined) req.session[invites.referralSessionKey] = referrals.cookieValue(userslug, code)
    res.cookie(invites.cookieName, referrals.cookieValue(userslug, code), {
      maxAge,
      httpOnly: true,
      sameSite: 'lax',
      path: nconf.get('relative_path') || '/',
    })
  }

  controllerHelpers.redirect(res, req.loggedIn ? '/' : '/register')
}
