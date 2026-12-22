<div class="acp-page-container">
	<!-- IMPORT admin/partials/settings/header.tpl -->

	<div class="row m-0">
		<div id="spy-container" class="col-12 col-md-8 px-0 mb-4" tabindex="0">
			<form role="form" id="userinvitations" autocomplete="off">
				<div class="mb-4">
					<h5 class="fw-bold tracking-tight settings-header">{{tx("invite:settings")}}</h5>

					<div class="form-check form-switch mb-3">
						<input id="restrictRegistration" class="form-check-input" type="checkbox" {{{ if restrictRegistration }}}checked{{{ end }}}>
						<label for="restrictRegistration" class="form-check-label">{{tx("invite:info-restrict")}}</label>
					</div>

					<div class="form-check form-switch mb-3">
						<input id="magicLogin" class="form-check-input" type="checkbox" {{{ if magicLogin }}}checked{{{ end }}}>
						<label for="magicLogin" class="form-check-label">{{tx("invite:info-magic-login")}}</label>
						<p class="form-text">{{tx("invite:info-magic-login-help")}}</p>
					</div>

					<div class="mb-3">
						<label class="form-label" for="inviteGroup">{{tx("invite:invite-group")}}</label>
						<select id="inviteGroup" class="form-select">
							{{{ each groups }}}
							<option value="{./name}" {{{ if ./selected }}}selected{{{ end }}}>{./displayName}</option>
							{{{ end }}}
						</select>
						<p class="form-text">{{tx("invite:info-invite-group")}}</p>
					</div>

					<div class="mb-3">
						<label class="form-label" for="defaultInvitations">{{tx("invite:default_invitations")}}</label>
						<input id="defaultInvitations" class="form-control" type="number" min="0" required value="{defaultInvitations}">
						<p class="form-text">{{tx("invite:info-default_invitations")}}</p>
					</div>

					<div class="mb-3">
						<label class="form-label" for="emailLimit">{{tx("invite:email-limit-setting")}}</label>
						<input id="emailLimit" class="form-control" type="number" min="0" required value="{emailLimit}">
						<p class="form-text">{{tx("invite:info-email-limit")}}</p>
					</div>

					<div class="mb-3">
						<label class="form-label" for="emailSubject">{{tx("invite:email-subject")}}</label>
						<input id="emailSubject" class="form-control" type="text" value="{{emailSubject}}" placeholder="{{tx("invite:placeholder-email-subject")}}">
						<p class="form-text">{{tx("invite:info-email-subject")}}</p>
					</div>
				</div>

				{{{ if invitableGroups.length }}}
				<div class="mb-4" id="group-templates">
					<h5 class="fw-bold tracking-tight settings-header">{{tx("invite:title-group-templates")}}</h5>

					<p class="form-text">{{tx("invite:info-group-templates")}} <code>{templatePlaceholders}</code></p>
					{{{ each invitableGroups }}}
					<div class="group-template border rounded p-3 mb-3" data-group="{./name}">
						<h6 class="fw-semibold">{./displayName}</h6>
						<label class="form-label" for="group-template-subject-{@index}">{{tx("invite:template-subject")}}</label>
						<input id="group-template-subject-{@index}" class="form-control mb-2 template-subject" type="text" maxlength="{maxSubject}" value="{{./templateSubject}}" placeholder="{{tx("invite:template-default")}}">
						<label class="form-label" for="group-template-message-{@index}">{{tx("invite:template-message")}}</label>
						<textarea id="group-template-message-{@index}" class="form-control template-message" rows="3" maxlength="{maxMessage}" placeholder="{{tx("invite:template-no-message")}}">{{./templateMessage}}</textarea>
					</div>
					{{{ end }}}
				</div>
				{{{ end }}}

				<div class="mb-4">
					<h5 class="fw-bold tracking-tight settings-header">{{tx("invite:title-emails")}}</h5>

					<label class="form-label" for="new-user-invite-user">{{tx("invite:info-emails")}}</label>
					<textarea id="new-user-invite-user" class="form-control mb-3" rows="5" placeholder="{{tx("invite:placeholder-emails")}}"></textarea>
					{{{ if invitableGroups.length }}}
					<label class="form-label" for="new-user-invite-group">{{tx("invite:invite-to-group")}}</label>
					<select id="new-user-invite-group" class="form-select mb-3">
						<option value="">{{tx("invite:no-extra-group")}}</option>
						{{{ each invitableGroups }}}
						<option value="{./name}">{./displayName}</option>
						{{{ end }}}
					</select>
					<!-- IMPORT partials/user-invitations/group-template.tpl -->
					{{{ end }}}
					<button type="button" class="btn btn-primary" id="new-user-invite-send">{{tx("invite:button-emails")}}</button>
				</div>

				<!-- IMPORT partials/user-invitations/referral-stats.tpl -->

				<div class="mb-4">
					<h5 class="fw-bold tracking-tight settings-header">{{tx("invite:title-invited")}}</h5>

					<p class="form-text">{{tx("invite:info-invited")}}</p>
					<div class="table-responsive">
					<table class="table">
						<thead>
							<tr>
								<th>{{tx("invite:email")}}</th>
								<th>{{tx("invite:group")}}</th>
								<th></th>
							</tr>
						</thead>
						<tbody id="pending-invites">
							<!-- IMPORT partials/user-invitations/pending.tpl -->
						</tbody>
					</table>
					</div>

					<button type="button" class="btn btn-outline-warning" id="bulk-uninvite">{{tx("invite:button-uninvite-all")}}</button>
					<button type="button" class="btn btn-outline-success" id="bulk-reinvite">{{tx("invite:button-resend-all")}}</button>
				</div>

				<div class="mb-4">
					<h5 class="fw-bold tracking-tight settings-header">{{tx("invite:title-accepted")}}</h5>

					<p class="form-text">{{tx("invite:info-accepted-admin")}}</p>
					{{{ if invitesAccepted.length }}}
					<div class="table-responsive">
					<table class="table" id="accepted-invites">
						<thead>
							<tr>
								<th>{{tx("invite:user")}}</th>
								<th>{{tx("invite:invited-by")}}</th>
								<th>{{tx("invite:joined")}}</th>
							</tr>
						</thead>
						<tbody>
							{{{ each invitesAccepted }}}
							<tr>
								<td class="align-middle">
									<a href="{config.relative_path}/user/{./userslug}" class="text-decoration-none">{{buildAvatar(invitesAccepted, "24px", true)}} {./username}</a>
								</td>
								<td class="align-middle">
									{{{ if ./invitedByAdmin }}}
									{{tx("invite:an-admin")}}
									{{{ else }}}
									<a href="{config.relative_path}/user/{./inviter.userslug}/invitations">{./inviter.username}</a>
									{{{ if ./referral }}}<span class="badge text-bg-light border">{{tx("invite:via-referral")}}</span>{{{ end }}}
									{{{ end }}}
								</td>
								<td class="align-middle"><span class="timeago" title="{./joindateISO}"></span></td>
							</tr>
							{{{ end }}}
						</tbody>
					</table>
					</div>
					{{{ if acceptedPager.show }}}
					<nav class="d-flex align-items-center gap-2 mb-3" aria-label="{{tx("invite:pages")}}">
						{{{ if acceptedPager.prev }}}<a class="btn btn-sm btn-outline-secondary" href="{acceptedPager.prev}#accepted-invites">&lsaquo; {{tx("invite:page-prev")}}</a>{{{ end }}}
						<span class="text-muted small">{{tx("invite:page-of", acceptedPager.page, acceptedPager.pageCount)}}</span>
						{{{ if acceptedPager.next }}}<a class="btn btn-sm btn-outline-secondary" href="{acceptedPager.next}#accepted-invites">{{tx("invite:page-next")}} &rsaquo;</a>{{{ end }}}
					</nav>
					{{{ end }}}
					{{{ else }}}
					<p class="text-muted">{{tx("invite:no-accepted")}}</p>
					{{{ end }}}
				</div>
			</form>
		</div>

		<!-- IMPORT admin/partials/settings/toc.tpl -->
	</div>
</div>
