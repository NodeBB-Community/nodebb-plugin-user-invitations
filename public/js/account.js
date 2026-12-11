'use strict';

define('forum/account/invitations', ['forum/account/header', 'user-invitations/common', 'alerts'], function (header, common, alerts) {
	const page = {};

	const add = (selector, amount) => {
		const el = $(selector);
		el.text(Math.max(0, (parseInt(el.text(), 10) || 0) + amount));
	};

	page.init = function () {
		header.init();

		common.init({
			send: 'plugins.invitation.send',
			reinvite: 'plugins.invitation.reinvite',
			uninvite: 'plugins.invitation.uninvite',
		}, function (sent, removed) {
			add('.invites-available', removed - sent);
			add('.invites-pending', sent - removed);
		});

		$('#reflink').on('click', function (e) {
			e.preventDefault();
			navigator.clipboard.writeText($(this).attr('href')).then(function () {
				alerts.success('[[invite:reflink-copied]]');
			});
		});

		$('#set-invites').on('click', function () {
			socket.emit('admin.invitation.setInvites', {
				uid: ajaxify.data.uid,
				invites: $('#set-invites-amount').val(),
			}, done);
		});

		$('#give-invites').on('click', function () {
			socket.emit('admin.invitation.giveInvites', {
				uid: ajaxify.data.uid,
				amount: $('#give-invites-amount').val(),
			}, done);
		});

		function done(err) {
			if (err) return alerts.error(err);
			ajaxify.refresh();
		}
	};

	return page;
});
