<script lang="ts">
	import ErrorNotice from '#lib/components/ErrorNotice.svelte';
	import { api, unwrap, type DocwikiInfo } from '#lib/api/client.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	type Kind = DocwikiInfo['config']['kinds'][number];
	const KINDS: { id: Kind; label: string }[] = [
		{ id: 'receipt', label: 'Receipts' },
		{ id: 'bill', label: 'Bills' },
		{ id: 'statement', label: 'Statements' },
		{ id: 'invoice', label: 'Invoices' },
		{ id: 'other', label: 'Other' }
	];

	let info = $state<DocwikiInfo>(undefined!);
	let f = $state({ url: '', token: '', ca_pem: '', auto: true, local_only: false, kinds: [] as Kind[] });
	let status = $state<{ version: string; nas_ok: boolean; nas_reason: string; root_sha256: string | null } | null>(null);
	$effect.pre(() => load(data.info));
	function load(i: DocwikiInfo) {
		info = i;
		f = { url: i.config.url, token: '', ca_pem: '', auto: i.config.auto, local_only: i.config.local_only, kinds: [...i.config.kinds] };
	}

	let busy = $state(false);
	let error: unknown = $state(null);
	let notice = $state('');
	async function act(fn: () => Promise<void>) {
		error = null;
		notice = '';
		busy = true;
		try {
			await fn();
		} catch (e) {
			error = e;
		} finally {
			busy = false;
		}
	}

	// The token only goes to the address it was saved for: a new address needs it again.
	const moved = $derived(info.config.has_token && f.url.trim() !== '' && f.url.trim().replace(/\/+$/, '').toLowerCase() !== info.config.url);

	const save = (e: SubmitEvent) => {
		e.preventDefault();
		return act(async () => {
			const body: Record<string, unknown> = { url: f.url, token: f.token || null, auto: f.auto, local_only: f.local_only, kinds: f.kinds };
			if (f.ca_pem.trim() !== '') body.ca_pem = f.ca_pem;
			load(unwrap(await api().PUT('/integrations/docwiki', { body })));
			if (info.config.configured) status = unwrap(await api().POST('/integrations/docwiki/test'));
			notice = 'Saved.';
		});
	};
	const test = () =>
		act(async () => {
			status = null;
			status = unwrap(await api().POST('/integrations/docwiki/test'));
		});
	const refresh = async () => load(unwrap(await api().GET('/integrations/docwiki')));
	const copyNow = () =>
		act(async () => {
			load(unwrap(await api().POST('/integrations/docwiki/copy')));
			// Follow the copy until it is done.
			while (info.running) {
				await new Promise((r) => setTimeout(r, 2000));
				await refresh();
			}
			const r = info.last_run;
			if (r?.error) error = new Error(r.error);
			else if (r) notice = `Copied ${r.copied}${r.duplicates ? ` (${r.duplicates} already in DocWiki)` : ''}, skipped ${r.skipped}, failed ${r.failed}.`;
		});
	const retry = () =>
		act(async () => {
			load(unwrap(await api().POST('/integrations/docwiki/retry')));
			notice = 'The skipped and failed documents will be tried again on the next copy.';
		});
	const removeCa = () =>
		act(async () => {
			if (!confirm("Forget DocWiki's root certificate? Ledger then trusts only certificates the system already trusts.")) return;
			load(unwrap(await api().PUT('/integrations/docwiki', { body: { ca_pem: '' } })));
		});
	const forget = () =>
		act(async () => {
			if (!confirm('Disconnect DocWiki? Nothing more is copied. What was already copied stays in DocWiki.')) return;
			load(unwrap(await api().PUT('/integrations/docwiki', { body: { url: '', ca_pem: '' } })));
			status = null;
			notice = 'Disconnected.';
		});
	let allowModules = $state<string[]>([]);
	$effect.pre(() => {
		allowModules = [...data.info.config.allow_modules];
	});
	const saveModules = () =>
		act(async () => {
			load(unwrap(await api().PUT('/integrations/docwiki', { body: { allow_modules: allowModules } })));
			allowModules = [...info.config.allow_modules];
			notice = 'Saved.';
		});
	const toggle = (k: Kind, on: boolean) => (f.kinds = KINDS.map((x) => x.id).filter((x) => (x === k ? on : f.kinds.includes(x))));
	const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '');
