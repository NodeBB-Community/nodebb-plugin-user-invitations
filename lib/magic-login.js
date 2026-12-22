// nodebb-plugin-user-invitations
// Passwordless login: a member asks for a login link, which is emailed to their confirmed address.

const crypto = require('crypto')
const net = require('net')

const nconf = require.main.require('nconf')
const winston = require.main.require('winston')

const db = require.main.require('./src/database')
const emailer = require.main.require('./src/emailer')
const meta = require.main.require('./src/meta')
const privileges = require.main.require('./src/privileges')
const translator = require.main.require('./src/translator')
const user = require.main.require('./src/user')
const utils = require.main.require('./src/utils')
const authentication = require.main.require('./src/controllers/authentication')
const controllerHelpers = require.main.require('./src/controllers/helpers')

const settings = require('./settings')
const templates = require('./templates')

// How long a login link works.
const TOKEN_TTL = 15 * 60 * 1000
// How often one account can be sent a login link.
const COOLDOWN = 2 * 60 * 1000
const cooldownKey = uid => `invitation:login-link-sent:${uid}`
// How many login links one IP address can ask for in IP_WINDOW (#105). Without this, anyone could
// have a link emailed to every member every COOLDOWN.
exports.IP_LIMIT = 5
const IP_WINDOW = 15 * 60 * 1000
// The IP is hashed, so the database does not keep a list of visitors' addresses.
const ipKey = ip => `invitation:login-requests:${crypto.createHash('sha256').update(ipRange(ip)).digest('hex')}`

// The address an IP is counted under. An IPv6 visitor usually has a whole /64 network to pick
// addresses from, so IPv6 addresses count by their first 64 bits. An IPv4 address written as IPv6
// (::ffff:1.2.3.4) counts as itself.
function ipRange (ip) {
  ip = String(ip || '').replace(/%.*$/, '')
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)
  if (mapped) return mapped[1]
  if (!net.isIPv6(ip)) return ip

  // Expand "::", counting an IPv4 tail (64:ff9b::1.2.3.4) as two groups.
  const groups = part => (part ? part.split(':').flatMap(group => (group.includes('.') ? ['0', '0'] : [group])) : [])
  const [head, tail] = ip.includes('::') ? ip.split('::') : [ip, null]
  const left = groups(head)
  const right = groups(tail)
  const full = tail === null ? left : left.concat(Array(8 - left.length - right.length).fill('0'), right)
  return `${full.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':')}::/64`
}
exports.ipRange = ipRange

// Count one use of key, forgotten ttl after the first. Returns the number of uses so far.
// The increment is one database step, so requests at the same moment are all counted.
async function countUse (key, ttl) {
  const count = parseInt(await db.incrObjectField(key, 'count'), 10)
  if (count === 1) await db.pexpireAt(key, Date.now() + ttl)
  return count
}
const TEMPLATE = 'user-invitations/login-email'

// Only a hash of the token is stored, so a database dump does not hold working links.
const tokenKey = token => `invitation:login:${crypto.createHash('sha256').update(String(token)).digest('hex')}`
const isToken = token => /^[a-f0-9]{64}$/.test(String(token || ''))
const linkUrl = token => `${nconf.get('url')}/login/email/${token}`

async function createToken (uid, email) {
  const token = crypto.randomBytes(32).toString('hex')
  const expires = Date.now() + TOKEN_TTL
  const key = tokenKey(token)

  await db.setObject(key, { uid, email, expires })
  await db.pexpireAt(key, expires)

  return token
}

// The uid a token logs in, or 0 if it is not valid.
async function readToken (token) {
  if (!isToken(token)) return 0

  const data = await db.getObject(tokenKey(token))
  const uid = parseInt(data && data.uid, 10)
  if (!uid || !(parseInt(data.expires, 10) > Date.now())) return 0
  // The link stops working once the account has another email.
  if (String(await user.getUserField(uid, 'email') || '').toLowerCase() !== data.email) return 0

  return uid
}

// Email a login link to the account that owns this confirmed email, if there is one.
// Callers must not tell the visitor whether an account was found.
async function sendLink (email) {
  email = String(email || '').trim().toLowerCase()
  if (!utils.isEmailValid(email)) return

  const uid = parseInt(await user.getUidByEmail(email), 10)
  if (!uid) return

  // Checked and counted in one step: requests for the same account at the same moment (from
  // many addresses) would otherwise all pass a check made before any of them was recorded.
  if (await countUse(cooldownKey(uid), COOLDOWN) > 1) return

  const token = await createToken(uid, email)
  const siteTitle = meta.config.title || meta.config.browserTitle || 'NodeBB'

  const { userLang } = await user.getSettings(uid)

  await emailer.send('user-invitations-login', uid, {
    site_title: siteTitle,
    loginLink: linkUrl(token),
    minutes: TOKEN_TTL / 60000,
    subject: await templates.titleSubject('invite:login-link-subject', siteTitle, userLang || meta.config.defaultLang)
  })
}

