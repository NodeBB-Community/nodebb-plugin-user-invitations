<div class="flex-fill row justify-content-center">
	<div class="col-12 col-md-5 col-lg-4 px-md-0">
		<h2 class="tracking-tight fw-semibold text-center">{{tx("invite:login-link-title")}}</h2>

		{{{ if request }}}
		{{{ if sent }}}
		<div class="alert alert-success" role="alert">{{tx("invite:login-link-sent")}}</div>
		{{{ else }}}
		<div class="alert alert-info">{{tx("invite:login-link-info")}}</div>
		{{{ end }}}

		<div class="card card-body bg-light">
			<form method="post" action="{config.relative_path}/login/email">
				<div class="mb-3">
					<label class="form-label" for="email">{{tx("invite:email")}}</label>
					<input type="email" class="form-control" id="email" name="email" placeholder="{{tx("reset_password:enter-email-address")}}" autocomplete="email" required>
				</div>
				<input type="hidden" name="_csrf" value="{config.csrf_token}">
				<div class="d-grid">
					<button class="btn btn-primary" type="submit">{{tx("invite:login-link-send")}}</button>
				</div>
			</form>
		</div>
		{{{ end }}}

		{{{ if confirm }}}
		<div class="card card-body bg-light">
			<p>{{tx("invite:login-link-confirm", txEscape(username))}}</p>
			<form method="post" action="{config.relative_path}/login/email/{token}">
				<input type="hidden" name="_csrf" value="{config.csrf_token}">
				<div class="d-grid">
					<button class="btn btn-primary" type="submit">{{tx("global:login")}}</button>
				</div>
			</form>
		</div>
		{{{ end }}}

		{{{ if invalid }}}
		<div class="alert alert-danger" role="alert">{{tx("invite:login-link-invalid")}}</div>
		<a class="btn btn-outline-secondary" data-ajaxify="false" href="{config.relative_path}/login/email">{{tx("invite:login-link-send")}}</a>
		{{{ end }}}
	</div>
</div>
