// nodebb-plugin-user-invitations
// Pages.

const nconf = require.main.require('nconf')
const validator = require.main.require('validator')

const meta = require.main.require('./src/meta')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const accountHelpers = require.main.require('./src/controllers/accounts/helpers')
const controllerHelpers = require.main.require('./src/controllers/helpers')

const invites = require('./invites')
const members = require('./members')
const referrals = require('./referrals')
const settings = require('./settings')
const templates = require('./templates')

// Text an administrator typed, for a template to print raw. NodeBB 4.14 translates finished pages,
// so [[keys]] in the text have to be escaped too, or a form would show and save their translation.
const escapeText = text => translator.escape(validator.escape(String(text || '')))

// Each group with its email template (issue #31), if it has one.
async function withTemplates (groupList) {
  const stored = await templates.getMany(groupList.map(group => group.name))
  return groupList.map(group => ({
    ...group,
    templateSubject: escapeText(stored[group.name] && stored[group.name].subject),
    templateMessage: escapeText(stored[group.name] && stored[group.name].message),
    hasTemplate: !!stored[group.name]
  }))
}

// The ACP lists accepted invitations and the statistics a page at a time (#90).
exports.PER_PAGE = 50

const MAX_PAGE = 1e6
const pageNumber = value => Math.min(MAX_PAGE, Math.max(1, parseInt(value, 10) || 1))

// One page of a list as [page, data], the last one if the list got shorter than the page asked for.
async function getPage (getRows, value) {
  let page = pageNumber(value)
  const get = () => getRows((page - 1) * exports.PER_PAGE, page * exports.PER_PAGE - 1)
  let data = await get()
  const pageCount = Math.max(1, Math.ceil(data.count / exports.PER_PAGE))
  if (page > pageCount) {
    page = pageCount
    data = await get()
  }
  return [page, data]
}

// Previous/next links for one list on the ACP page, keeping the other list's page.
function pager (query, param, page, count) {
  const pageCount = Math.max(1, Math.ceil(count / exports.PER_PAGE))
  const link = (number) => {
    const params = new URLSearchParams()
    for (const key of ['statsPage', 'acceptedPage']) {
      const value = key === param ? number : pageNumber(query[key])
      if (value > 1) params.set(key, value)
    }
    const qs = params.toString()
    return `${nconf.get('relative_path')}/admin/plugins/user-invitations${qs ? `?${qs}` : ''}`
  }
  return {
    show: pageCount > 1,
    page,
    pageCount,
    prev: page > 1 ? link(page - 1) : '',
    next: page < pageCount ? link(page + 1) : ''
  }
}

// NodeBB lets anyone with the admin:settings privilege open /admin/plugins/*. This page lists
// invited emails and members' statistics, and only administrators can act on it, so only they
// can see it (#106).
exports.renderAdmin = async (req, res, next) => {
  if (!await user.isAdministrator(req.uid)) return controllerHelpers.notAllowed(req, res)

  // Invitations deleted in core's own list since the last check are revoked first (#84).
  await invites.reconcile()
  const inviteGroup = settings.getInviteGroup()
  const query = req.query || {}
  const adminInvites = await settings.getAdminInvites()
  const [groupChoices, invitableGroups, invitesPending, [acceptedPage, invitesAccepted], [statsPage, referralStats]] = await Promise.all([
    invites.getInviteGroupChoices(req.uid),
    invites.getInvitableGroups(req.uid, true),
    invites.describe(adminInvites, 0),
    getPage(invites.getAllAccepted, query.acceptedPage),
    getPage(invites.getReferralStats, query.statsPage)
  ])

  res.render('admin/plugins/user-invitations', {
    title: '[[invite:plugin-title]]',
    restrictRegistration: settings.isRestricted(),
    magicLogin: settings.isMagicLoginEnabled(),
    defaultInvitations: settings.getDefaultInvitations(),
    emailLimit: settings.getEmailLimit(),
    emailSubject: escapeText(settings.getEmailSubject()),
    // Administrators, Global Moderators and other system groups can't be picked (#87).
    groups: groupChoices.map(group => ({ ...group, selected: group.name === inviteGroup })),
    invitableGroups: await withTemplates(invitableGroups),
    templatePlaceholders: templates.placeholders.map(name => `{${name}}`).join(' '),
    maxSubject: templates.MAX_SUBJECT,
    maxMessage: templates.MAX_MESSAGE,
    canManageInvites: true,
    invitesPending,
    invitesAccepted: invitesAccepted.users,
    acceptedPager: pager(query, 'acceptedPage', acceptedPage, invitesAccepted.count),
    referralStats: referralStats.inviters,
    referralTotals: referralStats.totals,
    statsPager: pager(query, 'statsPage', statsPage, referralStats.count)
  })
}

