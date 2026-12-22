<div id="new-user-invite-group-templates" class="mb-3">
	{{{ each invitableGroups }}}
	{{{ if ./hasTemplate }}}
	<div class="group-template-preview card card-body bg-light hidden" data-group="{./name}">
		<p class="form-text mt-0">{{tx("invite:template-preview")}}</p>
		{{{ if ./templateSubject }}}<p class="fw-semibold mb-1">{{./templateSubject}}</p>{{{ end }}}
		{{{ if ./templateMessage }}}<p class="mb-0" style="white-space: pre-line;">{{./templateMessage}}</p>{{{ end }}}
	</div>
	{{{ end }}}
	{{{ end }}}
</div>
