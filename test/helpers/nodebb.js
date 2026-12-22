// Stand-ins for the NodeBB modules the plugin loads with require.main.require, so the tests
// run without a NodeBB install or a database.
//
// Use load() in each test to get a fresh copy of the plugin with fresh fakes:
//
//   const { load } = require('./helpers/nodebb')
//   const { lib, nodebb } = load({ settings: { restrictRegistration: 1 } })
//   await lib.invites.invite('a@example.com', 1)
//   nodebb.emails  // what the plugin tried to email
//
// To fake another NodeBB module, add it to the `modules` map in createNodeBB().

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')

const LIB = path.join(__dirname, '..', '..', 'lib')

// An in-memory version of the parts of NodeBB's database API the plugin uses.
function createDatabase () {
  const objects = new Map()
  const strings = new Map()
  const sortedSets = new Map()
  const sets = new Map()
  const expiries = new Map()

  const zset = (key) => {
    if (!sortedSets.has(key)) sortedSets.set(key, new Map())
    return sortedSets.get(key)
  }
  const set = (key) => {
    if (!sets.has(key)) sets.set(key, new Set())
    return sets.get(key)
  }
  const object = (key) => {
    if (!objects.has(key)) objects.set(key, {})
    return objects.get(key)
  }
  const inRange = (score, min, max) =>
    (min === '-inf' || score >= min) && (max === '+inf' || score <= max)

  return {
    objects,
    strings,

    async get (key) {
      return strings.has(key) ? strings.get(key) : null
    },
    async set (key, value) {
      strings.set(key, String(value))
    },
    async delete (key) {
      expiries.delete(key)
      strings.delete(key)
      objects.delete(key)
      sortedSets.delete(key)
      sets.delete(key)
    },
    async pexpireAt (key, time) {
      expiries.set(key, time)
    },
    async pttl (key) {
      return expiries.has(key) ? expiries.get(key) - Date.now() : -1
    },
    async scan ({ match }) {
      const pattern = new RegExp(`^${match.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
      return [...new Set([...strings.keys(), ...objects.keys(), ...sortedSets.keys(), ...sets.keys()])]
        .filter(key => pattern.test(key))
    },
    sortedSets,
    sets,

    async getObject (key) {
      return objects.has(key) ? { ...objects.get(key) } : null
    },
    async getObjectField (key, field) {
      const value = objects.has(key) ? objects.get(key)[field] : undefined
      return value === undefined ? null : value
    },
    async getObjectFields (key, fields) {
      const data = objects.get(key) || {}
      return Object.fromEntries(fields.map(field => [field, data[field] === undefined ? null : data[field]]))
    },
    async setObject (key, data) {
      Object.assign(object(key), data)
    },
    async setObjectField (key, field, value) {
      object(key)[field] = value
    },
    async deleteObjectFields (key, fields) {
      if (objects.has(key)) fields.forEach((field) => { delete objects.get(key)[field] })
    },
    async deleteObjectField (key, field) {
      if (objects.has(key)) delete objects.get(key)[field]
    },
    async getObjects (keys) {
      return keys.map(key => (objects.has(key) ? { ...objects.get(key) } : null))
    },
    async getObjectsFields (keys, fields) {
      return keys.map((key) => {
        const data = objects.get(key) || {}
        return Object.fromEntries(fields.map(field => [field, data[field] === undefined ? null : data[field]]))
      })
    },
    async decrObjectField (key, field) {
      const data = object(key)
      data[field] = (parseInt(data[field], 10) || 0) - 1
      return data[field]
    },
    async incrObjectField (key, field) {
      const data = object(key)
      data[field] = (parseInt(data[field], 10) || 0) + 1
      return data[field]
    },
    async incrObjectFieldBy (key, field, value) {
      const data = object(key)
      data[field] = (parseInt(data[field], 10) || 0) + parseInt(value, 10)
      return data[field]
    },
    async exists (key) {
      return strings.has(key) || objects.has(key) || sortedSets.has(key) || sets.has(key)
    },
    async deleteAll (keys) {
      keys.forEach((key) => {
        strings.delete(key)
        objects.delete(key)
        sortedSets.delete(key)
        sets.delete(key)
      })
    },

    async sortedSetAdd (key, score, value) {
      zset(key).set(String(value), Number(score))
    },
    async sortedSetCard (key) {
      return sortedSets.has(key) ? sortedSets.get(key).size : 0
    },
    async sortedSetsCard (keys) {
      return keys.map(key => (sortedSets.has(key) ? sortedSets.get(key).size : 0))
    },
    async sortedSetScores (key, values) {
      return values.map((value) => {
        const score = zset(key).get(String(value))
        return score === undefined ? null : score
      })
    },
    // Only what the plugin uses: the members of every set, ordered by the weighted sum of scores.
    async getSortedSetRevIntersect ({ sets, weights = [], start = 0, stop = -1 }) {
      const [first, ...rest] = sets.map(zset)
      return [...first.keys()]
        .filter(value => rest.every(other => other.has(value)))
        .map(value => [value, sets.reduce((sum, key, i) => sum + zset(key).get(value) * (weights[i] === undefined ? 1 : weights[i]), 0)])
        .sort((a, b) => b[1] - a[1])
        .map(([value]) => value)
        .slice(start, stop < 0 ? undefined : stop + 1)
    },
    async getSortedSetRange (key, start, stop) {
      const values = [...zset(key)].sort((a, b) => a[1] - b[1]).map(([value]) => value)
      return values.slice(start, stop < 0 ? undefined : stop + 1)
    },
    async getSortedSetRevRange (key, start, stop) {
      const values = [...zset(key)].sort((a, b) => b[1] - a[1]).map(([value]) => value)
      return values.slice(start, stop < 0 ? undefined : stop + 1)
    },
    async sortedSetRemove (key, value) {
      const values = Array.isArray(value) ? value : [value]
      values.forEach(v => zset(key).delete(String(v)))
    },
    async sortedSetScore (key, value) {
      const score = zset(key).get(String(value))
      return score === undefined ? null : score
    },
    async isSortedSetMember (key, value) {
      return zset(key).has(String(value))
    },
    async isSortedSetMembers (key, values) {
      return values.map(value => zset(key).has(String(value)))
    },
    async getSortedSetRangeByScore (key, start, count, min, max) {
      const values = [...zset(key)]
        .filter(([, score]) => inRange(score, min, max))
        .sort((a, b) => a[1] - b[1])
        .map(([value]) => value)
      return count < 0 ? values.slice(start) : values.slice(start, start + count)
    },
    async getSortedSetRangeWithScores (key, start, stop) {
      const values = [...zset(key)]
        .sort((a, b) => a[1] - b[1])
        .map(([value, score]) => ({ value, score }))
      return stop < 0 ? values.slice(start, values.length + stop + 1) : values.slice(start, stop + 1)
    },
    async sortedSetsRemoveRangeByScore (keys, min, max) {
      for (const key of keys) {
        for (const [value, score] of zset(key)) {
          if (inRange(score, min, max)) zset(key).delete(value)
        }
      }
    },

    async setAdd (key, value) {
      set(key).add(String(value))
    },
    async setRemove (key, value) {
      set(key).delete(String(value))
    },
    async setCount (key) {
      return set(key).size
    },
    async getSetMembers (key) {
      return [...set(key)]
    },
    async isSetMember (key, value) {
      return set(key).has(String(value))
    },
    async isSetMembers (key, values) {
      return values.map(value => set(key).has(String(value)))
    }
  }
}

// settings are the plugin's stored settings, with the emails invited from the admin page as
// invitedUsers. oldSettings is the JSON version 0.7.0 kept them all in.
function createNodeBB ({ settings: storedSettings = {}, oldSettings, config = {}, activePlugins = [] } = {}) {
  const db = createDatabase()
  const pubsub = new EventEmitter()

  const { invitedUsers = [], ...fields } = storedSettings
  db.setObject('settings:userinvitations', oldSettings === undefined ? fields : { v: '1.0.0', _: oldSettings })
  invitedUsers.forEach((email, i) => db.sortedSetAdd('invitation:admin', i + 1, email))

  const nodebb = {
    db,
    // Every call the plugin made that has a side effect outside the database.
    emails: [],
    logs: { info: [], warn: [], error: [], verbose: [] },
    groupJoins: [],
    rewardChecks: [],
    registeredHooks: [],
    firedHooks: [],
    routes: [],
    redirects: [],
    config: { url: 'http://forum.test', relative_path: '', secret: 'test-secret', ...config },
    emailError: null,
    uuids: 0
  }

  // Adds a user, stored the way NodeBB stores it: an object at user:<uid>.
  // A user added without an email stands for a member with a confirmed one, who may invite. Pass
  // an email (and 'email:confirmed': 1 if it is confirmed) for a user whose email matters.
  nodebb.addUser = (uid, fields = {}) => {
    const userslug = fields.userslug || `user${uid}`
    const data = {
      uid,
      username: userslug,
      userslug,
      joindate: Date.now() - (24 * 60 * 60 * 1000),
      ...(fields.email === undefined ? { 'email:confirmed': 1 } : {}),
      ...fields
    }
    db.objects.set(`user:${uid}`, data)
    db.sortedSetAdd('users:joindate', data.joindate, uid)
  }

  const getUser = uid => db.objects.get(`user:${uid}`)

  // Groups by name. addGroup(name, { system, private, hidden, members, owners }) adds one.
  nodebb.groups = new Map()
  nodebb.addGroup = (name, fields = {}) => {
    db.sortedSetAdd('groups:createtime', nodebb.groups.size + 1, name)
    nodebb.groups.set(name, {
      name,
      displayName: name,
      system: 0,
      private: 0,
      hidden: 0,
      members: [],
      owners: [],
      ...fields
    })
  }
  nodebb.addGroup('administrators', { system: 1 })
  nodebb.addGroup('registered-users', { system: 1 })
  nodebb.addGroup('guests', { system: 1 })
  nodebb.addGroup('spiders', { system: 1 })
  const groupData = ({ members, owners, ...data }) => ({ ...data })

  const user = {
    // A user added with { banned: true } is banned.
    bans: {
      async isBanned (uids) {
        const banned = uid => !!(getUser(uid) && getUser(uid).banned)
        return Array.isArray(uids) ? uids.map(banned) : banned(uids)
      },
      async canLoginIfBanned (uid) {
        return !(getUser(uid) && getUser(uid).banned)
      }
    },
    async isAdminOrGlobalMod (uid) {
      return !!(getUser(uid) && (getUser(uid).isAdmin || getUser(uid).isGlobalMod))
    },
    async getSettings (uid) {
      return { userLang: (getUser(uid) && getUser(uid).userLang) || 'en-GB' }
    },
    async getUserField (uid, field) {
      const data = getUser(uid)
      return data && data[field] !== undefined ? data[field] : null
    },
    async setUserField (uid, field, value) {
      await db.setObjectField(`user:${uid}`, field, value)
    },
    async getUserFields (uid, fields) {
      const data = getUser(uid) || {}
      return Object.fromEntries(fields.map(field => [field, data[field] === undefined ? null : data[field]]))
    },
    async getUsersFields (uids, fields) {
      return uids.map((uid) => {
        const data = getUser(uid)
        if (!data) return null
        return Object.fromEntries(fields.map(field => [field, data[field]]))
      })
    },
    async getUidByEmail (email) {
      for (const data of db.objects.values()) {
        if (data.uid && data.email === email) return data.uid
      }
      return null
    },
    async getUidByUserslug (slug) {
      for (const data of db.objects.values()) {
        if (data.userslug === slug) return data.uid
      }
      return null
    },
    async isAdministrator (uid) {
      return Boolean(getUser(uid) && getUser(uid).isAdmin)
    },
    email: {
      async available (email) {
        return ![...db.objects.values()].some(data => data.email === email)
      }
    }
  }

  const log = level => (message) => { nodebb.logs[level].push(message) }

  const modules = {
    nconf: { get: key => nodebb.config[key] },
    winston: { info: log('info'), warn: log('warn'), error: log('error'), verbose: log('verbose') },
    './src/database': db,
    './src/user': user,
    './src/utils': {
      // As loose as NodeBB's own: an "@" and no comma or semicolon.
      isEmailValid: email => typeof email === 'string' && !!email.length && email.includes('@') && !email.includes(',') && !email.includes(';'),
      generateUUID: () => {
        nodebb.uuids += 1
        return `uuid-${nodebb.uuids}`
      }
    },
    './src/meta': {
      config: { title: 'Test Forum', defaultLang: 'en-GB' },
      settings: {
        get: async hash => ({ ...await db.getObject(`settings:${hash}`) }),
        // Only plain values, which every database gives back the way they were stored.
        async set (hash, values, quiet) {
          assert.equal(quiet, true)
          for (const value of Object.values(values)) assert.ok(['string', 'number'].includes(typeof value))
          await db.setObject(`settings:${hash}`, { ...await db.getObject(`settings:${hash}`), ...values })
          pubsub.emit(`action:settings.set.${hash}`, values)
        }
      }
    },
    './src/pubsub': pubsub,
    './src/translator': {
      translate: async text => text,
      escape: text => typeof text === 'string' ? text.replace(/\[\[/g, '&lsqb;&lsqb;').replace(/\]\]/g, '&rsqb;&rsqb;') : text
    },
    validator: {
      escape: text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;')
    },
    './src/emailer': {
      async sendToEmail (template, email, language, params) {
        if (nodebb.emailError) throw nodebb.emailError
        nodebb.emails.push({ template, email, language, params })
      },
      // Emails to a user, such as the login link.
      async send (template, uid, params) {
        if (nodebb.emailError) throw nodebb.emailError
        nodebb.emails.push({ template, uid, params })
      }
    },
    './src/groups': {
      ephemeralGroups: ['guests', 'spiders', 'fediverse'],
      systemGroups: ['registered-users', 'verified-users', 'unverified-users', 'banned-users', 'administrators', 'Global Moderators'],
      isPrivilegeGroup: name => /^cid:(?:-?\d+|admin):privileges:[\w\-:]+$/.test(name),
      async join (group, uid) {
        nodebb.groupJoins.push({ group, uid })
      },
      async exists (name) {
        return nodebb.groups.has(name)
      },
      async getUserGroupMembership (set, uids) {
        return uids.map(uid => [...nodebb.groups.values()]
          .filter(group => group.members.includes(parseInt(uid, 10))).map(group => group.name))
      },
      async getGroupsData (names) {
        return names.map(name => (nodebb.groups.has(name) ? groupData(nodebb.groups.get(name)) : null))
      },
      async getGroupsFields (names, fields) {
        return names.map((name) => {
          const data = nodebb.groups.get(name)
          return data ? Object.fromEntries(fields.map(field => [field, data[field]])) : null
        })
      },
      ownership: {
        async isOwner (uid, name) {
          const group = nodebb.groups.get(name)
          return Boolean(group && group.owners.includes(parseInt(uid, 10)))
        }
      }
    },
    './src/rewards': {
      async checkConditionAndRewardUser (params) {
        nodebb.rewardChecks.push({ uid: params.uid, condition: params.condition, value: await params.method() })
      }
    },
    './src/plugins': {
      isActive: async id => activePlugins.includes(id),
      hooks: {
        fire (hook, params) {
          nodebb.firedHooks.push({ hook, params })
        },
        register (id, data) {
          nodebb.registeredHooks.push({ id, ...data })
        }
      }
    },
    './src/routes/helpers': {
      tryRoute: handler => handler,
      setupAdminPageRoute (router, route, ...handlers) {
        nodebb.routes.push({ type: 'admin', route, handlers })
      },
      setupPageRoute (router, route, ...handlers) {
        nodebb.routes.push({ type: 'page', route, handlers })
      }
    },
    './src/socket.io/admin': {},
    './src/socket.io/plugins': {},
    './src/controllers/helpers': {
      redirect (res, url) {
        nodebb.redirects.push(url)
        res.redirected = url
      },
      buildBreadcrumbs: crumbs => crumbs,
      async notAllowed (req, res) {
        res.notAllowed = true
      }
    },
    // Used by lib/magic-login.js, and by lib/invites.js to let admins create accounts.
    './src/privileges': {
      global: { can: async () => true },
      admin: { can: async (privilege, uid) => user.isAdministrator(uid) }
    },
    './src/controllers/authentication': {
      async doLogin (req, uid) {
        nodebb.logins = (nodebb.logins || []).concat(uid)
      }
    },
    './src/controllers/accounts/helpers': {
      async getUserDataByUserSlug (userslug, callerUid) {
        const uid = await user.getUidByUserslug(userslug)
        if (!uid) return null
        return { ...getUser(uid), isSelf: parseInt(uid, 10) === parseInt(callerUid, 10) }
      }
    }
  }

  nodebb.modules = modules
  return nodebb
}

// Loads a fresh copy of every file in lib/ against fresh fakes.
function load (options) {
  const nodebb = createNodeBB(options)

  require.main.require = (id) => {
    if (!Object.prototype.hasOwnProperty.call(nodebb.modules, id)) {
      throw new Error(`The tests have no fake for require.main.require('${id}'). Add one in test/helpers/nodebb.js.`)
    }
    return nodebb.modules[id]
  }

  Object.keys(require.cache)
    .filter(file => file.startsWith(LIB + path.sep))
    .forEach((file) => { delete require.cache[file] })

  const lib = {
    index: require(path.join(LIB, 'index')),
    invites: require(path.join(LIB, 'invites')),
    settings: require(path.join(LIB, 'settings')),
    startup: require(path.join(LIB, 'startup')),
    hash: require(path.join(LIB, 'hash')),
    sockets: require(path.join(LIB, 'sockets')),
    rewards: require(path.join(LIB, 'rewards')),
    controllers: require(path.join(LIB, 'controllers')),
    referrals: require(path.join(LIB, 'referrals')),
    templates: require(path.join(LIB, 'templates')),
    magicLogin: require(path.join(LIB, 'magic-login')),
    members: require(path.join(LIB, 'members'))
  }

  return { lib, nodebb }
}

// Loads the plugin and waits for its settings, as NodeBB does before static:app.load.
async function loadReady (options) {
  const loaded = load(options)
  await loaded.lib.settings.load()
  await loaded.lib.settings.migrate()
  return loaded
}

// A fake socket.io socket for calling socket methods.
const socket = uid => ({ uid })

// A visitor's session, which express-session can save. session.saved holds what was last saved.
function fakeSession () {
  const session = {}
  Object.defineProperty(session, 'saved', { value: {}, writable: true })
  Object.defineProperty(session, 'save', {
    value (callback) {
      setImmediate(() => {
        session.saved = { ...session }
        callback()
      })
    }
  })
  return session
}

module.exports = { fakeSession, load, loadReady, socket, createDatabase }
