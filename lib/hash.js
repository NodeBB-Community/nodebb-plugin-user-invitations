// nodebb-plugin-user-invitations
// Database objects whose field names are emails or group names.
//
// On MongoDB, NodeBB stores a "$" in a field name as "＄", but doesn't turn it back when it reads
// the object. So a field with a "$" in its name was saved and then never found again.
// These functions ask for the name it is stored under, and give back the original one. Redis and
// PostgreSQL store the names as they are.

const nconf = require.main.require('nconf')

const db = require.main.require('./src/database')

const isMongo = () => nconf.get('database') === 'mongo'
const stored = field => (isMongo() ? String(field).replace(/\$/g, '＄') : field)
const original = field => (isMongo() ? field.replace(/＄/g, '$') : field)

exports.getField = (key, field) => db.getObjectField(key, stored(field))

// { [field]: value }, null for a field that isn't there.
exports.getFields = async (key, fields) => {
  if (!fields.length) return {}
  const data = await db.getObjectFields(key, fields.map(stored)) || {}
  return Object.fromEntries(fields.map(field => [field, data[stored(field)]]))
}

exports.getAll = async key => Object.fromEntries(
  Object.entries(await db.getObject(key) || {}).map(([field, value]) => [original(field), value]))

exports.setField = (key, field, value) => db.setObjectField(key, stored(field), value)

exports.deleteFields = async (key, fields) => {
  if (fields.length) await db.deleteObjectFields(key, fields.map(stored))
}
