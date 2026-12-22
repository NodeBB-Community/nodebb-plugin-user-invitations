'use strict'

define('admin/plugins/user-invitations', ['user-invitations/common', 'alerts'], function (common, alerts) {
  const page = {}

  const readTemplates = () => $('#group-templates .group-template').map(function () {
    return {
      group: $(this).attr('data-group'),
      subject: $(this).find('.template-subject').val(),
      message: $(this).find('.template-message').val()
    }
  }).get()

  // The per-group email templates (issue #31) are saved with the settings. Only the ones changed on
  // this page are sent, so saving doesn't undo what another administrator changed since it opened.
  let saved = []
  function saveTemplates (button, templates, callback) {
    const changed = templates.filter(function ({ group, subject, message }) {
      const before = saved.find(template => template.group === group)
      return !before || before.subject !== subject || before.message !== message
    })
    if (!changed.length) return callback()

    common.request(button, 'admin.invitation.saveTemplates', { templates: changed }, function (err) {
      if (err) return alerts.error(err)
      saved = templates
      showPreviews(templates, callback)
    })
  }

  // The template prints these raw, as the server escapes them. See escapeText in lib/controllers.js.
  const escapeText = text => utils.escapeHTML(text).replace(/\[\[/g, '&lsqb;&lsqb;').replace(/\]\]/g, '&rsqb;&rsqb;')

  // The previews under "Send Invitations" show the templates that were just saved.
  function showPreviews (templates, callback) {
    app.parseAndTranslate('partials/user-invitations/group-template', {
      invitableGroups: templates.map(function (template) {
        const templateSubject = escapeText(template.subject.trim())
        const templateMessage = escapeText(template.message.trim())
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

    saved = readTemplates()

    $('#save').on('click', function () {
      const button = this
      // The button is outside the form, so the browser doesn't check the number fields by itself.
      if (!$('#userinvitations')[0].reportValidity()) return

      const templates = readTemplates()
      common.request(button, 'admin.invitation.saveSettings', {
        restrictRegistration: $('#restrictRegistration').prop('checked'),
        magicLogin: $('#magicLogin').prop('checked'),
        inviteGroup: $('#inviteGroup').val(),
        defaultInvitations: $('#defaultInvitations').val(),
        emailLimit: $('#emailLimit').val(),
        emailSubject: $('#emailSubject').val()
      }, function (err) {
        if (err) return alerts.error(err)
        saveTemplates(button, templates, function () {
          alerts.success('[[invite:settings-saved]]')
        })
      })
    })

    $('#bulk-uninvite').on('click', function () {
      const button = this
      common.confirm('[[invite:confirm-uninvite-all]]', function () {
        common.request(button, 'admin.invitation.uninviteAll', {}, function (err) {
          if (err) return alerts.error(err)
          $('#pending-invites').empty()
        })
      })
    })

    $('#bulk-reinvite').on('click', function () {
      const button = this
      common.confirm('[[invite:confirm-resend-all]]', function () {
        common.request(button, 'admin.invitation.reinviteAll', {}, function (err, payload) {
          if (err) return alerts.error(err)
          common.alertResult(payload)
        })
      })
    })
  }

  return page
})
