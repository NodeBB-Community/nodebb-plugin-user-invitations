// nodebb-plugin-user-invitations
// Who may invite. Sending invitations and making referral codes lets other people in, also with
// restricted registration, so a member needs a confirmed email for them. Otherwise anyone who
// knows an invited email could register with it, never confirm it, and make a referral code with
// no limit: everyone with that code's link could then register too. Unconfirmed accounts could
// also send invitation emails, with their username in them, from the forum's mail server.
// Administrators don't need one.

const db = require.main.require('./src/database')
const user = require.main.require('./src/user')

// User field set on an account that got past restricted registration with an invited email but
// without the invitation link, until it confirms that email. Confirming another email (one the
// member does own) does not prove the invitation, so it does not let them invite (#116).
exports.UNPROVEN_FIELD = 'invitation:unproven'

// Why uid may not send invitations or make referral codes: a language key, or null if they may.
exports.getInviteBlock = async (uid) => {
  uid = parseInt(uid, 10)
  if (!(uid > 0)) return 'error:not-logged-in'
  const [fields, isAdmin] = await Promise.all([
    db.getObjectFields(`user:${uid}`, ['email:confirmed', exports.UNPROVEN_FIELD]),
    user.isAdministrator(uid)
  ])
  if (isAdmin) return null
  if (parseInt(fields && fields[exports.UNPROVEN_FIELD], 10) === 1) return 'invite:invited-email-not-confirmed'
  if (parseInt(fields && fields['email:confirmed'], 10) !== 1) return 'invite:email-not-confirmed'
  return null
}

exports.canInvite = async uid => !await exports.getInviteBlock(uid)

// Throw unless uid may send invitations and make referral codes.
exports.checkCanInvite = async (uid) => {
  if (!uid) throw new Error('[[error:not-logged-in]]')
  const block = await exports.getInviteBlock(uid)
  if (block) throw new Error(`[[${block}]]`)
}

exports.setUnproven = uid => db.setObjectField(`user:${uid}`, exports.UNPROVEN_FIELD, 1)
exports.clearUnproven = uid => db.deleteObjectField(`user:${uid}`, exports.UNPROVEN_FIELD)
