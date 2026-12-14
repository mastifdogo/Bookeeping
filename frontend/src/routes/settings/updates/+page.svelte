<script lang="ts">
	import { onDestroy } from 'svelte';
	import ErrorNotice from '#lib/components/ErrorNotice.svelte';
	import { api, unwrap, type UpdateInfo, type UpdateSchedule } from '#lib/api/client.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const zones: string[] = (() => {
		try {
			return Intl.supportedValuesOf('timeZone');
		} catch {
			return [browserZone];
		}
	})();

	// svelte-ignore state_referenced_locally
	let info = $state<UpdateInfo>(data.info);
	// The form edits a copy; a never-saved schedule starts in the browser's time zone.
	function formFrom(i: UpdateInfo): UpdateSchedule {
		const s = { ...i.schedule, days: [...i.schedule.days] };
		if (i.status === null && !s.enabled && s.timezone === 'UTC') s.timezone = browserZone;
		return s;
	}
	// svelte-ignore state_referenced_locally
	let form = $state<UpdateSchedule>(formFrom(data.info));
	let busy = $state(false);
	let error = $state<unknown>(null);
	let saved = $state(false);

	const running = $derived(info.status?.state === 'running');
	const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');

	function toggleDay(d: number) {
		form.days = form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d].sort();
	}

	async function save(e: SubmitEvent) {
		e.preventDefault();
		error = null;
		saved = false;
		busy = true;
		try {
			info = unwrap(await api().PUT('/system/update/schedule', { body: form }));
			form = formFrom(info);
			saved = true;
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}

	// While a check runs, refresh every few seconds.
	let timer: ReturnType<typeof setInterval> | undefined;
	function poll() {
		clearInterval(timer);
		let rounds = 0;
		timer = setInterval(async () => {
			rounds++;
			try {
				info = unwrap(await api().GET('/system/update'));
			} catch {
				// the server may be restarting or rebooting; keep trying
			}
			if ((rounds > 3 && !running) || rounds > 600) clearInterval(timer);
		}, 3000);
	}
	onDestroy(() => clearInterval(timer));

	// Following Ledger's repository after a rename on GitHub (same repository only).
	let editingRepo = $state(false);
	let repoInput = $state('');
	let repoSaved = $state('');
	async function saveRepo(e: SubmitEvent) {
		e.preventDefault();
		error = null;
		repoSaved = '';
		busy = true;
		try {
			info = unwrap(await api().PUT('/system/update/repo', { body: { repo: repoInput } }));
			repoSaved = `Updates now come from ${info.repo.current}.`;
			editingRepo = false;
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}

	// Reboot: the root updater does it; wait for the server to go away and come back.
	let rebooting = $state<'idle' | 'waiting' | 'back'>('idle');
	let rebootTimer: ReturnType<typeof setInterval> | undefined;
	onDestroy(() => clearInterval(rebootTimer));
	async function rebootNow() {
		if (!confirm('Reboot the container now? Ledger is unavailable for a minute or two while it restarts.')) return;
		error = null;
		busy = true;
		try {
			info = unwrap(await api().POST('/system/update/reboot'));
			rebooting = 'waiting';
			let wentDown = false;
			let rounds = 0;
			clearInterval(rebootTimer);
			rebootTimer = setInterval(async () => {
				rounds++;
				try {
					const next = unwrap(await api().GET('/system/update'));
					if (wentDown) {
						info = next;
						rebooting = 'back';
						clearInterval(rebootTimer);
					}
				} catch {
					wentDown = true;
				}
				if (rounds > 200) clearInterval(rebootTimer);
			}, 3000);
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}

	// A read-only GitHub token, for when the repository is private. The updater keeps it; the page never sees it again.
	let tokenInput = $state('');
	let tokenError = $state<unknown>(null);
	const tokenState = $derived(info.github_token_pending ? 'pending' : (info.status?.github_token ?? null));
	async function saveToken(e: SubmitEvent | null, clear = false) {
		e?.preventDefault();
		tokenError = null;
		busy = true;
		try {
			info = unwrap(await api().PUT('/system/update/token', { body: clear ? { clear: true } : { token: tokenInput } }));
			tokenInput = '';
			poll();
		} catch (err) {
			tokenError = err;
		} finally {
			busy = false;
		}
	}

	async function checkNow() {
		error = null;
		busy = true;
		try {
			info = unwrap(await api().POST('/system/update/check'));
			poll();
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}
</script>


<div class="card">
	<p style="margin-top:0">
		Installed version: <strong>{info.current_version}</strong>
		{#if info.server_version !== info.current_version}
			<span class="muted" title="Releases since {info.server_version} only changed the pages: they were replaced under the running server, with no backup, no restart and no downtime.">(server {info.server_version}, pages {info.current_version})</span>
		{/if}
		{#if info.status?.latest_version}
			<span class="muted">· latest on GitHub: {info.status.latest_version}</span>
		{/if}
	</p>
	{#if repoSaved}<div class="notice ok">{repoSaved}</div>{/if}
	{#if editingRepo}
		<form class="repo-edit" onsubmit={saveRepo}>
			<input bind:value={repoInput} required aria-label="Ledger's repository" placeholder="owner/name or https://github.com/owner/name" />
			<button class="primary" disabled={busy}>Save</button>
			<button type="button" onclick={() => (editingRepo = false)}>Cancel</button>
		</form>
		<p class="muted small">
			For when Ledger's repository was renamed or moved on GitHub. Only the same repository is accepted (GitHub keeps its id
			across renames), because the updater installs from it with full rights.
		</p>
	{:else}
		<p class="small">
			Updates come from <a href="https://github.com/{info.repo.current}" target="_blank" rel="noreferrer">github.com/{info.repo.current}</a>
			{#if info.updater_installed}<button class="link" onclick={() => ((editingRepo = true), (repoInput = info.repo.current))}>Change</button>{/if}
			{#if info.repo.current !== info.repo.installed}<span class="muted">(renamed from {info.repo.installed})</span>{/if}
		</p>
	{/if}
	{#if !info.updater_installed}
		<div class="notice error">
			Automatic updates aren't set up on this server. They are installed with the release (<code>deploy/install.sh</code>).
		</div>
	{:else}
		{#if info.status}
			<p>
				{#if info.status.state === 'running'}<span class="badge warn">Running</span>
				{:else if info.status.state === 'error'}<span class="badge danger">Failed</span>
				{:else if info.status.state === 'ok'}<span class="badge ok">OK</span>{/if}
				{info.status.message}
			</p>
			<p class="muted small">
				Last run: {fmt(info.status.started_at)} ({info.status.trigger ?? '—'})
				{#if info.status.finished_at}· finished {fmt(info.status.finished_at)}{/if}
			</p>
		{:else}
			<p class="muted">The updater hasn't run yet.</p>
		{/if}
		<p class="muted small">Next scheduled run: {info.next_run_at ? fmt(info.next_run_at) : 'none (schedule off)'}</p>
		<button onclick={checkNow} disabled={busy || running || rebooting === 'waiting'}>Check for updates now</button>
		<span class="muted small">Installs a newer release if there is one. Reboots only if it installed one (and reboot isn't set to never).</span>
		<div class="reboot">
			<button class="danger" onclick={rebootNow} disabled={busy || running || rebooting === 'waiting'}>Reboot now</button>
			<span class="muted small">Restarts the whole container, PostgreSQL included.</span>
		</div>
		{#if rebooting === 'waiting'}
			<div class="notice">Rebooting… This page carries on once the server is back.</div>
		{:else if rebooting === 'back'}
			<div class="notice ok">The server is back up.</div>
		{/if}
	{/if}
</div>

{#if info.updater_installed}
	<form class="card" onsubmit={(e) => saveToken(e)} style="max-width:640px">
		<h2 style="margin-top:0">GitHub token</h2>
		<p class="small">
			Needed once <a href="https://github.com/{info.repo.current}" target="_blank" rel="noreferrer">{info.repo.current}</a> is private:
			a fine-grained token with <strong>Contents: Read-only</strong> access to that repository only. The updater keeps it where only it
			can read it, and checks for updates with it as soon as it's saved.
		</p>
		<p class="small">
			{#if tokenState === 'pending'}Handing the token to the updater…
			{:else if tokenState === 'saved'}<span class="badge ok">Saved</span> A token is saved.
			{:else}No token is saved.{/if}
		</p>
		<ErrorNotice error={tokenError} />
		<div class="repo-edit">
			<input type="password" bind:value={tokenInput} required autocomplete="off" spellcheck="false" aria-label="GitHub token" placeholder="github_pat_…" />
			<button class="primary" disabled={busy || !tokenInput.trim()}>Save token</button>
			{#if tokenState === 'saved'}<button type="button" onclick={() => saveToken(null, true)} disabled={busy}>Remove</button>{/if}
		</div>
	</form>
{/if}

{#if info.https}
	<div class="card" style="max-width:640px">
		<h2 style="margin-top:0">HTTPS certificate</h2>
		<p class="small">
			This server's certificate comes from a certificate authority made in this container. Install its root once on each
			device that opens Ledger: download <a href="http://{info.https.names[0] ?? location.hostname}/ca.crt">http://{info.https.names[0] ?? location.hostname}/ca.crt</a>,
			check that its SHA-256 fingerprint is the one on the container's console, and add it as a trusted root.
		</p>
		<p class="small">SHA-256: <code class="fingerprint">{info.https.root_sha256}</code></p>
		<p class="muted small">
			Covers: {info.https.names.join(', ')}. Add a name on the console with <code>ledger-tls add-name NAME</code>.
		</p>
	</div>
{/if}

<form class="card" onsubmit={save} style="max-width:640px">
	<h2 style="margin-top:0">Schedule</h2>
	{#if saved}<div class="notice ok">Schedule saved.</div>{/if}
	<ErrorNotice {error} />
	<div style="display:flex; flex-direction:column; gap:0.9rem">
		<label class="inline"><input type="checkbox" bind:checked={form.on_startup} /> Update when the server starts</label>
		<p class="muted small" style="margin:-0.6rem 0 0 1.6rem">
			About a minute after the container boots, check for a new Ledger release and module updates and install them, like
			“Check for updates now”. Works with or without the schedule below.
		</p>
		<label class="inline"><input type="checkbox" bind:checked={form.enabled} /> Install updates automatically on a schedule</label>
		<fieldset style="border:none; padding:0; margin:0">
			<legend class="muted small" style="margin-bottom:0.3rem">Days</legend>
			<div style="display:flex; flex-wrap:wrap; gap:0.75rem">
				{#each DAYS as name, d (d)}
					<label class="inline"><input type="checkbox" checked={form.days.includes(d)} onchange={() => toggleDay(d)} /> {name}</label>
				{/each}
			</div>
		</fieldset>
		<div style="display:flex; flex-wrap:wrap; gap:1rem">
			<label>Time <input type="time" bind:value={form.time} required /></label>
			<label>
				Time zone
				<select bind:value={form.timezone}>
					{#if !zones.includes(form.timezone)}<option value={form.timezone}>{form.timezone}</option>{/if}
					{#each zones as z (z)}<option value={z}>{z}</option>{/each}
				</select>
			</label>
		</div>
		<label>
			Reboot the container
			<select bind:value={form.reboot}>
				<option value="always">Every scheduled run, even if already up to date</option>
				<option value="after_update">Only after installing an update</option>
				<option value="never">Never (the app restarts by itself after an update)</option>
			</select>
		</label>
		<div><button class="primary" disabled={busy || !info.updater_installed || form.days.length === 0}>Save schedule</button></div>
	</div>
	<p class="muted small" style="margin-bottom:0">
		Before installing, the server backs up the database to the destinations under
		<a href="/settings/backups">Backups</a>. If the new version doesn't start, it puts the previous one back.
	</p>
</form>

<style>
	.repo-edit {
		display: flex;
		flex-wrap: wrap;
		gap: 0.4rem;
	}
	.repo-edit input {
		flex: 1;
		min-width: 14rem;
	}
	.reboot {
		margin-top: 0.75rem;
	}
	button.link {
		background: none;
		border: none;
		padding: 0 0.3rem;
		color: var(--accent);
		cursor: pointer;
		font: inherit;
	}
	.fingerprint {
		word-break: break-all;
	}
</style>
