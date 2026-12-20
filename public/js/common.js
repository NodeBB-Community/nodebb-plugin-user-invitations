'use strict'

// Shared by the profile page and the admin page: the invite box and the pending list.
define('user-invitations/common', ['alerts', 'translator', 'bootbox'], function (alerts, translator, bootbox) {
  const common = {}

  const parseEmails = text => (String(text).toLowerCase().replace(/[ \t]/g, '').match(/[^,;"\n\r]+@[^,;"\n\r]+\.[^,;"\n\r]+/g) || [])

  common.error = function (err) {
    alerts.alert({
      type: 'danger',
      alert_id: 'user-invitations-failed',
      title: '[[invite:failed-invitation]]',
      message: (err && err.message) || '',
      timeout: 10000
    })
  }

  common.alertResult = function (payload) {
    payload = payload || {}

    if (payload.available && payload.available.length) {
      alerts.alert({
        type: 'success',
        alert_id: 'user-invitations-success',
        title: '[[invite:success-invited]]',
        message: utils.escapeHTML(payload.available.join(', ')),
        timeout: 10000
      })
    }

    if (payload.unavailable && payload.unavailable.length) {
      alerts.alert({
        type: 'warning',
        alert_id: 'user-invitations-unavailable',
        title: '[[invite:already-invited]]',
        message: utils.escapeHTML(payload.unavailable.join(', ')),
        timeout: 10000
      })
    }

    if (payload.registered && payload.registered.length) {
      alerts.alert({
        type: 'warning',
        alert_id: 'user-invitations-registered',
        title: '[[invite:already-registered]]',
        message: utils.escapeHTML(payload.registered.join(', ')),
        timeout: 10000
      })
    }

    if (payload.failed && payload.failed.length) {
      alerts.alert({
        type: 'warning',
        alert_id: 'user-invitations-email-failed',
        title: '[[invite:email-failed]]',
        message: utils.escapeHTML(payload.failed.join(', ')),
        timeout: 0
      })
    }

    if (payload.error && payload.error.length) {
      alerts.alert({
        type: 'danger',
        alert_id: 'user-invitations-invalid',
        title: '[[invite:invalid-email]]',
        message: utils.escapeHTML(payload.error.join(', ')),
        timeout: 10000
      })
    }
  }

  common.confirm = function (key, callback) {
    translator.translate(key, function (text) {
      bootbox.confirm(text, function (ok) {
        if (ok) callback()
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
      const emails = parseEmails($('#new-user-invite-user').val())
      if (!emails.length) return

      const groupSelect = $('#new-user-invite-group')
      const group = groupSelect.val() || ''
      const groupName = group ? groupSelect.find('option:selected').text() : ''

      socket.emit(methods.send, { emails, group }, function (err, payload) {
        if (err) return common.error(err)

        // Invitations that could not be emailed are still recorded, so they are listed too.
        const pending = payload.available.concat(payload.failed || [])

        app.parseAndTranslate('partials/user-invitations/pending', {
          invitesPending: pending.map(email => ({ email, group, groupName }))
        }, function (html) {
          list.append(html)
          $('#new-user-invite-user').val('')
          common.alertResult(payload)
          onChange(pending.length, 0)
        })
      })
    })

    list.on('click', '.user-uninvite', function () {
      const row = $(this).closest('tr')

      socket.emit(methods.uninvite, { email: String(row.attr('data-email')) }, function (err) {
        if (err) return common.error(err)
        row.remove()
        onChange(0, 1)
      })
    })

    list.on('click', '.user-reinvite', function () {
      socket.emit(methods.reinvite, { email: String($(this).closest('tr').attr('data-email')) }, function (err, payload) {
        if (err) return common.error(err)
        common.alertResult(payload)
      })
    })
  }

  return common
})
