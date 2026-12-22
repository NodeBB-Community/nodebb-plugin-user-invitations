# NodeBB User Invitations

Lets forum members email invitations to new users, gives each member a referral link, and can limit registration to invited emails.

Requires NodeBB 4.14 or later: on older versions the text on the plugin's pages is blank. For NodeBB 1.x, use version 0.6.0.

## Installation

Install `nodebb-plugin-user-invitations` from the "Install Plugins" page in the ACP, or with npm:

```
npm install nodebb-plugin-user-invitations
```

Then activate the plugin and rebuild and restart NodeBB.

## Sending invitations

Each member has an "Invitations" page in their profile menu. From there they can:

- send invitations to a list of emails, up to their limit. Only plain addresses are accepted, such as `friend@example.com`, not `Friend <friend@example.com>`
- resend an invitation (once every 5 minutes) or take it back
- copy their referral link, `/ref/<userslug>`. Whoever opened it is still counted for them if they change their username before that person registers
- create referral codes, each with its own link `/ref/<userslug>/<code>`, an optional expiry time and an optional number of uses, and see how often each was used or delete it
- see who accepted their invitations

Members need a confirmed email to send invitations and create referral codes; administrators don't. A referral code stops working while its owner has no confirmed email. With restricted registration, an account that got in with an invited email but without the link must confirm that email, not another one, before it can invite: confirming an email of its own doesn't show it was invited. An administrator who sets or gives that member invitations on their Invitations page lifts this. While a member is banned, their referral codes and the links in their pending invitations don't work, and with restricted registration their invited emails don't let anyone register; they work again if the ban is lifted. Otherwise someone who registered with an invited email they don't own (see the limits of restricted registration below) could make a code without a use limit and let anyone in, and new accounts could send invitation emails from the forum's mail server before confirming anything.

An invitation counts against the member's limit while it is pending and once it is accepted. If an invited user deletes their account, the invitation is given back.

If the mail server refuses an invitation, it is still recorded as pending, and the sender is shown which emails were not sent so they can use "Resend" later. Gmail and similar personal mail accounts throttle large batches, so for sending many invitations at once use a transactional email service (such as Amazon SES, Mailgun or SendGrid) in NodeBB's email settings.

Administrators can send invitations from "Plugins > User Invitations" in the ACP, up to 1000 at once (members up to 100). These are not tied to a member and have no limit. Only administrators can open that page, not other staff with the "Settings" admin privilege. On a member's Invitations page, administrators can also set the member's limit or give them more invitations.

Pending invitations are also listed in NodeBB's own Invitations table (ACP > Manage > Registration Queue). Deleting one there revokes it: the plugin notices the next time NodeBB starts, the plugin's ACP page loads, or the inviter's Invitations page loads. Admin-page invitations from before the plugin listed them there can only be revoked from the plugin's page.

## Accepting an invitation

Each invitation email has its own link, `/invitation/<token>`. Opening it remembers the invitation for that browser session and goes on to the registration page. Whoever then creates an account in that browser, with NodeBB's form or with a single sign-on (SSO) plugin, takes up the invitation straight away, whatever email they use, or if the SSO provider gives none. The link works once, for one account: if several sign-ups use it at the same moment, only the first one gets the invitation (with restricted registration, the others are refused). It stops working when the invitation is removed. Opening the link does not use it up, so email scanners that open links do no harm. The database only keeps a hash of each link's token, also with a registration waiting in the approval queue.

An invitation is also accepted when someone registers with the invited email without the link **and confirms it**. NodeBB does not store an email on an account until it is confirmed, so an invitation stays pending until then.

Someone who follows a referral link and registers is counted for the member who owns the link straight away. Referral links are not limited: each referral gives the member one more invitation to make up for the one it uses. If the referred account is deleted, that extra invitation is taken back. Someone who registers with an invited email is credited to the invitation once they confirm it, not to a referral link they also followed.

With NodeBB's admin approval queue (Registration type "Admin Approval"), the invitation link and referral link are kept with the queued registration and credited when an administrator accepts it.

A referral code's link stops working once the code expires, runs out of uses or is deleted. A use is counted when the account is created, in the same step as the check, so a code admits no more accounts than its limit, also with SSO sign-ups or several registrations at the same moment. Administrators can see and delete any member's codes on that member's Invitations page.

## Settings

In "Plugins > User Invitations" in the ACP:

- **Restrict registration**: only invited people can create an account, with the registration form or an SSO plugin. A new account needs one of: the invitation link opened in the same browser, a working referral code's link, or an invited email. Without a link the email is checked on the step of registration that asks for it, and an email is then required; an SSO sign-up must then come with an invited email from the provider. The plain `/ref/<userslug>` link does not get around the restriction.
- **Add invited users to group**: the group that invited and referred users join. Administrators, Global Moderators and the other system groups can't be picked, except `registered-users`. If the group is renamed the setting follows it; if it is deleted the setting goes back to `registered-users`.
- **Default user invitations**: how many invitations each member can send. Members whose limit was set by an administrator, a reward or a referral they brought in keep their own number when this changes.
- **Invitation emails per member per day**: how many invitation emails (sends and resends) a member may send in 24 hours, 20 by default; 0 means no limit. Taking an invitation back gives the invitation back, but not the email, so the forum's mail server can't be used to send unlimited emails. Administrators have no limit. An email that already belongs to an account counts as well, against the daily emails and the member's invitations, because Send tells the member that it does: otherwise Send could be used to check, without limit, which emails have an account. With 0 (no daily limit) only the member's invitations limit those checks.