// Count a login-link request from ip. Returns false once ip has asked IP_LIMIT times in the window.
async function countRequest (ip) {
  return await countUse(ipKey(ip), IP_WINDOW) <= exports.IP_LIMIT
}

// Use 303 See Other so the browser doesn't resubmit the form after the redirect.
const redirectAfterPost = (res, path) => res.redirect(303, `${nconf.get('relative_path')}${path}`)

function render (req, res, data) {
  res.render(TEMPLATE, {
    title: '[[invite:login-link-title]]',
    breadcrumbs: controllerHelpers.buildBreadcrumbs([
      { text: '[[global:login]]', url: '/login' },
      { text: '[[invite:login-link-title]]' }
    ]),
    ...data
  })
}

// GET /login/email
exports.renderRequest = async (req, res, next) => {
  if (!settings.isMagicLoginEnabled()) return next()
  if (req.loggedIn) return controllerHelpers.redirect(res, '/')

  render(req, res, { request: true, sent: req.query.sent !== undefined })
}

// POST /login/email
exports.request = async (req, res, next) => {
  if (!settings.isMagicLoginEnabled()) return next()

  // Over the per-IP limit nothing is sent, but the answer is the same.
  if (await countRequest(req.ip)) {
    // Sent in the background so the response time does not show whether the email has an account.
    sendLink(req.body && req.body.email).catch((err) => {
      winston.warn(`[user-invitations] Could not send a login link: ${err.message}`)
    })
  } else {
    winston.verbose('[user-invitations] Too many login-link requests from one IP address.')
  }

  redirectAfterPost(res, '/login/email?sent=1')
}

// GET /login/email/:token
// Email scanners open links, so the link only shows a button; logging in takes a POST.
exports.renderConfirm = async (req, res, next) => {
  if (!settings.isMagicLoginEnabled()) return next()

  const uid = await readToken(req.params.token)
  // The page names the account, so someone sent a login link for another account (to log them in
  // as that account) can see that it isn't theirs.
  const username = uid ? await user.getUserField(uid, 'username') : ''
  render(req, res, { confirm: !!uid, invalid: !uid, token: uid ? req.params.token : '', username })
}

// POST /login/email/:token
exports.login = async (req, res, next) => {
  if (!settings.isMagicLoginEnabled()) return next()

  const { token } = req.params
  const uid = await readToken(token)
  // The page for the link says it no longer works. Shown from there, not in answer to the form.
  const invalid = () => redirectAfterPost(res, `/login/email/${encodeURIComponent(token)}`)
  if (!uid) return invalid()

  // A link works once, also when it is used several times at the same moment.
  if (await countUse(`${tokenKey(token)}:used`, TOKEN_TTL) > 1) return invalid()
  await db.delete(tokenKey(token))

  const [exists, canLoginIfBanned, canLogin] = await Promise.all([
    user.exists(uid),
    user.bans.canLoginIfBanned(uid),
    privileges.global.can('local:login', uid)
  ])
  if (!exists || !canLoginIfBanned || !canLogin) return invalid()

  await authentication.doLogin(req, uid)
  winston.verbose(`[user-invitations] uid ${uid} logged in with an email link`)

  redirectAfterPost(res, '/')
}

// Hook: filter:login.build
// Adds a link to the email login page under the password field.
exports.loginBuild = async (data) => {
  const { req, res, templateData } = data
  if (!settings.isMagicLoginEnabled() || !templateData || !Array.isArray(templateData.loginFormEntry)) return data

  // The template prints this html as-is, so translate it here.
  const config = (res && res.locals && res.locals.config) || await user.getSettings(req.uid)
  const text = await translator.translate('[[invite:login-link-ask]]', config.userLang || meta.config.defaultLang)

  templateData.loginFormEntry.push({
    styleName: 'user-invitations-login-link',
    label: '',
    html: `<a class="text-sm text-reset text-decoration-underline" href="${nconf.get('relative_path')}/login/email">${text}</a>`
  })

  return data
}