</script>

<p class="muted" style="margin-top:0">
	Copies Ledger's documents (receipts, bills, statements, invoices) to DocWiki, the document archive, where they are read
	and made searchable. PDFs and pictures are copied; other files, such as CSV statements, are skipped. Every
	organization's documents are copied. Nothing is ever deleted from DocWiki.
</p>

{#if !info.available}
	<div class="notice error">Integrations aren't set up on this server (no <code>/var/lib/ledger/integrations</code>). Update Ledger, or run <code>deploy/install.sh</code>.</div>
{/if}
<ErrorNotice {error} />
{#if notice}<div class="notice ok">{notice}</div>{/if}
{#if info.config.auth_failed}
	<div class="notice error">DocWiki refused the token, so automatic copies have stopped. Create a new token and save it below.</div>
{/if}

<form class="card" onsubmit={save}>
	<div class="head">
		<h2>Connection</h2>
		{#if info.config.configured}<span class="badge ok">set up</span>{/if}
	</div>

	<div class="row">
		<label style="flex:1; min-width:16rem">
			DocWiki's address
			<input bind:value={f.url} placeholder="https://dms.lan" autocomplete="off" spellcheck="false" />
		</label>
		<label style="flex:1; min-width:16rem">
			Token
			<input
				type="password"
				bind:value={f.token}
				autocomplete="new-password"
				required={moved || (!info.config.has_token && f.url.trim() !== '')}
				placeholder={info.config.has_token && !moved ? '•••••••• (saved; type to replace)' : 'dwk_…'}
			/>
		</label>
	</div>
	<p class="muted small">
		Make a token for Ledger on the DocWiki machine with <code>docwiki api-token create ledger</code> (not
		<code>--read-only</code>: Ledger uploads). It is shown once; paste it here. It stays on this server and is only sent
		to this address.
	</p>

	<h3>DocWiki's root certificate</h3>
	{#if info.config.ca}
		<p class="small">
			Trusted: <strong>{info.config.ca.subject}</strong>, until {when(info.config.ca.not_after)}<br />
			SHA-256 <code class="fp">{info.config.ca.fingerprint}</code>
			<button type="button" class="link" disabled={busy} onclick={removeCa}>Forget it</button>
		</p>
	{/if}
	<label>
		{info.config.ca ? 'Replace it' : 'Paste it'}
		<textarea bind:value={f.ca_pem} rows="4" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----"></textarea>
	</label>
	<p class="muted small">
		DocWiki signs its own certificate. Open <code>http://&lt;docwiki&gt;/ca.crt</code>, paste the file here, then check
		that the fingerprint shown above matches the one <code>docwiki doctor</code> prints on the DocWiki machine. Leave it
		empty only if DocWiki's certificate is one this server already trusts.
	</p>

	<h3>What is copied</h3>
	<div class="row">
		{#each KINDS as k (k.id)}
			<label class="inline"><input type="checkbox" checked={f.kinds.includes(k.id)} onchange={(e) => toggle(k.id, e.currentTarget.checked)} /> {k.label}</label>
		{/each}
	</div>
	<label class="inline"><input type="checkbox" bind:checked={f.auto} /> Copy new documents automatically (every ten minutes)</label>
	<label class="inline">
		<input type="checkbox" bind:checked={f.local_only} />
		Keep copies away from Claude (DocWiki marks them <code>local_only</code>: still read and searchable there, never sent to an AI service)
	</label>
	<p class="muted small" style="margin:0.2rem 0 0">Applies to documents copied from now on.</p>

	{#if status}
		<p class="small check" class:bad={!status.nas_ok}>
			✓ Connected to DocWiki {status.version}.
			{#if !status.nas_ok}✗ Its NAS is unavailable ({status.nas_reason}); copies wait until it is back.{/if}
			{#if status.root_sha256 && info.config.ca && status.root_sha256.replace(/:/g, '').toUpperCase() !== info.config.ca.fingerprint.replace(/:/g, '')}
				<br />✗ DocWiki reports a different root than the one saved here: check its fingerprint.
			{/if}
		</p>
	{/if}

	<p style="margin-bottom:0" class="buttons">
		<button class="primary" disabled={busy || !info.available}>Save and test</button>
		{#if info.config.configured}
			<button type="button" disabled={busy} onclick={test}>Test again</button>
			<button type="button" disabled={busy} onclick={forget}>Disconnect</button>
		{/if}
	</p>
</form>

{#if info.config.configured}
	<section class="card">
		<div class="head">
			<h2>Documents</h2>
			<span class="spacer"></span>
			<button class="primary" disabled={busy || info.running} onclick={copyNow}>{info.running ? 'Copying…' : 'Copy now'}</button>
		</div>
		<p>
			In this organization: <strong>{info.documents.copied}</strong> copied, <strong>{info.documents.waiting}</strong> waiting,
			{info.documents.skipped} skipped, {info.documents.failed} failed.
		</p>
		{#if info.last_run}
			<p class="muted small">
				Last copy ({info.last_run.trigger}) {when(info.last_run.finished_at ?? info.last_run.started_at)}: {info.last_run.copied} copied,
				{info.last_run.skipped} skipped, {info.last_run.failed} failed{#if info.last_run.error}; stopped: {info.last_run.error}{/if}.
			</p>
		{/if}
		{#if info.documents.problems.length > 0}
			<table>
				<thead><tr><th>Document</th><th>Status</th><th>Why</th></tr></thead>
				<tbody>
					{#each info.documents.problems as p (p.document_id)}
						<tr>
							<td><a href="/api/v1/documents/{p.document_id}/file" target="_blank" rel="noopener">{p.title}</a></td>
							<td>{p.status}</td>
							<td class="small">{p.detail}</td>
						</tr>
					{/each}
				</tbody>
			</table>
			<p style="margin-bottom:0"><button disabled={busy} onclick={retry}>Try these again</button></p>
		{/if}
	</section>
{/if}

{#if info.config.configured}
	<section class="card">
		<h2>Modules that may send files</h2>
		<p class="muted small">
			A module allowed here can send a file straight to DocWiki without keeping it in Ledger, for example a scan that
			isn't for the books.
		</p>
		{#if info.modules.length === 0}
			<p class="muted">No modules are installed.</p>
		{:else}
			{#each info.modules as m (m.id)}
				<label class="inline">
					<input
						type="checkbox"
						checked={allowModules.includes(m.id)}
						onchange={(e) => (allowModules = e.currentTarget.checked ? [...allowModules, m.id].sort() : allowModules.filter((x) => x !== m.id))}
					/>
					{m.name} <span class="muted small">({m.id})</span>
				</label>
			{/each}
			<p style="margin-bottom:0"><button class="primary" disabled={busy} onclick={saveModules}>Save</button></p>
		{/if}
	</section>
{/if}

<style>
	h2 {
		margin: 0;
	}
	h3 {
		margin: 1rem 0 0.3rem;
		font-size: 0.95rem;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.4rem;
	}
	.spacer {
		flex: 1;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		margin: 0.5rem 0;
	}
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
		margin-top: 1rem;
	}
	.check {
		color: var(--ok);
	}
	.check.bad {
		color: var(--danger);
	}
	.fp {
		word-break: break-all;
	}
	textarea {
		width: 100%;
		font-family: monospace;
		font-size: 0.8rem;
	}
	button.link {
		background: none;
		border: none;
		padding: 0 0.3rem;
		color: var(--accent);
		cursor: pointer;
	}
</style>
