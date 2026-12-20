'use strict'

define('forum/account/invitations', ['forum/account/header', 'user-invitations/common', 'alerts'], function (header, common, alerts) {
  const page = {}

  const add = (selector, amount) => {
    const el = $(selector)
    el.text(Math.max(0, (parseInt(el.text(), 10) || 0) + amount))
  }

  page.init = function () {
    header.init()

    common.init({
      send: 'plugins.invitation.send',
      reinvite: 'plugins.invitation.reinvite',
      uninvite: 'plugins.invitation.uninvite'
    }, function (sent, removed) {
      add('.invites-available', removed - sent)
      add('.invites-pending', sent - removed)
    })

    $('#reflink').on('click', function (e) {
      e.preventDefault()
      navigator.clipboard.writeText($(this).attr('href')).then(function () {
        alerts.success('[[invite:reflink-copied]]')
      })
    })

    $('.referral-code-expires').each(function () {
      $(this).text(new Date(parseInt($(this).attr('data-time'), 10)).toLocaleString())
    })

    $('#referral-code-create').on('click', function () {
      socket.emit('plugins.invitation.createCode', {
        expires: $('#referral-code-expires').val(),
        maxUses: $('#referral-code-max-uses').val()
      }, done)
    })

    $('#referral-codes').on('click', '.referral-code-copy', function () {
      const link = $(this).closest('tr').find('.referral-code-link').attr('href')
      navigator.clipboard.writeText(link).then(function () {
        alerts.success('[[invite:reflink-copied]]')
      })
    })

    $('#referral-codes').on('click', '.referral-code-link', function (e) {
      e.preventDefault()
      $(this).closest('tr').find('.referral-code-copy').trigger('click')
    })

    $('#referral-codes').on('click', '.referral-code-delete', function () {
      const code = $(this).closest('tr').attr('data-code')
      common.confirm('[[invite:confirm-delete-code]]', function () {
        socket.emit('plugins.invitation.deleteCode', { code }, done)
      })
    })

    $('#set-invites').on('click', function () {
      socket.emit('admin.invitation.setInvites', {
        uid: ajaxify.data.uid,
        invites: $('#set-invites-amount').val()
      }, done)
    })

    $('#give-invites').on('click', function () {
      socket.emit('admin.invitation.giveInvites', {
        uid: ajaxify.data.uid,
        amount: $('#give-invites-amount').val()
      }, done)
    })

    function done (err) {
      if (err) return alerts.error(err)
      ajaxify.refresh()
    }
  }

  return page
})
