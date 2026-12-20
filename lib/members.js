// nodebb-plugin-user-invitations
// Who may invite. Sending invitations and making referral codes lets other people in, also with
// restricted registration, so a member needs a confirmed email for them. Otherwise anyone who
// knows an invited email could register with it, never confirm it, and make a referral code with
// no limit: everyone with that code's link could then register too. Unconfirmed accounts could
// also send invitation emails, with their username in them, from the forum's mail server.
// Administrators don't need one.

const user = require.main.require('./src/user')

exports.canInvite = async (uid) => {
  uid = parseInt(uid, 10)
  if (!(uid > 0)) return false
  const [confirmed, isAdmin] = await Promise.all([
    user.getUserField(uid, 'email:confirmed'),
    user.isAdministrator(uid)
  ])
  return isAdmin || parseInt(confirmed, 10) === 1
}

// Throw unless uid may send invitations and make referral codes.
exports.checkCanInvite = async (uid) => {
  if (!uid) throw new Error('[[error:not-logged-in]]')
  if (!await exports.canInvite(uid)) throw new Error('[[invite:email-not-confirmed]]')
}
