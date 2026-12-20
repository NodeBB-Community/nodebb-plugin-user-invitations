<div class="mb-4">
	<h5 class="fw-bold tracking-tight settings-header">{{tx("invite:title-referral-stats")}}</h5>

	<p class="form-text">{{tx("invite:info-referral-stats")}}</p>
	{{{ if referralStats.length }}}
	<div class="table-responsive">
		<table class="table" id="referral-stats">
			<thead>
				<tr>
					<th>{{tx("invite:user")}}</th>
					<th class="text-end">{{tx("invite:user-pending")}}</th>
					<th class="text-end">{{tx("invite:stats-by-email")}}</th>
					<th class="text-end">{{tx("invite:stats-by-link")}}</th>
					<th class="text-end">{{tx("invite:stats-joined")}}</th>
					<th class="text-end">{{tx("invite:user-available")}}</th>
				</tr>
			</thead>
			<tbody>
				{{{ each referralStats }}}
				<tr>
					<td class="align-middle">
						<a href="{config.relative_path}/user/{./userslug}/invitations" class="text-decoration-none">{{buildAvatar(referralStats, "24px", true)}} {./username}</a>
					</td>
					<td class="align-middle text-end">{./pending}</td>
					<td class="align-middle text-end">{./invitations}</td>
					<td class="align-middle text-end">{./referrals}</td>
					<td class="align-middle text-end fw-semibold">{./accepted}</td>
					<td class="align-middle text-end">{./available}/{./max}</td>
				</tr>
				{{{ end }}}
			</tbody>
			<tfoot>
				<tr class="fw-semibold">
					<td>{{tx("invite:stats-total", referralTotals.inviters)}}</td>
					<td class="text-end">{referralTotals.pending}</td>
					<td class="text-end">{referralTotals.invitations}</td>
					<td class="text-end">{referralTotals.referrals}</td>
					<td class="text-end">{referralTotals.accepted}</td>
					<td></td>
				</tr>
			</tfoot>
		</table>
	</div>
	{{{ if statsPager.show }}}
	<nav class="d-flex align-items-center gap-2 mb-3" aria-label="{{tx("invite:pages")}}">
		{{{ if statsPager.prev }}}<a class="btn btn-sm btn-outline-secondary" href="{statsPager.prev}#referral-stats">&lsaquo; {{tx("invite:page-prev")}}</a>{{{ end }}}
		<span class="text-muted small">{{tx("invite:page-of", statsPager.page, statsPager.pageCount)}}</span>
		{{{ if statsPager.next }}}<a class="btn btn-sm btn-outline-secondary" href="{statsPager.next}#referral-stats">{{tx("invite:page-next")}} &rsaquo;</a>{{{ end }}}
	</nav>
	{{{ end }}}
	{{{ else }}}
	<p class="text-muted">{{tx("invite:no-referral-stats")}}</p>
	{{{ end }}}
</div>
