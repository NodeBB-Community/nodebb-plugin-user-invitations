# TODO

## Deeper integration with NodeBB's native invitations

Since #62, the plugin copies its pending invitations into core's invitation list (Registration
Queue → Invitations) and sets core's `invitedBy` user field. It still runs its own invitation flow
next to core's. Possible next steps:

- **Send through core.** Send invitations with `user.sendInvitationEmail()`, so they use core's
  token links (`/register?token=…`), expiry (`inviteExpiration`) and `groupsToJoin`. That makes
  them work with `registrationType: invite-only`. The plugin would only add per-user limits,
  rewards, referral links and the account page.
- **Count core invitations.** Treat invitations sent with core's own Invite button as "invited" for
  the plugin's registration restriction and acceptance handling (invite group, accepted list,
  rewards). Core keeps them in `invitation:invited:<email>`.
- **Follow deletions in core's table.** Core fires no hook when an invitation is deleted in its
  table, so the plugin records each mirror it writes (`invitation:mirrors`) and revokes a pending
  invitation whose mirror is gone (#84). It checks on startup and when the ACP page or an
  Invitations page loads, so a deleted invitation stays usable until then. An upstream hook (for
  example `action:user.invite.delete`) would let it revoke at once.
- **Use core's hook.** Listen for `action:user.invite` to record invitations sent through core in
  the plugin's per-user counts.
- **One limit setting.** Decide how the plugin's per-user `invitesmax` relates to core's
  `maximumInvites`, and use only one of them.
- **Admin invitations.** Record which admin sent each admin-page invitation, so older invitations
  can be mirrored too. Today they are kept as a bare email list.
