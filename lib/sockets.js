// nodebb-plugin-user-invitations
// Socket methods. NodeBB only lets administrators call the admin.* ones.

const groups = require.main.require('./src/groups')
const user = require.main.require('./src/user')

const invites = require('./invites')
const members = require('./members')
const referrals = require('./referrals')
const settings = require('./settings')
const templates = require('./templates')

const getEmail = (data) => {
  const email = String((data && data.email) || '').trim().toLowerCase()
  if (!email) throw new Error('[[error:invalid-data]]')
  return email
}

async function assertOwnInvite (uid, email) {
  if (!uid) throw new Error('[[error:not-logged-in]]')
  if (!await invites.hasInvited(uid, email)) throw new Error('[[invite:not-your-invite]]')
}

// The most emails one send may list (#106): each is looked up before the member's limit is known.
exports.MAX_USER_EMAILS = 100
exports.MAX_ADMIN_EMAILS = 1000

function checkEmailList (data, max) {
  if (!data || !Array.isArray(data.emails) || !data.emails.length) throw new Error('[[error:invalid-data]]')
  if (data.emails.length > max) throw new Error(`[[invite:too-many-emails, ${max}]]`)
}

exports.user = {
  send: async (socket, data) => {
    if (!socket.uid) throw new Error('[[error:not-logged-in]]')
    checkEmailList(data, exports.MAX_USER_EMAILS)
    await members.checkCanInvite(socket.uid)

    const group = await invites.checkGroup(data.group, socket.uid, false)

    return invites.withSendLock(socket.uid, async () => {
      const result = await invites.filterEmails(data.emails, socket.uid)
      const { available } = await invites.getUserInvitations(socket.uid)

      // The answer says which emails belong to an account, so an email that does counts like
      // one that is sent, against both limits. Both checks then fail or pass the same way
      // whether or not an email has an account, so members can't use Send to find out, for
      // free and without limit, which emails are registered.
      const checked = result.available.length + result.registered.length
      if (available < checked) throw new Error('[[invite:not-enough-invites]]')
      await invites.useEmails(socket.uid, checked)

      return invites.inviteAll(result, socket.uid, 0, group)
    })
  },

  reinvite: async (socket, data) => {
    const email = getEmail(data)
    await assertOwnInvite(socket.uid, email)
    await members.checkCanInvite(socket.uid)

    return invites.withSendLock(socket.uid, async () => {
      await invites.checkEmails(socket.uid, 1)
      await invites.checkCooldown(socket.uid)
      await invites.useEmails(socket.uid, 1)
      if (!await invites.sendEmail(email, socket.uid)) throw new Error('[[invite:email-failed]]')

      return { available: [email] }
    })
  },

  uninvite: async (socket, data) => {
    const email = getEmail(data)
    await assertOwnInvite(socket.uid, email)
    await invites.uninvite(email, socket.uid)
  },

  createCode: async (socket, data) => {
    await members.checkCanInvite(socket.uid)
    return referrals.create(socket.uid, data || {})
  },

  // Owners can delete their own codes, administrators anyone's.
  deleteCode: async (socket, data) => {
    if (!socket.uid) throw new Error('[[error:not-logged-in]]')
    const code = await referrals.get(data && data.code)
    if (!code) throw new Error('[[error:invalid-data]]')
    if (code.uid !== socket.uid && !await user.isAdministrator(socket.uid)) throw new Error('[[error:no-privileges]]')
    await referrals.remove(code.code)
  }
}

exports.admin = {
  send: async (socket, data) => {
    checkEmailList(data, exports.MAX_ADMIN_EMAILS)

    const group = await invites.checkGroup(data.group, socket.uid, true)
    // Sending the same list twice at once would email everyone twice, also from two administrators.
    return invites.withSendLock(invites.ADMIN_LOCK, async () => {
      const result = await invites.filterEmails(data.emails, 0)
      return invites.inviteAll(result, 0, socket.uid, group)
    })
  },

  reinvite: async (socket, data) => {
    const email = getEmail(data)
    if (!await invites.isInvitedByAdmin(email)) throw new Error('[[error:invalid-data]]')
    if (!await invites.sendEmail(email, 0)) throw new Error('[[invite:email-failed]]')

    return { available: [email] }
  },

  // Emails the mail server refused are reported as failed, like Send does (#88).
  reinviteAll: async () => invites.withSendLock(invites.ADMIN_LOCK, async () => {
    const emails = await settings.getAdminInvites()
    if (!emails.length) throw new Error('[[invite:no-pending-invites]]')
    const result = { available: [], failed: [] }
    for (const email of emails) {
      // Someone may have registered, or been uninvited, since the list was read.
      if (!await invites.isInvitedByAdmin(email)) continue
      result[await invites.sendEmail(email, 0) ? 'available' : 'failed'].push(email)
    }

    return result
  }),

  uninvite: async (socket, data) => {
    await invites.uninvite(getEmail(data), 0)
  },

  uninviteAll: async () => {
    for (const email of await settings.getAdminInvites()) await invites.uninvite(email, 0)
  },

  saveSettings: async (socket, data) => {
    if (!data) throw new Error('[[error:invalid-data]]')
    const inviteGroup = await invites.checkInviteGroup(data.inviteGroup, socket.uid)
    await settings.save({ ...data, inviteGroup })
  },

  // The per-group email templates (issue #31): [{ group, subject, message }]. A group left
  // empty loses its template.
  saveTemplates: async (socket, data) => {
    if (!data || !Array.isArray(data.templates)) throw new Error('[[error:invalid-data]]')
    const allowed = (await invites.getInvitableGroups(socket.uid, true)).map(group => group.name)
    const unknown = data.templates.map(({ group }) => group).filter(group => !allowed.includes(group))
    if (unknown.length && (await Promise.all(unknown.map(group => groups.exists(group)))).some(Boolean)) {
      throw new Error('[[invite:invalid-group]]')
    }
    // The others are saved also if a group was deleted or renamed while the page was open.
    for (const { group, subject, message } of data.templates) {
      if (allowed.includes(group)) await templates.set(group, { subject, message })
    }
    if (unknown.length) throw new Error('[[invite:template-group-gone]]')
  },

  setInvites: async (socket, data) => {
    if (!data || !parseInt(data.uid, 10)) throw new Error('[[error:invalid-data]]')
    await invites.setMax(parseInt(data.uid, 10), data.invites)
    // An administrator giving a member invitations vouches for them (#116).
    await members.clearUnproven(parseInt(data.uid, 10))
  },

  giveInvites: async (socket, data) => {
    const amount = invites.parseAmount(data && data.amount)
    if (!data || !parseInt(data.uid, 10) || !(amount > 0)) throw new Error('[[error:invalid-data]]')
    await invites.incMax(parseInt(data.uid, 10), amount)
    await members.clearUnproven(parseInt(data.uid, 10))
  }
}
