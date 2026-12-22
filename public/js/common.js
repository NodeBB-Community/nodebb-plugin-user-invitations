'use strict'

// Shared by the profile page and the admin page: the invite box and the pending list.
define('user-invitations/common', ['alerts', 'translator', 'bootbox'], function (alerts, translator, bootbox) {
  const common = {}

  // The emails in a text, separated by commas, semicolons, spaces or new lines. Names around them,
  // as in "Ann Lee" <ann@example.com>, are left out, and so are characters nobody can see.
  const parseEmails = text => [...new Set(String(text).toLowerCase()
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
    .split(/[\s,;<>()"]+/)
    .map(word => word.replace(/^(mailto:|['[])+|['\].:]+$/g, ''))
    .filter(word => word.includes('@')))]
  common.parseEmails = parseEmails

  // A long list would push the close button of an alert off the screen.
  const listEmails = emails => utils.escapeHTML(emails.slice(0, 10).join(', ')) +
    (emails.length > 10 ? ` (+${emails.length - 10})` : '')

  common.error = function (err) {
    alerts.alert({
      type: 'danger',
      alert_id: 'user-invitations-failed',
      title: '[[invite:failed-invitation]]',
      message: (err && err.message) || '',
      timeout: 10000
    })
  }

  // Call a socket method for a button, which stays disabled until the answer, so a double click
  // doesn't do it twice. While the connection is down nothing is sent: socket.io would keep it and
  // send it later, when the user may have given up or tried again. If the connection drops first,
  // there is no answer, so the user is told and the button works again.
  common.request = function (button, method, data, callback) {
    button = $(button)
    if (button.prop('disabled')) return
    if (!socket.connected) return alerts.error('[[invite:not-connected]]')

    let finished = false
    const finish = function () {
      finished = true
      socket.off('disconnect', lost)
      button.prop('disabled', false)
    }
    const lost = function () {
      if (finished) return
      finish()
      alerts.error('[[invite:connection-lost]]')
    }

    button.prop('disabled', true)
    socket.once('disconnect', lost)
    socket.emit(method, data, function (err, result) {
      if (finished) return
      finish()
      callback(err, result)
    })
  }

  // Copy a link. Browsers only offer navigator.clipboard on https and localhost.
  common.copy = function (text) {
    const copied = () => alerts.success('[[invite:reflink-copied]]')
    const failed = () => alerts.error('[[invite:copy-failed]]')
    if (navigator.clipboard) return navigator.clipboard.writeText(text).then(copied, failed)

    const field = $('<textarea readonly style="position: fixed; opacity: 0;"></textarea>').val(text).appendTo('body')
    field.trigger('select')
    const ok = document.execCommand('copy')
    field.remove()
    if (ok) copied()
    else failed()
  }

  common.alertResult = function (payload) {
    payload = payload || {}

    if (payload.available && payload.available.length) {
      alerts.alert({
        type: 'success',
        alert_id: 'user-invitations-success',
        title: '[[invite:success-invited]]',
        message: listEmails(payload.available),
        timeout: 10000
      })
    }

    if (payload.unavailable && payload.unavailable.length) {
      alerts.alert({
        type: 'warning',
        alert_id: 'user-invitations-unavailable',
        title: '[[invite:already-invited]]',
        message: listEmails(payload.unavailable),
        timeout: 10000
      })
    }

    if (payload.registered && payload.registered.length) {
      alerts.alert({
        type: 'warning',
        alert_id: 'user-invitations-registered',
        title: '[[invite:already-registered]]',
        message: listEmails(payload.registered),
        timeout: 10000
      })
    }

    if (payload.failed && payload.failed.length) {
      alerts.alert({
        type: 'warning',
        alert_id: 'user-invitations-email-failed',
        title: '[[invite:email-failed]]',
        message: listEmails(payload.failed),
        timeout: 0
      })
    }

    if (payload.error && payload.error.length) {
      alerts.alert({
        type: 'danger',
        alert_id: 'user-invitations-invalid',
        title: '[[invite:invalid-email]]',
        message: listEmails(payload.error),
        timeout: 10000
      })
    }
  }

  // Ask before doing something. A second click before the answer doesn't ask again, and the question
  // goes away when the reader leaves the page.
  let asking = false
  common.confirm = function (key, callback) {
    if (asking) return
    asking = true
    let dialog = null
    let left = false
    const leave = function () {
      left = true
      done()
      if (dialog) dialog.modal('hide')
    }
    const done = function () {
      asking = false
      $(window).off('action:ajaxify.start', leave)
    }
    $(window).on('action:ajaxify.start', leave)
    translator.translate(key, function (text) {
      if (left) return
      dialog = bootbox.confirm(text, function (ok) {
        if (ok) callback()
      })
      dialog.on('hidden.bs.modal', function () {
        // After leaving, another page may be asking something.
        if (!left) done()
      })
      // A dialog that is still opening can't be closed yet.
      dialog.on('shown.bs.modal', function () {
        if (left) dialog.modal('hide')
      })
    })
  }

  // methods: socket method names for send, reinvite and uninvite.
  // onChange(sent, removed): called after the pending list changes.
  common.init = function (methods, onChange) {
    const list = $('#pending-invites')
    onChange = onChange || function () {}

    // Show the email message of the picked group, if it has one (issue #31).
    $('#new-user-invite-group').on('change', function () {
      const group = String($(this).val() || '')
      $('#new-user-invite-group-templates .group-template-preview').each(function () {
        $(this).toggleClass('hidden', $(this).attr('data-group') !== group)
      })
    })

    $('#new-user-invite-send').on('click', function () {
      const button = this
      const field = $('#new-user-invite-user')
      const typed = field.val()
      const emails = parseEmails(typed)
      if (!emails.length) return alerts.error('[[invite:no-emails]]')

      const groupSelect = $('#new-user-invite-group')
      const group = groupSelect.val() || ''
      const groupName = group ? groupSelect.find('option:selected').text() : ''

      common.request(button, methods.send, { emails, group }, function (err, payload) {
        if (err) return common.error(err)

        // Invitations that could not be emailed are still recorded, so they are listed too.
        const pending = payload.available.concat(payload.failed || [])

        app.parseAndTranslate('partials/user-invitations/pending', {
          canManageInvites: true,
          invitesPending: pending.map(email => ({ email, group, groupName }))
        }, function (html) {
          // An invitation withdrawn in another tab can still be listed here.
          const old = list.find('tr').filter(function () {
            return pending.includes($(this).attr('data-email'))
          }).remove().length
          list.append(html)
          // Keep what was typed while the invitations were being sent, and the emails to correct.
          if (field.val() === typed) field.val((payload.error || []).join(', '))
          common.alertResult(payload)
          onChange(pending.length, old)
        })
      })
    })

    list.on('click', '.user-uninvite', function () {
      const row = $(this).closest('tr')

      common.request(this, methods.uninvite, { email: String(row.attr('data-email')) }, function (err) {
        if (err) return common.error(err)
        row.remove()
        onChange(0, 1)
      })
    })

    list.on('click', '.user-reinvite', function () {
      common.request(this, methods.reinvite, { email: String($(this).closest('tr').attr('data-email')) }, function (err, payload) {
        if (err) return common.error(err)
        common.alertResult(payload)
      })
    })
  }

  return common
})
