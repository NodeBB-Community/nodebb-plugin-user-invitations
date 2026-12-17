{{{ each invitesPending }}}
<tr class="invite" data-email="{./email}">
	<td class="align-middle"><span class="email">{./email}</span></td>
	<td class="align-middle"><span class="group">{./groupName}</span></td>
	<td class="text-end text-nowrap">
		<button type="button" class="user-uninvite btn btn-sm btn-outline-warning">{{tx("invite:button-uninvite")}}</button>
		<button type="button" class="user-reinvite btn btn-sm btn-outline-success">{{tx("invite:button-resend")}}</button>
	</td>
</tr>
{{{ end }}}