exports.renderAccount = async (req, res, next) => {
  const { userslug } = req.params
  // Like NodeBB's own profile pages, which have lower-case addresses.
  if (userslug !== userslug.toLowerCase()) {
    return controllerHelpers.redirect(res, `/user/${encodeURIComponent(userslug.toLowerCase())}/invitations`)
  }
  const userData = await accountHelpers.getUserDataByUserSlug(userslug, req.uid, req.query)
  // Accounts from other servers (ActivityPub) have a URL as their uid. They can't invite anyone.
  if (!userData || !(Number(userData.uid) > 0)) return next()

  await invites.reconcile(userData.uid)
  const [invitations, isAdmin, codes, inviteBlock] = await Promise.all([
    invites.getUserInvitations(userData.uid),
    user.isAdministrator(req.uid),
    referrals.list(userData.uid, userData.userslug),
    userData.isSelf ? members.getInviteBlock(userData.uid) : 'invite:email-not-confirmed'
  ])
  const viewInvited = userData.isSelf || isAdmin
  const [invitableGroups, invitesPending] = await Promise.all([
    userData.isSelf ? invites.getInvitableGroups(userData.uid, false) : [],
    viewInvited ? invites.describe(invitations.pending, userData.uid) : []
  ])

  // Without a language, the translator uses the forum's default and not the reader's.
  // NodeBB only sets the config on a full page load, not when moving between pages.
  const config = (res.locals && res.locals.config) || await user.getSettings(req.uid)
  const title = await translator.translate('[[invite:title]]', config.userLang || meta.config.defaultLang)

  res.render('account/invitations', {
    ...userData,
    title: `${userData.username} - ${title}`,
    breadcrumbs: controllerHelpers.buildBreadcrumbs([
      { text: userData.username, url: `/user/${userData.userslug}` },
      { text: '[[invite:title]]' }
    ]),
    isInviteAdmin: isAdmin,
    // Members need a confirmed email to send invitations and make referral codes.
    canInvite: !inviteBlock,
    inviteBlock: inviteBlock ? `[[${inviteBlock}]]` : '',
    viewInvited,
    reflink: `${nconf.get('url')}/ref/${userData.userslug}`,
    maxInvites: invitations.max,
    invitesAvailable: invitations.available,
    numInvitesPending: invitations.pending.length,
    numInvitesAccepted: invitations.accepted.length,
    invitableGroups: await withTemplates(invitableGroups),
    // Uninvite and Resend act on the reader's own invitations, so an administrator doesn't get them here.
    canManageInvites: userData.isSelf,
    invitesPending,
    invitesAccepted: invitations.accepted,
    referralCodes: viewInvited ? codes : [],
    hasReferralCodes: viewInvited && codes.length > 0,
    referralExpiryOptions: referrals.expiryOptions.map(seconds => ({ seconds, label: `[[invite:expiry-${seconds}]]` })),
    referralMaxUsesOptions: referrals.maxUsesOptions.map(uses => ({ uses }))
  })
}

// A browser follows a redirect as soon as it hears of it, which can be before the session is saved,
// above all with PostgreSQL. The next page then starts a new session, without the invitation.
const saveSession = ({ session }) => new Promise((resolve, reject) => {
  session.save(err => err ? reject(err) : resolve())
})

// The link in an invitation email. Remembers the invitation in the session, so registering in
// this browser by any means (the form or an SSO provider) is allowed and credits the inviter.
exports.invitation = async (req, res) => {
  if (!req.loggedIn && await invites.getTokenEmail(req.params.token)) {
    req.session[invites.sessionKey] = String(req.params.token)
    await saveSession(req)
  }

  controllerHelpers.redirect(res, req.loggedIn ? '/' : '/register')
}

// Remembers who referred a visitor, then sends them to the registration page.
// A link with a code only works while the code has not expired or run out of uses.
exports.referral = async (req, res) => {
  const { userslug, code } = req.params
  let maxAge = 7 * 24 * 60 * 60 * 1000
  let owner = await referrals.getOwner(userslug)

  if (code !== undefined && !req.loggedIn) {
    const data = await referrals.resolve(userslug, code)
    if (!data) {
      return res.status(400).render('400', { error: '[[invite:invalid-code]]' })
    }
    owner = data.uid
    if (data.expires) maxAge = Math.min(maxAge, data.expires - Date.now())
  }

  if (!req.loggedIn) {
    // Kept in the session as well, where the check on new accounts (SSO included) can read it.
    const value = referrals.cookieValue(userslug, code, owner)
    if (code !== undefined) {
      req.session[invites.referralSessionKey] = value
      await saveSession(req)
    }
    res.cookie(invites.cookieName, value, {
      maxAge,
      httpOnly: true,
      sameSite: 'lax',
      // Only sent over https when the forum uses it, like NodeBB's session cookie (#106).
      secure: !!nconf.get('secure'),
      path: nconf.get('relative_path') || '/'
    })
  }

  controllerHelpers.redirect(res, req.loggedIn ? '/' : '/register')
}
