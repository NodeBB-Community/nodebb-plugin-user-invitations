'use strict'

define('admin/plugins/user-invitations', ['user-invitations/common', 'alerts'], function (common, alerts) {
  const page = {}

  // The per-group email templates (issue #31) are saved with the settings.
  function saveTemplates (callback) {
    const templates = $('#group-templates .group-template').map(function () {
      return {
        group: $(this).attr('data-group'),
        subject: $(this).find('.template-subject').val(),
        message: $(this).find('.template-message').val()
      }
    }).get()
    if (!templates.length) return callback()

    socket.emit('admin.invitation.saveTemplates', { templates }, function (err) {
      if (err) return alerts.error(err)
      showPreviews(templates, callback)
    })
  }

  // The previews under "Send Invitations" show the templates that were just saved.
  function showPreviews (templates, callback) {
    app.parseAndTranslate('partials/user-invitations/group-template', {
      invitableGroups: templates.map(function (template) {
        const templateSubject = template.subject.trim()
        const templateMessage = template.message.trim()
        return { name: template.group, templateSubject, templateMessage, hasTemplate: !!(templateSubject || templateMessage) }
      })
    }, function (html) {
      $('#new-user-invite-group-templates').replaceWith(html)
      $('#new-user-invite-group').trigger('change')
      callback()
    })
  }

  page.init = function () {
    common.init({
      send: 'admin.invitation.send',
      reinvite: 'admin.invitation.reinvite',
      uninvite: 'admin.invitation.uninvite'
    })

    $('#accepted-invites .timeago').timeago()

    $('#save').on('click', function () {
      socket.emit('admin.invitation.saveSettings', {
        restrictRegistration: $('#restrictRegistration').prop('checked'),
        magicLogin: $('#magicLogin').prop('checked'),
        inviteGroup: $('#inviteGroup').val(),
        defaultInvitations: $('#defaultInvitations').val(),
        emailLimit: $('#emailLimit').val(),
        emailSubject: $('#emailSubject').val()
      }, function (err) {
        if (err) return alerts.error(err)
        saveTemplates(function () {
          alerts.success('[[invite:settings-saved]]')
        })
      })
    })

    $('#bulk-uninvite').on('click', function () {
      common.confirm('[[invite:confirm-uninvite-all]]', function () {
        socket.emit('admin.invitation.uninviteAll', {}, function (err) {
          if (err) return alerts.error(err)
          $('#pending-invites').empty()
        })
      })
    })

    $('#bulk-reinvite').on('click', function () {
      common.confirm('[[invite:confirm-resend-all]]', function () {
        socket.emit('admin.invitation.reinviteAll', {}, function (err, payload) {
          if (err) return alerts.error(err)
          common.alertResult(payload)
        })
      })
    })
  }

  return page
})
