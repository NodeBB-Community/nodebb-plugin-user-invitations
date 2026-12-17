// nodebb-plugin-user-invitations
// Socket methods. NodeBB only lets administrators call the admin.* ones.

const invites = require('./invites')
const settings = require('./settings')

const getEmail = (data) => {
  const email = String((data && data.email) || '').trim().toLowerCase()
  if (!email) throw new Error('[[error:invalid-data]]')
  return email
}

async function assertOwnInvite (uid, email) {
  if (!uid) throw new Error('[[error:not-logged-in]]')
  if (await invites.getInviter(email) !== uid) throw new Error('[[invite:not-your-invite]]')
}

exports.user = {
  send: async (socket, data) => {
    if (!socket.uid) throw new Error('[[error:not-logged-in]]')
    if (!data || !Array.isArray(data.emails) || !data.emails.length) throw new Error('[[error:invalid-data]]')

    const group = await invites.checkGroup(data.group, socket.uid, false)
    const result = await invites.filterEmails(data.emails)
    const { available } = await invites.getUserInvitations(socket.uid)

    if (available < result.available.length) throw new Error('[[invite:not-enough-invites]]')

    for (const email of result.available) await invites.invite(email, socket.uid, 0, group)

    return result
  },

  reinvite: async (socket, data) => {
    const email = getEmail(data)
    await assertOwnInvite(socket.uid, email)
    await invites.checkCooldown(socket.uid)
    await invites.sendEmail(email, socket.uid)

    return { available: [email] }
  },

  uninvite: async (socket, data) => {
    const email = getEmail(data)
    await assertOwnInvite(socket.uid, email)
    await invites.uninvite(email, socket.uid)
  },
}

exports.admin = {
  send: async (socket, data) => {
    if (!data || !Array.isArray(data.emails) || !data.emails.length) throw new Error('[[error:invalid-data]]')

    const group = await invites.checkGroup(data.group, socket.uid, true)
    const result = await invites.filterEmails(data.emails)
    for (const email of result.available) await invites.invite(email, 0, socket.uid, group)

    return result
  },

  reinvite: async (socket, data) => {
    const email = getEmail(data)
    if (!invites.isInvitedByAdmin(email)) throw new Error('[[error:invalid-data]]')
    await invites.sendEmail(email, 0)

    return { available: [email] }
  },

  reinviteAll: async () => {
    const emails = settings.getAdminInvites()
    for (const email of emails) await invites.sendEmail(email, 0)

    return { available: emails }
  },

  uninvite: async (socket, data) => {
    await invites.uninvite(getEmail(data), 0)
  },

  uninviteAll: async () => {
    for (const email of settings.getAdminInvites()) await invites.uninvite(email, 0)
    await settings.setAdminInvites([])
  },

  saveSettings: async (socket, data) => {
    if (!data) throw new Error('[[error:invalid-data]]')
    await settings.save(data)
  },

  setInvites: async (socket, data) => {
    if (!data || !parseInt(data.uid, 10)) throw new Error('[[error:invalid-data]]')
    await invites.setMax(parseInt(data.uid, 10), data.invites)
  },

  giveInvites: async (socket, data) => {
    const amount = parseInt(data && data.amount, 10)
    if (!data || !parseInt(data.uid, 10) || !(amount > 0)) throw new Error('[[error:invalid-data]]')
    await invites.incMax(parseInt(data.uid, 10), amount)
  },
}
