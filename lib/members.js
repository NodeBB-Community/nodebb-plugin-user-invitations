// nodebb-plugin-user-invitations
// Who may invite. Sending invitations and making referral codes lets other people in, also with
// restricted registration, so a member needs a confirmed email for them. Otherwise anyone who
// knows an invited email could register with it, never confirm it, and make a referral code with
// no limit: everyone with that code's link could then register too. Unconfirmed accounts could
// also send invitation emails, with their username in them, from the forum's mail server.
// Administrators don't need one.

const db = require.main.require('./src/database')
const user = require.main.require('./src/user')

// User field holding the invited email of an account that got past restricted registration with an invited email but
// without the invitation link, until it confirms that email. Confirming another email (one the
// member does own) does not prove the invitation, so it does not let them invite (#116).
exports.UNPROVEN_FIELD = 'invitation:unproven'

// Why uid may not send invitations or make referral codes: a language key, or null if they may.
exports.getInviteBlock = async (uid) => {
  uid = parseInt(uid, 10)
  if (!(uid > 0)) return 'error:not-logged-in'
  const [fields, isAdmin, banned] = await Promise.all([
    db.getObjectFields(`user:${uid}`, ['email:confirmed', exports.UNPROVEN_FIELD]),
    user.isAdministrator(uid),
    user.bans.isBanned(uid)
  ])
  // A banned member's referral codes stop working while the ban lasts (#117).
  if (banned) return 'error:user-banned'
  if (isAdmin) return null
  if (fields && fields[exports.UNPROVEN_FIELD]) return 'invite:invited-email-not-confirmed'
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

exports.setUnproven = (uid, email) => db.setObjectField(`user:${uid}`, exports.UNPROVEN_FIELD, email)
exports.clearUnproven = uid => db.deleteObjectField(`user:${uid}`, exports.UNPROVEN_FIELD)

// The uids among these that are not banned. A banned member's pending invitations no longer let
// anyone in (#117): banning someone who handed out invitations to throwaway addresses should stop
// those, as it stops their referral codes.
exports.notBanned = async (uids) => {
  if (!uids.length) return []
  const banned = await user.bans.isBanned(uids)
  return uids.filter((uid, i) => !banned[i])
}
