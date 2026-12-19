<script lang="ts">
	import { onDestroy } from 'svelte';
	import ErrorNotice from '#lib/components/ErrorNotice.svelte';
	import { api, unwrap, type BackupInfo } from '#lib/api/client.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
	const zones: string[] = (() => {
		try {
			return Intl.supportedValuesOf('timeZone');
		} catch {
			return [Intl.DateTimeFormat().resolvedOptions().timeZone];
		}
	})();

	type Form = {
		schedule: BackupInfo['config']['schedule'];
		include_csv: boolean;
		share: BackupInfo['config']['share'];
	};
	let info = $state<BackupInfo>(undefined!);
	let form = $state<Form>(undefined!);
	$effect.pre(() => {
		load(data.info);
	});
	function load(i: BackupInfo) {
		info = i;
		form = {
			schedule: { ...i.config.schedule, days: [...i.config.schedule.days] },
			include_csv: i.config.include_csv,
			share: { ...i.config.share }
		};
	}

	const orgName = $derived(data.user?.organization?.name ?? 'this organization');
	let busy = $state(false);
	let error: unknown = $state(null);
	let saved = $state(false);
	let shareTest = $state<{ ok: boolean; message: string } | null>(null);

	const running = $derived(info.status.state === 'running');
	/** The backup folder the Proxmox host passes in (/backup), when mounted: then it is where backups go. */
	const folder = $derived(info.config.share.folder ?? '');
	/** Without the backup folder or an NFS export (saved and turned on), backups are off. */
	const off = $derived(!info.config.share.enabled);
	const where = $derived(folder ? 'backup folder' : 'NFS export');
	const fmt = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');
	const size = (b: number | null) => (b === null ? '' : b < 1024 * 1024 ? `${(b / 1024).toFixed(0)} KiB` : `${(b / 1024 / 1024).toFixed(1)} MiB`);
	const stateBadge: Record<string, [string, string]> = {
		running: ['warn', 'Running'],
		ok: ['ok', 'OK'],
		warning: ['warn', 'Partly failed'],
		error: ['danger', 'Failed']
	};

	function toggleDay(d: number) {
		form.schedule.days = form.schedule.days.includes(d) ? form.schedule.days.filter((x) => x !== d) : [...form.schedule.days, d].sort();
	}

	async function act(fn: () => Promise<unknown>) {
		error = null;
		saved = false;
		busy = true;
		try {
			await fn();
		} catch (e) {
			error = e;
		} finally {
			busy = false;
		}
	}

	const save = (e?: SubmitEvent) => {
		e?.preventDefault();
		return act(async () => {
			load(unwrap(await api().PUT('/backups/config', { body: body() })));
			saved = true;
		});
	};

	// The backup folder is found by the server, never sent back.
	const shareBody = () => {
		const { folder: _f, ...share } = form.share;
		return share;
	};
	const body = () => ({ schedule: form.schedule, include_csv: form.include_csv, share: shareBody() });

	const testShare = () =>
		act(async () => {
			shareTest = unwrap(await api().POST('/backups/share/test', { body: shareBody() }));
		});

	// Restore: the backups that can be restored are listed when the card is opened.
	type Restorable = { source: 'share'; name: string; size_bytes: number; modified_at: string };
	let restorable = $state<Restorable[] | null>(null);
	let settingsBackups = $state<Restorable[]>([]);
	let chosenSettings = $state('');
	let settingsDone = $state('');
	let restoreProblems = $state<string[]>([]);
	let confirmWord = $state('RESTORE');
	let chosen = $state('');
	let typed = $state('');
	let restoreError: unknown = $state(null);
	let unreachable = $state(false);
	const restoring = $derived(info.restore.state === 'running');
	const when = (name: string) => {
		if (name === 'upload') return 'the uploaded dump file';
		const m = /^(?:ledger|settings)-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-\d{2}([+-]\d{2})(\d{2})$/.exec(name);
		return m ? `${m[1]} ${m[2]}:${m[3]} (UTC${m[4]}:${m[5]})` : name;
	};
	async function loadRestorable() {
		restoreError = null;
		try {
			const r = unwrap(await api().GET('/backups/restorable'));
			restorable = r.backups;
			settingsBackups = r.settings;
			restoreProblems = r.problems;
			confirmWord = r.confirm;
		} catch (e) {
			restoreError = e;
		}
	}
	// A dump file from this computer, sent in pieces so large files work.
	const PIECE = 4 * 1024 * 1024;
	let uploadFiles = $state<FileList | null>(null);
	let uploadProgress = $state<number | null>(null);
	async function uploadDump() {
		const f = uploadFiles?.[0];
		if (!f) return;
		restoreError = null;
		busy = true;
		uploadProgress = 0;
		try {
			for (let at = 0; at < f.size || at === 0; at += PIECE) {
				const res = await fetch(`/api/v1/backups/restore/upload?offset=${at}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f.slice(at, at + PIECE) });
				if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message ?? `The upload failed (${res.status}).`);
				uploadProgress = Math.min(1, (at + PIECE) / Math.max(1, f.size));
			}
			info = unwrap(await api().POST('/backups/restore/upload/finish', { body: { filename: f.name } }));
			uploadFiles = null;
			chosen = 'upload|upload';
		} catch (e) {
			restoreError = e;
		} finally {
			busy = false;
			uploadProgress = null;
		}
	}
	async function discardUpload() {
		info = unwrap(await api().DELETE('/backups/restore/upload'));
		if (chosen === 'upload|upload') chosen = '';
	}

	async function restore() {
		const [source, name] = chosen.split('|') as ['share' | 'upload', string];
		if (!name || typed !== confirmWord) return;
		restoreError = null;
		busy = true;
		try {
			info = unwrap(await api().POST('/backups/restore', { body: { source, backup: name, confirm: typed } }));
			typed = '';
			chosen = '';
			pollRestore();
		} catch (e) {
			restoreError = e;
		} finally {
			busy = false;
		}
	}
	async function restoreSettings() {
		const [source, name] = chosenSettings.split('|') as ['share', string];
		if (!name || !confirm(`Replace ${orgName}'s module settings and backup schedule with the ones saved ${when(name)}?`)) return;
		restoreError = null;
		settingsDone = '';
		busy = true;
		try {
			const r = unwrap(await api().POST('/backups/restore-settings', { body: { source, backup: name } }));
			load(r);
			const n = r.settings_restored.modules.length;
			settingsDone = `Settings restored from ${when(name)}: ${n} module${n === 1 ? '' : 's'} and the backup schedule.`;
			chosenSettings = '';
		} catch (e) {
			restoreError = e;
		} finally {
			busy = false;
		}
	}
	// Ledger stops for a moment during the switch, so failed requests are expected.
	let restoreTimer: ReturnType<typeof setInterval> | undefined;
	function pollRestore() {
		clearInterval(restoreTimer);
		restoreTimer = setInterval(async () => {
			try {
				const r = await api().GET('/backups');
				if (r.data) {
					info = r.data;
					unreachable = false;
				} else if (r.response.status === 401) {
					// The restored data doesn't have this session: sign in again.
					clearInterval(restoreTimer);
					location.href = '/login';
					return;
				} else unreachable = true;
			} catch {
				unreachable = true;
			}
			if (!unreachable && info.restore.state !== 'running') {
				clearInterval(restoreTimer);
				restorable = null;
			}
		}, 3000);
	}
	$effect(() => {
		if (info.restore.state === 'running' && !restoreTimer) pollRestore();
	});
	onDestroy(() => clearInterval(restoreTimer));

	// While a backup runs, refresh every few seconds.
	let timer: ReturnType<typeof setInterval> | undefined;
	function poll() {
		clearInterval(timer);
		timer = setInterval(async () => {
			try {
				info = unwrap(await api().GET('/backups'));
			} catch {
				// keep trying
			}
			if (info.status.state !== 'running') clearInterval(timer);
		}, 2000);
	}
	onDestroy(() => clearInterval(timer));

	const runNow = () =>
		act(async () => {
			info = unwrap(await api().POST('/backups/run'));
			poll();
		});
</script>

{#if !info.available}
	<div class="notice error">
		Backups aren't set up on this server (no <code>/var/lib/ledger/backup</code>). Update Ledger, or install a release
		with <code>deploy/install.sh</code>.
	</div>
{/if}

<p class="muted">
	Backups of <strong>{orgName}</strong> go to a folder on the NAS: the backup folder the Proxmox host passes in, or an NFS
	export. Each organization has its own schedule and folder there, and backs up and restores only its own books; its admins
	manage them here.
</p>

<ErrorNotice {error} />
{#if saved}<div class="notice ok">Settings saved.</div>{/if}
{#if info.available && off}
	<div class="notice warn" role="status">
		<strong>Backups are off</strong> until a backup folder on the NAS is passed in from the Proxmox host
		(<code>sh pve-template.sh backup &lt;ctid&gt; &lt;folder&gt;</code>, see the README), or an NFS export is set
		below{info.can_change_folder ? '' : ' (an admin of the main books chooses it)'}.
		Until then Ledger keeps only a copy on this server before each update, on the same disk as the books.
	</div>
{/if}

<div class="card">
	<div class="toolbar" style="margin:0">
		<div>
			{#if info.status.state in stateBadge}
				<span class="badge {stateBadge[info.status.state]![0]}">{stateBadge[info.status.state]![1]}</span>
			{/if}
			{info.status.message || (off ? 'Backups are off.' : 'No backup has run yet.')}
		</div>
		<span class="spacer"></span>
		<button class="primary" onclick={runNow} disabled={busy || running || !info.available || off} title={off ? 'Set up the backup folder first' : undefined}>Back up now</button>
	</div>
	{#if info.status.results.length}
		<ul class="results">
			{#each info.status.results as r (r.target)}
				<li class:bad={!r.ok}>{r.ok ? '✓' : '✗'} <strong>{folder ? 'Backup folder' : 'NFS export'}</strong>: {r.message}</li>
			{/each}
		</ul>
	{/if}
	<p class="muted small" style="margin-bottom:0">
		Last run: {fmt(info.status.started_at) + (info.status.trigger ? ` (${info.status.trigger})` : '')}
		{#if info.status.size_bytes}· {size(info.status.size_bytes)}{/if}
		· Next: {off ? 'none (backups are off)' : info.next_run ? fmt(info.next_run) : 'none (schedule off)'}
	</p>
</div>

<form onsubmit={save}>
	<section class="card">
		<h2>Schedule</h2>
		<label class="inline"><input type="checkbox" bind:checked={form.schedule.enabled} /> Back up automatically</label>
		<div class="days">
			{#each DAYS as name, d (d)}
				<label class="inline"><input type="checkbox" checked={form.schedule.days.includes(d)} onchange={() => toggleDay(d)} /> {name}</label>
			{/each}
		</div>
		<div class="row">
			<label>Time <input type="time" bind:value={form.schedule.time} required /></label>
			<label>
				Time zone
				<select bind:value={form.schedule.timezone}>
					{#if !zones.includes(form.schedule.timezone)}<option value={form.schedule.timezone}>{form.schedule.timezone}</option>{/if}
					{#each zones as z (z)}<option value={z}>{z}</option>{/each}
				</select>
			</label>
		</div>
		<p class="muted small">Ledger also backs up before installing an update.</p>
		<label class="inline"><input type="checkbox" bind:checked={form.include_csv} /> Also save CSV copies beside each backup</label>
		<p class="muted small" style="margin:0.2rem 0 0 1.6rem">
			A General Ledger CSV and each module's data as CSV (one file per module, or per table when a module has several). They open
			in a spreadsheet; the <code>.dump</code> file is still what restores the books.
		</p>
		<p class="muted small">
			Every backup also saves this organization's settings (its modules' settings and this schedule) as a separate
			<code>settings-…</code> backup beside the books' <code>ledger-…</code> one, kept by the same rules.
		</p>
	</section>

	{#if folder}
	<section class="card">
		<h2>Backup folder</h2>
		<p class="muted small">
			The Proxmox host mounts the NAS and passes a folder of it into this container at <code>{folder}</code>. Ledger
			writes each backup there as ordinary files, and removes ones older than you choose. While it is there, backups are on
			and the NFS export settings are not used. To move or remove it, change the mount point on the Proxmox host.
		</p>
		<div class="row">
			<label style="flex:1; min-width:12rem">Folder inside it <input bind:value={form.share.directory} placeholder="ledger-backups" autocomplete="off" readonly={!info.can_change_folder} /></label>
			<label>Keep for (days) <input type="number" min="1" max="3650" bind:value={form.share.keep_days} required style="width:7rem" /></label>
			<button type="button" onclick={testShare} disabled={busy || !info.available}>Test</button>
		</div>
		<p class="muted small">Shown as <code>{folder}{form.share.directory ? '/' + form.share.directory : ''}</code>.</p>
		{#if shareTest}<div class="notice {shareTest.ok ? 'ok' : 'error'}">{shareTest.message}</div>{/if}
		{#if info.share_files.length}
			<h3 class="small muted">Newest backups in the folder (one folder each, named with its date and time)</h3>
			<table class="files">
				<tbody>
					{#each info.share_files as f (f.name)}
						<tr><td class="mono">{f.name}</td><td class="num">{size(f.size_bytes)}</td></tr>
					{/each}
				</tbody>
			</table>
		{/if}
	</section>
	{:else}
	<section class="card">
		<h2>
			<label class="inline big"><input type="checkbox" bind:checked={form.share.enabled} disabled={!info.can_change_folder && !info.config.share.server} /> NFS export</label>
		</h2>
		<p class="muted small">
			A folder on a NAS or another server shared over NFS: TrueNAS, Synology, QNAP, Unraid, a Linux server… Ledger saves each
			backup there and removes ones older than you choose.
		</p>
		<div class="row">
			<label style="flex:1; min-width:12rem">Server <input bind:value={form.share.server} required={form.share.enabled} placeholder="nas.local or 192.168.1.20" autocomplete="off" readonly={!info.can_change_folder} /></label>
			<label style="flex:1; min-width:12rem">Export path <input bind:value={form.share.share} required={form.share.enabled} placeholder="/mnt/tank/backups" autocomplete="off" readonly={!info.can_change_folder} /></label>
			<label style="flex:1; min-width:9rem">Folder in the export <input bind:value={form.share.directory} placeholder="ledger" autocomplete="off" readonly={!info.can_change_folder} /></label>
		</div>
		<div class="row">
			<label>User id <input type="number" min="0" bind:value={form.share.uid} style="width:7rem" readonly={!info.can_change_folder} /></label>
			<label>Group id <input type="number" min="0" bind:value={form.share.gid} style="width:7rem" readonly={!info.can_change_folder} /></label>
		</div>
		<p class="muted small">
			Shown as <code>{form.share.server || 'server'}:{form.share.share || '/export'}{form.share.directory ? '/' + form.share.directory : ''}</code>.
			Ledger connects over NFSv4.2 itself (TCP port 2049) (nothing is mounted, so it works in unprivileged containers). NFS has no password: the
			files are written as the user and group ids above.
		</p>
		{#if !info.can_change_folder}
			<p class="muted small">
				Only an admin of the main books can choose the NFS export and folder.
				{#if !info.config.share.server}Ask them to set one: until then this organization's backups are off.{/if}
			</p>
		{/if}
		<details>
			<summary class="small">Setting up the export (TrueNAS and others)</summary>
			<ol class="small">
				<li>Turn on NFSv4 for the NFS service (TrueNAS: <strong>System → Services → NFS</strong>, enable NFSv4). Ledger needs NFS 4.2.</li>
				<li>Limit the export to this container's IP address (TrueNAS: <strong>Hosts</strong> or <strong>Networks</strong>).</li>
				<li>
					Set <strong>Mapall User/Group</strong> to a NAS user of its own that owns only this dataset, so the files belong to it
					whatever ids are sent; or put that user's ids above.
				</li>
				<li>
					Leave <strong>Allow non-root mount</strong> off: Ledger connects from a reserved port, as the NAS expects. (If
					<strong>Test</strong> says it used an ordinary port, its systemd units are out of date.)
				</li>
				<li>Add a periodic ZFS snapshot task on the dataset, so a backup deleted over NFS can still be got back.</li>
				<li>Press <strong>Test</strong> below.</li>
			</ol>
		</details>
		<div class="row">
			<label>Keep for (days) <input type="number" min="1" max="3650" bind:value={form.share.keep_days} required style="width:7rem" /></label>
			<button type="button" onclick={testShare} disabled={busy || !info.available || !form.share.server || !form.share.share}>Test</button>
		</div>
		{#if shareTest}<div class="notice {shareTest.ok ? 'ok' : 'error'}">{shareTest.message}</div>{/if}
		{#if info.share_files.length}
			<h3 class="small muted">Newest backups on the export (one folder each, named with its date and time)</h3>
			<table class="files">
				<tbody>
					{#each info.share_files as f (f.name)}
						<tr><td class="mono">{f.name}</td><td class="num">{size(f.size_bytes)}</td></tr>
					{/each}
				</tbody>
			</table>
		{/if}
	</section>
	{/if}

	<p>
		<button class="primary" disabled={busy || !info.available || form.schedule.days.length === 0}>Save settings</button>
		<span class="muted small">Backups contain all your books and password hashes; keep the {where} private.</span>
	</p>
</form>

<section class="card restore">
	<h2>Restore from a backup</h2>
	<p class="muted small">
		Replaces the books of <strong>{orgName}</strong> with what a backup holds: accounts, entries, module data and the files modules
		keep. Ledger backs up the current books first (to the export, or with backups off, to a copy on this server), then stops for a moment while it switches. Anything entered since the chosen
		backup is no longer in these books afterwards (it is in the backup made just before the restore).
	</p>
	<p class="muted small">
		Not touched: other organizations, users, passwords and sign-ins, and this organization's settings (modules' settings and
		these backup settings). Settings have their own backups; restore them separately below.
	</p>
	<ErrorNotice error={restoreError} />
	{#if restoring}
		<div class="notice device">
			<strong>Restoring {when(info.restore.backup)}…</strong>
			{info.restore.message}
			{#if unreachable}<br />Ledger is restarting; this page reconnects by itself.{/if}
		</div>
	{:else}
		{#if info.restore.state === 'ok'}
			<div class="notice ok">{info.restore.message} <span class="muted">({fmt(info.restore.finished_at)})</span></div>
		{:else if info.restore.state === 'error'}
			<div class="notice error">The restore from {when(info.restore.backup)} failed. {info.restore.message} <span class="muted">({fmt(info.restore.finished_at)})</span></div>
		{/if}
		{#if restorable === null}
			<button type="button" onclick={loadRestorable} disabled={!info.available || running}>Choose a backup to restore…</button>
		{:else}
			{#each restoreProblems as p (p)}<p class="warn-text small">{p}</p>{/each}
			{#if restorable.length === 0 && !info.upload}
				<p>{off ? 'Backups are off, so there are none to choose.' : `No backups were found in the ${where}.`} You can upload a dump file below.</p>
			{/if}
			{#if restorable.length > 0 || info.upload}
				<div class="row">
					<label>
						Backup
						<select bind:value={chosen}>
							<option value="">— choose —</option>
							{#if info.upload}<option value="upload|upload">Uploaded file: {info.upload.filename} · {size(info.upload.size_bytes)}</option>{/if}
							{#each restorable as b (b.source + b.name)}
								<option value={`${b.source}|${b.name}`}>
									{when(b.name)}{b.size_bytes ? ` · ${size(b.size_bytes)}` : ''}
								</option>
							{/each}
						</select>
					</label>
					{#if chosen}
						<label>
							Type {confirmWord} to confirm
							<input bind:value={typed} autocomplete="off" spellcheck="false" size="10" />
						</label>
						<button type="button" class="danger" onclick={restore} disabled={busy || running || typed !== confirmWord}>Restore this backup</button>
					{/if}
				</div>
				{#if chosen}
					<p class="small">
						Everyone stays signed in. The backup must come from this version of Ledger or an older one.
						{#if chosen === 'upload|upload'}A dump file holds the books and module data only: the files modules keep stay as they are now.{/if}
					</p>
				{/if}
			{/if}
			{#if info.can_upload_dump}
			<div class="row">
				<label>
					Or upload a dump file
					<input type="file" accept=".dump,application/octet-stream" bind:files={uploadFiles} disabled={busy} />
				</label>
				{#if uploadFiles?.length}
					<button type="button" onclick={uploadDump} disabled={busy}>{uploadProgress === null ? 'Upload' : `Uploading… ${Math.round(uploadProgress * 100)}%`}</button>
				{/if}
				{#if info.upload && !uploadFiles?.length}<button type="button" class="link small" onclick={discardUpload} disabled={busy}>Discard the uploaded file</button>{/if}
			</div>
			{:else}
				<p class="muted small">Restoring from a dump file brought from elsewhere is for admins of the main books: such a file is trusted like the server itself.</p>
			{/if}
			<p class="muted small">
				The <code>ledger.dump</code> from one of this organization's backup folders (for example copied
				off the NAS). Ledger checks it, then you choose it above and confirm.
			</p>
			<h3>Restore settings</h3>
			{#if settingsDone}<div class="notice ok">{settingsDone}</div>{/if}
			{#if settingsBackups.length === 0}
				<p class="muted small">No settings backups yet: the next backup saves one.</p>
			{:else}
				<div class="row">
					<label>
						Settings saved
						<select bind:value={chosenSettings}>
							<option value="">— choose —</option>
							{#each settingsBackups as b (b.source + b.name)}
								<option value={`${b.source}|${b.name}`}>{when(b.name)}</option>
							{/each}
						</select>
					</label>
					{#if chosenSettings}<button type="button" onclick={restoreSettings} disabled={busy}>Restore these settings</button>{/if}
				</div>
				<p class="muted small">
					Puts back this organization's module settings and backup schedule as they were then. The books aren't touched, and
					where backups go (the {where}) stays as it is.
				</p>
			{/if}
		{/if}
	{/if}
	<p class="muted small">
		Restoring by hand on the server:
		<a href="https://github.com/mastifdogo/Bookeeping/blob/main/docs/DEPLOYMENT.md#8-backups-and-restore" target="_blank" rel="noopener noreferrer"
			>Backups and restore</a
		> in the deployment guide.
	</p>
</section>

<style>
	section h2 {
		margin-top: 0;
	}
	.big {
		font-size: 1.1rem;
		color: var(--text);
		font-weight: 600;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		align-items: flex-end;
		margin: 0.5rem 0;
	}
	.days {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		margin: 0.6rem 0;
	}
	.results {
		margin: 0.6rem 0 0.4rem;
		padding-left: 1.1rem;
		list-style: none;
		padding: 0;
	}
	.results li {
		color: var(--ok);
	}
	.results li.bad {
		color: var(--danger);
	}
	.files {
		max-width: 520px;
	}
	.device {
		background: var(--warn-bg);
		color: var(--text);
	}
	button.link {
		background: none;
		border: none;
		padding: 0;
		color: var(--accent);
		cursor: pointer;
		margin-left: 0.5rem;
	}
	details summary {
		cursor: pointer;
		color: var(--accent);
	}
	h3 {
		margin: 1rem 0 0.3rem;
	}
	.restore select {
		width: auto;
		max-width: 100%;
	}
	.warn-text {
		color: var(--warn);
	}
</style>