- **Log in with an email link**: adds "Email me a login link" to the login page. See below.

### Logging in with an email link

When this setting is on, members can log in without a password from `/login/email`:

- The member enters their email. If it is the confirmed email of an account, NodeBB emails a link to it. The page says the same thing whether or not an account was found.
- The link works once and expires after 15 minutes. One account is sent at most one link every 2 minutes, also when many requests for it arrive at once, and one IP address can ask for at most 5 links every 15 minutes. IPv6 addresses are counted by their /64 network, as one visitor usually has all of it. Past that limit the page answers the same way but sends nothing.
- Opening the link shows the account's username and a "Login" button, so someone sent a link to another account can tell. Email scanners that open links do not use them up.
- Banned members, and members without the "Local Login" privilege, cannot log in with a link.

Anyone who can read a member's email can log in as them, so turn this on only if your forum can send email. Two-factor authentication plugins still ask for their second factor after the link is used.

### Limits of restricted registration

- Use this setting, not NodeBB's own "Invite Only" registration types (ACP > Settings > Users). Those only accept NodeBB's own invitation links, so this plugin's invitation and referral links don't work with them.
- Accounts created by an administrator (ACP, API, accepting the registration queue) or from the command line are not checked.
- Registering with an invited email but without the link does not prove that the person owns the invited email. Until they confirm it they are in NodeBB's `unverified-users` group, so use that group's privileges, or "Require email confirmation" in the ACP, to limit what unconfirmed accounts can do. Until then they can't send invitations or create referral codes either, even after confirming a different email.
- Only one account at a time can register with an invited email without the link. Until it confirms the email (or is deleted, or confirms another email), a second sign-up with the bare email is refused; the invitation link and referral codes still work. So someone who knows an invited email can create one unconfirmed account with it, and keep the real invitee from registering with the bare email until that account is removed. The real invitee can still use the link in their invitation email. Admins can find the account in "Manage > Users" and delete it.

## Rewards

The plugin adds to "Extend > Rewards":

- the condition **Accepted Invitations**, the number of invitations and referrals a member has had accepted
- the reward **Give Invitations**, which raises a member's limit

If `nodebb-rewards-essentials` is not active, the plugin also provides the usual comparisons (`>`, `>=`, `<`, `<=`, `string:`).

## Hooks for other plugins

### `action:user-invitations.referred`

Fired when a new user joins through an invitation or a referral link: when an invitation is accepted (the account is created with the invitation link, or the invited email is confirmed), or when a referral is credited (when the account is created with a referral code's link, or at the first login after registering through `/ref/<userslug>`). It is fired once per new user.

```js
{
  uid: 12,                          // the new user
  referrerUid: 3,                   // the member who invited or referred them, or 0 for an invitation sent from the ACP
  method: 'invitation',             // 'invitation' or 'link'
  email: 'new@example.com',         // the invited email, or null for a referral link
}
```

Example, in your plugin's `plugin.json`:

```json
{ "hook": "action:user-invitations.referred", "method": "onReferred" }
```

```js
exports.onReferred = async ({ uid, referrerUid, method }) => {
  if (!referrerUid) return
  // reward referrerUid, add uid to a group, ...
}
```

## Upgrading from 0.7.0

Invitations, accepted invitations, limits and settings are kept, and moved to the new format the first time NodeBB starts. If you run more than one NodeBB process, stop them all before you upgrade. What changes:

- Pending invitations sent by members are added to NodeBB's own Invitations table (ACP > Manage > Registration Queue).
- Members need a confirmed email to send invitations.
- Members can send 20 invitation emails a day. Change this with "Invitation emails per member per day"; 0 means no limit.
- "Add invited users to group" can't name a system group other than `registered-users`. If it did, invited users join `registered-users` until you pick another group.
- Invitation emails sent by 0.7.0 have no personal link. The people who got them can still register with the invited email, or you can resend the invitation to give them a link.
- With restricted registration, an account that registered with an invited email and hasn't confirmed it holds that email: nobody else can register with it, and the account can't invite until it confirms the email.

## Upgrading from 0.6.0

Invitations, accepted invitations, limits and settings are kept. Two things behave differently on NodeBB 4:

- Invitations are accepted when the email is confirmed, not at registration.
- With restricted registration on, registering without an email is refused. In 0.6.0 it was let through.

0.6.0 saved the default limit on a member the first time their invitations were read. Those members keep that number when the default changes; an administrator can change it on the member's Invitations page.

## Translations

The plugin is in English (`en-GB`, `en-US`), German (`de`), Spanish (`es`), Galician (`gl`) and Polish (`pl`). The German, Spanish, Galician and Polish files only cover the strings of the first versions, about a third of them: newer parts of the plugin (referral codes, group templates, email login, the ACP statistics) show in English there. Translations are welcome: copy the missing keys from `public/language/en-GB/invite.json`. `npm test` checks that no language file has keys `en-GB` lacks and that `en-US` is complete.

## Development

Run the tests with `npm test`. They need Node 22 or later and nothing else: no NodeBB
install and no database. `test/helpers/nodebb.js` stands in for the NodeBB modules the
plugin loads, with an in-memory database. Each test calls `loadReady()` to get a fresh copy
of the plugin. If the plugin starts using another NodeBB module, add a fake for it there.

The code style is [standard](https://standardjs.com). Run `npm install`, then check it with
`npm run lint` and fix what can be fixed automatically with `npm run lint:fix`. CI runs the
linter as well as the tests, so a pull request needs both to pass.

## License

CC0 or MIT.
