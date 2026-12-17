'use strict';

define('admin/plugins/user-invitations', ['user-invitations/common', 'alerts'], function (common, alerts) {
	const page = {};

	page.init = function () {
		common.init({
			send: 'admin.invitation.send',
			reinvite: 'admin.invitation.reinvite',
			uninvite: 'admin.invitation.uninvite',
		});

		$('#accepted-invites .timeago').timeago();

		$('#save').on('click', function () {
			socket.emit('admin.invitation.saveSettings', {
				restrictRegistration: $('#restrictRegistration').prop('checked'),
				magicLogin: $('#magicLogin').prop('checked'),
				inviteGroup: $('#inviteGroup').val(),
				defaultInvitations: $('#defaultInvitations').val(),
				emailSubject: $('#emailSubject').val(),
			}, function (err) {
				if (err) return alerts.error(err);
				alerts.success('[[invite:settings-saved]]');
			});
		});

		$('#bulk-uninvite').on('click', function () {
			common.confirm('[[invite:confirm-uninvite-all]]', function () {
				socket.emit('admin.invitation.uninviteAll', {}, function (err) {
					if (err) return alerts.error(err);
					$('#pending-invites').empty();
				});
			});
		});

		$('#bulk-reinvite').on('click', function () {
			common.confirm('[[invite:confirm-resend-all]]', function () {
				socket.emit('admin.invitation.reinviteAll', {}, function (err, payload) {
					if (err) return alerts.error(err);
					common.alertResult(payload);
				});
			});
		});
	};

	return page;
});
