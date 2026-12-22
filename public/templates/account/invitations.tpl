<!-- IMPORT partials/account/header.tpl -->

<div id="userinvitations" class="d-flex flex-column gap-3">
	<h3 class="fw-semibold fs-5 mb-0">{{tx("invite:title")}}</h3>

	<div class="card">
		<div class="card-header"><i class="fa fa-link"></i> {{tx("invite:title-ref")}}</div>
		<div class="card-body">
			<a href="{reflink}" id="reflink" class="text-break" data-ajaxify="false">{reflink}</a>
		</div>
	</div>

	{{{ if viewInvited }}}
	<div class="card" id="referral-codes">
		<div class="card-header"><i class="fa fa-ticket"></i> {{tx("invite:title-codes")}}</div>
		<div class="card-body">
			<p>{{tx("invite:info-codes")}}</p>
			{{{ if isSelf }}}
			{{{ if !canInvite }}}
			<div class="alert alert-info mb-3">{{tx(inviteBlock)}}</div>
			{{{ else }}}
			<div class="d-flex flex-wrap align-items-end gap-2 mb-3">
				<div>
					<label class="form-label" for="referral-code-expires">{{tx("invite:code-expires-after")}}</label>
					<select class="form-select" id="referral-code-expires">
						{{{ each referralExpiryOptions }}}
						<option value="{./seconds}">{{tx(./label)}}</option>
						{{{ end }}}
					</select>
				</div>
				<div>
					<label class="form-label" for="referral-code-max-uses">{{tx("invite:code-max-uses")}}</label>
					<select class="form-select" id="referral-code-max-uses">
						{{{ each referralMaxUsesOptions }}}
						<option value="{./uses}">{{{ if ./uses }}}{./uses}{{{ else }}}{{tx("invite:no-limit")}}{{{ end }}}</option>
						{{{ end }}}
					</select>
				</div>
				<button type="button" class="btn btn-primary" id="referral-code-create">{{tx("invite:button-create-code")}}</button>
			</div>
			{{{ end }}}
			{{{ end }}}
			{{{ if hasReferralCodes }}}
			<div class="table-responsive">
				<table class="table mb-0">
					<thead>
						<tr>
							<th>{{tx("invite:code")}}</th>
							<th>{{tx("invite:code-uses")}}</th>
							<th>{{tx("invite:code-expires")}}</th>
							<th></th>
						</tr>
					</thead>
					<tbody>
						{{{ each referralCodes }}}
						<tr class="referral-code" data-code="{./code}">
							<td class="align-middle">
								<a href="{./link}" class="referral-code-link font-monospace" data-ajaxify="false">{./code}</a>
								{{{ if ./expired }}}<span class="badge text-bg-secondary">{{tx("invite:code-expired")}}</span>{{{ end }}}
								{{{ if ./usedUp }}}<span class="badge text-bg-secondary">{{tx("invite:code-used-up")}}</span>{{{ end }}}
							</td>
							<td class="align-middle">{./uses} / {{{ if ./maxUses }}}{./maxUses}{{{ else }}}&infin;{{{ end }}}</td>
							<td class="align-middle">{{{ if ./expires }}}<span class="referral-code-expires" data-time="{./expires}"></span>{{{ else }}}{{tx("invite:expiry-0")}}{{{ end }}}</td>
							<td class="text-end text-nowrap">
								{{{ if ./usable }}}<button type="button" class="referral-code-copy btn btn-sm btn-outline-secondary">{{tx("invite:button-copy")}}</button>{{{ end }}}
								<button type="button" class="referral-code-delete btn btn-sm btn-outline-danger">{{tx("invite:button-delete-code")}}</button>
							</td>
						</tr>
						{{{ end }}}
					</tbody>
				</table>
			</div>
			{{{ end }}}
		</div>
	</div>
	{{{ end }}}

	<div class="card">
		<div class="card-header"><i class="fa fa-chart-bar"></i> {{tx("invite:title-stats")}}</div>
		<div class="card-body">
			<strong>{{tx("invite:user-available")}}:</strong> <span class="invites-available">{invitesAvailable}</span>/<span class="invites-max">{maxInvites}</span>
			<br>
			<strong>{{tx("invite:user-pending")}}:</strong> <span class="invites-pending">{numInvitesPending}</span>
			<br>
			<strong>{{tx("invite:user-accepted")}}:</strong> <span class="invites-accepted">{numInvitesAccepted}</span>
		</div>
	</div>

	{{{ if isSelf }}}
	<div class="card">
		<div class="card-header"><i class="fa fa-envelope"></i> {{tx("invite:title-emails")}}</div>
		<div class="card-body">
			{{{ if !canInvite }}}
			<div class="alert alert-info mb-0">{{tx(inviteBlock)}}</div>
			{{{ else }}}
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
			{{{ end }}}
		</div>
	</div>
	{{{ end }}}

	{{{ if viewInvited }}}
	<div class="card">
		<div class="card-header"><i class="fa fa-user"></i> {{tx("invite:title-invited")}}</div>
		<div class="card-body">
			<p>{{tx("invite:info-invited")}}</p>
			<div class="table-responsive">
			<table class="table mb-0">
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
		</div>
	</div>
	{{{ end }}}

	<div class="card">
		<div class="card-header"><i class="fa fa-user"></i> {{tx("invite:title-accepted")}}</div>
		<div class="card-body">
			<p>{{tx("invite:info-accepted")}}</p>
			<div class="d-flex flex-wrap gap-3">
				{{{ each invitesAccepted }}}
				<a href="{config.relative_path}/user/{./userslug}" class="text-decoration-none">{{buildAvatar(invitesAccepted, "24px", true)}} {./username}</a>
				{{{ end }}}
			</div>
		</div>
	</div>

	{{{ if isInviteAdmin }}}
	<div class="card">
		<div class="card-header"><i class="fa fa-cog"></i> {{tx("invite:title-admin")}}</div>
		<div class="card-body" id="ui-admin">
			<label class="form-label" for="set-invites-amount">{{tx("invite:admin-set")}}</label>
			<div class="input-group mb-3">
				<input type="number" min="0" class="form-control" id="set-invites-amount" value="{maxInvites}">
				<button class="btn btn-primary" type="button" id="set-invites">{{tx("invite:button-set")}}</button>
			</div>
			<label class="form-label" for="give-invites-amount">{{tx("invite:admin-give")}}</label>
			<div class="input-group">
				<input type="number" min="1" class="form-control" id="give-invites-amount">
				<button class="btn btn-primary" type="button" id="give-invites">{{tx("invite:button-give")}}</button>
			</div>
		</div>
	</div>
	{{{ end }}}
</div>

<!-- IMPORT partials/account/footer.tpl -->
