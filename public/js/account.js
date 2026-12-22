'use strict'

define('forum/account/invitations', ['forum/account/header', 'user-invitations/common', 'alerts'], function (header, common, alerts) {
  const page = {}
  // What was typed in the invite box before the page was refreshed.
  let draft = null

  const count = selector => parseInt($(selector).text(), 10) || 0

  page.init = function () {
    header.init()
    const url = ajaxify.currentPage

    common.init({
      send: 'plugins.invitation.send',
      reinvite: 'plugins.invitation.reinvite',
      uninvite: 'plugins.invitation.uninvite'
    }, function (sent, removed) {
      // The answer can come after the reader went to someone else's page.
      if (ajaxify.currentPage !== url) return
      const pending = Math.max(0, count('.invites-pending') + sent - removed)
      $('.invites-pending').text(pending)
      $('.invites-available').text(Math.max(0, count('.invites-max') - pending - count('.invites-accepted')))
    })

    if (draft && draft.url === ajaxify.currentPage) {
      $('#new-user-invite-user').val(draft.emails)
      $('#new-user-invite-group').val(draft.group).trigger('change')
    }
    draft = null

    $('#reflink').on('click', function (e) {
      e.preventDefault()
      common.copy($(this).attr('href'))
    })

    $('.referral-code-expires').each(function () {
      $(this).text(new Date(parseInt($(this).attr('data-time'), 10)).toLocaleString())
    })

    $('#referral-code-create').on('click', function () {
      common.request(this, 'plugins.invitation.createCode', {
        expires: $('#referral-code-expires').val(),
        maxUses: $('#referral-code-max-uses').val()
      }, refresh())
    })

    $('#referral-codes').on('click', '.referral-code-copy', function () {
      common.copy($(this).closest('tr').find('.referral-code-link').attr('href'))
    })

    $('#referral-codes').on('click', '.referral-code-link', function (e) {
      e.preventDefault()
      common.copy($(this).attr('href'))
    })

    $('#referral-codes').on('click', '.referral-code-delete', function () {
      const button = this
      const code = $(this).closest('tr').attr('data-code')
      common.confirm('[[invite:confirm-delete-code]]', function () {
        common.request(button, 'plugins.invitation.deleteCode', { code }, refresh())
      })
    })

    $('#set-invites').on('click', function () {
      common.request(this, 'admin.invitation.setInvites', {
        uid: ajaxify.data.uid,
        invites: $('#set-invites-amount').val()
      }, refresh())
    })

    $('#give-invites').on('click', function () {
      common.request(this, 'admin.invitation.giveInvites', {
        uid: ajaxify.data.uid,
        amount: $('#give-invites-amount').val()
      }, refresh())
    })

    // Shows the new state, unless the user has gone to another page before the answer came.
    function refresh () {
      return function (err) {
        if (err) return alerts.error(err)
        if (ajaxify.currentPage !== url) return
        const group = $('#new-user-invite-group').val() || ''
        draft = { url, emails: $('#new-user-invite-user').val() || '', group }
        ajaxify.refresh()
      }
    }
  }

  return page
})
