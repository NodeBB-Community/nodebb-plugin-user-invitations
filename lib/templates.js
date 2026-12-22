// nodebb-plugin-user-invitations
// Per-group invitation email templates (issue #31). An administrator can give each group that
// invitations may name (#26) its own email subject and message. An invitation to that group is
// sent with them; an invitation without a group, or to a group without a template, uses the
// default email.

const translator = require.main.require('./src/translator')

const hash = require('./hash')

// Hash: group name -> JSON { subject, message }.
const TEMPLATES = 'invitation:group-templates'

exports.MAX_SUBJECT = 255
exports.MAX_MESSAGE = 5000

// The placeholders an administrator can use in a subject or message.
exports.placeholders = ['site', 'inviter', 'group']

function parse (value) {
  if (!value) return null
  try {
    const { subject, message } = JSON.parse(value)
    if (!subject && !message) return null
    return { subject: String(subject || ''), message: String(message || '') }
  } catch (err) {
    return null
  }
}

const clean = (text, max) => String(text || '').replace(/\r\n?/g, '\n').trim().slice(0, max)

// The template for group, or null.
exports.get = async group => (group ? parse(await hash.getField(TEMPLATES, group)) : null)

// The templates for several groups, as { [group]: { subject, message } }, only those that exist.
exports.getMany = async (names) => {
  if (!names.length) return {}
  const stored = await hash.getFields(TEMPLATES, names)
  const result = {}
  names.forEach((name) => {
    const template = parse(stored[name])
    if (template) result[name] = template
  })
  return result
}

// Store a group's template. An empty subject and message remove it.
exports.set = async (group, { subject, message } = {}) => {
  subject = clean(subject, exports.MAX_SUBJECT).replace(/\n/g, ' ')
  message = clean(message, exports.MAX_MESSAGE)
  if (!subject && !message) return hash.deleteFields(TEMPLATES, [group])
  await hash.setField(TEMPLATES, group, JSON.stringify({ subject, message }))
}

exports.remove = async (names) => {
  await hash.deleteFields(TEMPLATES, names)
}

exports.rename = async (oldName, newName) => {
  const value = await hash.getField(TEMPLATES, oldName)
  if (!value) return
  await hash.setField(TEMPLATES, newName, value)
  await hash.deleteFields(TEMPLATES, [oldName])
}

// Fill in {site}, {inviter} and {group}. Leave anything else in braces alone.
exports.fill = (text, values) => String(text || '').replace(/\{(\w+)\}/g, (match, name) =>
  (exports.placeholders.includes(name) && values[name] !== undefined ? String(values[name]) : match))

// NodeBB runs email subjects and bodies through the translator, so "[[" in an admin's text
// would be treated as a translation key. The subject is plain text (an HTML entity would show
// up as-is), so we split the brackets with a zero-width space instead.
exports.escapeTranslation = text => String(text || '').replace(/\[\[/g, '[​[').replace(/\]\]/g, ']​]')

// An email subject from a language key that takes the forum title. Passed as an argument, a title
// would be cut off at its first comma, and an apostrophe would arrive as "&#x27;".
exports.titleSubject = async (key, siteTitle, lang) =>
  (await translator.translate(`[[${key}, {site_title}]]`, lang)).replace('{site_title}', () => exports.escapeTranslation(siteTitle))
