// nodebb-plugin-user-invitations
// Passwordless login: a member asks for a login link, which is emailed to their confirmed address.

const crypto = require('crypto')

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

// How long a login link works.
const TOKEN_TTL = 15 * 60 * 1000
// How often one account can be sent a login link.
const COOLDOWN = 2 * 60 * 1000
const COOLDOWN_FIELD = 'invitation:login-link-sent'
// How many login links one IP address can ask for in IP_WINDOW (#105). Without this, anyone could
// have a link emailed to every member every COOLDOWN.
exports.IP_LIMIT = 5
const IP_WINDOW = 15 * 60 * 1000
// The IP is hashed, so the database does not keep a list of visitors' addresses.
const ipKey = ip => `invitation:login-requests:${crypto.createHash('sha256').update(String(ip || '')).digest('hex')}`
const TEMPLATE = 'user-invitations/login-email'

// Only a hash of the token is stored, so a database dump does not hold working links.
const tokenKey = token => `invitation:login:${crypto.createHash('sha256').update(String(token)).digest('hex')}`
const isToken = token => /^[a-f0-9]{64}$/.test(String(token || ''))
const linkUrl = token => `${nconf.get('url')}/login/email/${token}`

async function createToken (uid) {
  const token = crypto.randomBytes(32).toString('hex')
  const expires = Date.now() + TOKEN_TTL
  const key = tokenKey(token)

  await db.setObject(key, { uid, expires })
  await db.pexpireAt(key, expires)

  return token
}

// The uid a token logs in, or 0 if it is not valid.
async function readToken (token) {
  if (!isToken(token)) return 0

  const data = await db.getObject(tokenKey(token))
  const uid = parseInt(data && data.uid, 10)
  if (!uid || !(parseInt(data.expires, 10) > Date.now())) return 0

  return uid
}

// Email a login link to the account that owns this confirmed email, if there is one.
// Callers must not tell the visitor whether an account was found.
async function sendLink (email) {
  email = String(email || '').trim().toLowerCase()
  if (!utils.isEmailValid(email)) return

  const uid = parseInt(await user.getUidByEmail(email), 10)
  if (!uid) return

  const sent = parseInt(await db.getObjectField(`user:${uid}`, COOLDOWN_FIELD), 10) || 0
  if (sent > Date.now() - COOLDOWN) return
  await db.setObjectField(`user:${uid}`, COOLDOWN_FIELD, Date.now())

  const token = await createToken(uid)
  const siteTitle = meta.config.title || meta.config.browserTitle || 'NodeBB'

  await emailer.send('user-invitations-login', uid, {
    site_title: siteTitle,
    loginLink: linkUrl(token),
    minutes: TOKEN_TTL / 60000,
    subject: `[[invite:login-link-subject, ${siteTitle}]]`
  })
}

// Count a login-link request from ip. Returns false once ip has asked IP_LIMIT times in the window.
async function countRequest (ip) {
  const key = ipKey(ip)
  const count = parseInt(await db.incrObjectField(key, 'count'), 10)
  if (count === 1) await db.pexpireAt(key, Date.now() + IP_WINDOW)
  return count <= exports.IP_LIMIT
}

// A form POST must not be repeated by the redirect, so this answers with 303 See Other.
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
  render(req, res, { confirm: !!uid, invalid: !uid, token: uid ? req.params.token : '' })
}

// POST /login/email/:token
exports.login = async (req, res, next) => {
  if (!settings.isMagicLoginEnabled()) return next()

  const { token } = req.params
  const uid = await readToken(token)
  if (!uid) return render(req, res, { invalid: true })

  // A link works once.
  await db.delete(tokenKey(token))

  const [exists, canLoginIfBanned, canLogin] = await Promise.all([
    user.exists(uid),
    user.bans.canLoginIfBanned(uid),
    privileges.global.can('local:login', uid)
  ])
  if (!exists || !canLoginIfBanned || !canLogin) return render(req, res, { invalid: true })

  await authentication.doLogin(req, uid)
  winston.verbose(`[user-invitations] uid ${uid} logged in with an email link`)

  redirectAfterPost(res, '/')
}

// Hook: filter:login.build
// Adds a link to the email login page under the password field.
exports.loginBuild = async (data) => {
  const { req, res, templateData } = data
  if (!settings.isMagicLoginEnabled() || !templateData || !Array.isArray(templateData.loginFormEntry)) return data

  // The template prints this html as it is, so it is translated here.
  const config = (res && res.locals && res.locals.config) || await user.getSettings(req.uid)
  const text = await translator.translate('[[invite:login-link-ask]]', config.userLang || meta.config.defaultLang)

  templateData.loginFormEntry.push({
    styleName: 'user-invitations-login-link',
    label: '',
    html: `<a class="text-sm text-reset text-decoration-underline" data-ajaxify="false" href="${nconf.get('relative_path')}/login/email">${text}</a>`
  })

  return data
}
