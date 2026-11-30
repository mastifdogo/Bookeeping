<script lang="ts">
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import Amount from '#lib/components/Amount.svelte';
	import { openRow } from '#lib/rows.ts';
	import ErrorNotice from '#lib/components/ErrorNotice.svelte';
	import { ACCOUNT_KINDS, ACCOUNT_TYPES, CURRENCIES, api, kindLabel, today, unwrap, type Account, type AccountKind, type AccountType, type Currency } from '#lib/api/client.ts';
	import { tagLabel, tagKey } from '#lib/tags.ts';
	import { naturalBalance } from '#lib/money.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let account = $derived(data.ledger.account);

	// Root mode: change what is otherwise fixed, or delete the account with everything posted to it (logged, reversible).
	let root = $derived(page.data.user?.root === true);
	let rootType = $state<AccountType>('asset');
	let rootCurrency = $state<Currency>('CAD');
	let rootBusy = $state(false);
	let rootError: unknown = $state(null);
	$effect.pre(() => {
		rootType = account.type;
		rootCurrency = account.currency;
	});
	async function rootChange() {
		rootBusy = true;
		rootError = null;
		try {
			unwrap(
				await api().PATCH('/accounts/{accountCode}/root', {
					params: { path: { accountCode: account.code } },
					body: { ...(rootType !== account.type ? { type: rootType } : {}), ...(rootCurrency !== account.currency ? { currency: rootCurrency } : {}) }
				})
			);
			await invalidateAll();
		} catch (err) {
			rootError = err;
		} finally {
			rootBusy = false;
		}
	}
	async function rootDelete() {
		rootError = null;
		rootBusy = true;
		try {
			const p = unwrap(await api().GET('/accounts/{accountCode}/delete-preview', { params: { path: { accountCode: account.code } } }));
			const what = [
				p.entries ? `${p.entries} journal entr${p.entries === 1 ? 'y' : 'ies'} (${p.lines} lines, in every account they touch)` : '',
				p.reconciliations ? `${p.reconciliations} reconciliation${p.reconciliations === 1 ? '' : 's'}` : '',
				p.sub_accounts ? `${p.sub_accounts} sub-account${p.sub_accounts === 1 ? '' : 's'} move to the top level` : ''
			].filter(Boolean);
			if (!confirm(`ROOT: delete ${p.code} ${p.name}?\n\n${what.length ? `This also deletes: ${what.join('; ')}.\n\n` : ''}It is kept in Settings → Root log, where it can be reversed.`)) return;
			unwrap(await api().DELETE('/accounts/{accountCode}', { params: { path: { accountCode: account.code } } }));
			await goto('/accounts');
		} catch (err) {
			rootError = err;
		} finally {
			rootBusy = false;
		}
	}

	let from = $state('');
	let to = $state('');
	$effect.pre(() => {
		from = data.from;
		to = data.to;
	});

	let editing = $state(false);
	let code = $state('');
	let name = $state('');
	let description = $state('');
	let parent = $state('');
	let kind = $state<AccountKind | ''>('');
	let kinds = $derived(ACCOUNT_KINDS.filter((k) => k.type === account.type));
	// Accounts this one could sit under: same type and currency, not itself or anything below it.
	let candidates = $state<Account[]>([]);
	let children = $derived(data.accounts.filter((a) => a.parent_code === account.code));
	let parentAccount = $derived(data.accounts.find((a) => a.code === account.parent_code));
	let busy = $state(false);
	let error = $state<unknown>(null);

	function applyFilter(e: SubmitEvent) {
		e.preventDefault();
		const q = new URLSearchParams();
		if (from) q.set('from', from);
		if (to) q.set('to', to);
		goto(`?${q}`, { reset: false });
	}

	function startEdit() {
		code = account.code;
		name = account.name;
		description = account.description;
		parent = account.parent_code ?? '';
		kind = account.kind ?? '';
		const below = new Set([account.code]);
		for (let grew = true; grew; ) {
			grew = false;
			for (const a of data.accounts) if (a.parent_code && below.has(a.parent_code) && !below.has(a.code)) (below.add(a.code), (grew = true));
		}
		candidates = data.accounts.filter((a) => a.type === account.type && a.currency === account.currency && !below.has(a.code));
		editing = true;
	}

	async function update(body: { code?: string; name?: string; description?: string; is_active?: boolean; parent_code?: string | null; kind?: AccountKind | null }) {
		busy = true;
		error = null;
		try {
			const saved = unwrap(await api().PATCH('/accounts/{accountCode}', { params: { path: { accountCode: account.code } }, body }));
			editing = false;
			// A new code is a new address for this page.
			if (saved.code !== account.code) await goto(`/accounts/${encodeURIComponent(saved.code)}`, { replaceState: true });
			else await invalidateAll();
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}
	// --- Closing: Deactivate asks where the account's transactions go. -----------
	type ClosePreview = Awaited<ReturnType<typeof loadClose>>;
	const loadClose = async () => unwrap(await api().GET('/accounts/{accountCode}/close', { params: { path: { accountCode: account.code } } }));
	let closing = $state<ClosePreview | null>(null);
	let closeMove = $state(true);
	let closeTo = $state('');
	let closeDate = $state(today());
	let closeNotice = $state('');
	async function startClose() {
		busy = true;
		error = null;
		closeNotice = '';
		try {
			const p = await loadClose();
			closing = p;
			closeMove = p.line_count > 0 && !p.entity_account;
			closeTo = p.targets.find((t) => t.type === account.type)?.code ?? '';
			closeDate = today();
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}
	async function close(e: SubmitEvent) {
		e.preventDefault();
		if (!closing) return;
		const move = closeMove && closing.line_count > 0;
		busy = true;
		error = null;
		try {
			const r = unwrap(
				await api().POST('/accounts/{accountCode}/close', {
					params: { path: { accountCode: account.code } },
					body: move ? { to_account_code: closeTo, ...(closing.ticked_count > 0 ? { entry_date: closeDate } : {}) } : {}
				})
			);
			closing = null;
			closeNotice = move
				? `Closed. ${r.moved} transaction${r.moved === 1 ? '' : 's'} moved to ${r.to_account_code}` +
					(r.kept > 0 ? `; ${r.kept} reconciled one${r.kept === 1 ? '' : 's'} stayed, and entry #${r.closing_entry_id ?? ''} moved their balance.` : '.')
				: 'Deactivated. Its transactions stay here.';
			await invalidateAll();
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}
	let closeTarget = $derived(closing?.targets.find((t) => t.code === closeTo));

	const moduleName = (id: string) => page.data.modules?.find((m: { id: string }) => m.id === id)?.label ?? id;
</script>

<div class="toolbar">
	<h1 style="margin:0">
		<span class="mono">{account.code}</span>
		{account.name}
		<span class="badge">{account.type}</span>
		<span class="badge">{account.currency}</span>
		{#if account.kind}<span class="badge">{kindLabel(account.kind)}</span>{/if}
		{#if !account.is_active}<span class="badge warn">inactive</span>{/if}
		{#if account.hidden}<span class="badge">hidden</span>{/if}
	</h1>
	<span class="spacer"></span>
	<a class="button" href="/reconcile?account={encodeURIComponent(account.code)}">Reconcile</a>
	<button onclick={startEdit} disabled={busy}>Edit</button>
	{#if account.is_active}
		<button onclick={startClose} disabled={busy || closing !== null} title="Close the account: move its transactions to another account, then deactivate it">Deactivate</button>
	{:else}
		<button onclick={() => update({ is_active: true })} disabled={busy}>Reactivate</button>
	{/if}
</div>
{#if closeNotice}<div class="notice ok">{closeNotice}</div>{/if}
{#if closing}
	<form class="card close" onsubmit={close}>
		<h2>Close {closing.code} {closing.name}</h2>
		<ErrorNotice {error} />
		{#if closing.line_count === 0}
			<p class="small">Nothing is posted to it. It is deactivated: it stays in past reports but isn't offered for new entries.</p>
		{:else}
			<p class="small">
				{closing.line_count} transaction{closing.line_count === 1 ? '' : 's'} posted to it, a balance of
				<Amount cents={naturalBalance(account.type, closing.balance_cents)} currency={closing.currency} />.
			</p>
			{#if closing.entity_account}
				<p class="small muted">This is a customer's or vendor's own account: its transactions belong to them, so they stay here.</p>
			{:else}
				<label class="inline choice">
					<input type="radio" name="how" checked={closeMove} onchange={() => (closeMove = true)} disabled={closing.open_reconciliation_id !== null} />
					Move them to
					<select bind:value={closeTo} disabled={!closeMove} aria-label="Move them to" required={closeMove}>
						<option value="" disabled>Choose an account…</option>
						{#each closing.targets as t (t.code)}<option value={t.code}>{t.code} {t.name}{t.type !== account.type ? ` (${t.type})` : ''}</option>{/each}
					</select>
				</label>
				{#if closeMove}
					<p class="small muted indent">
						Each transaction changes account, as if it had been posted there; the move is logged on it.
						{#if closeTarget && closeTarget.type !== account.type}<strong>{closeTarget.code} is {closeTarget.type === 'asset' || closeTarget.type === 'expense' ? 'an' : 'a'} {closeTarget.type} account, not {account.type === 'asset' || account.type === 'expense' ? 'an' : 'a'} {account.type}: reports will show these amounts there.</strong>{/if}
					</p>
					{#if closing.ticked_count > 0}
						<p class="small indent">
							{closing.ticked_count} of them {closing.ticked_count === 1 ? 'is' : 'are'} ticked on a reconciliation and stay{closing.ticked_count === 1 ? 's' : ''} here, so the
							reconciliation stays true. One closing entry moves what they add up to,
							<Amount cents={naturalBalance(account.type, closing.ticked_balance_cents)} currency={closing.currency} />, so {closing.code} ends at zero.
							<label class="inline">on <input type="date" bind:value={closeDate} required /></label>
						</p>
					{/if}
				{/if}
				{#if closing.open_reconciliation_id !== null}
					<p class="small notice warn">
						A reconciliation of this account is in progress: <a href="/reconcile/{closing.open_reconciliation_id}">finish or discard it</a> before moving its transactions.
					</p>
				{/if}
				<label class="inline choice">
					<input type="radio" name="how" checked={!closeMove} onchange={() => (closeMove = false)} />
					Keep them here, only deactivate it
				</label>
			{/if}
		{/if}
		{#if closing.active_children.length > 0}
			<p class="small muted">Its sub-accounts ({closing.active_children.join(', ')}) stay active; close them on their own pages.</p>
		{/if}
		<p style="margin-bottom:0">
			<button class="primary" disabled={busy || (closeMove && closing.line_count > 0 && !closing.entity_account && (!closeTo || closing.open_reconciliation_id !== null))}>
				{closeMove && closing.line_count > 0 && !closing.entity_account ? 'Move and close' : 'Deactivate'}
			</button>
			<button type="button" onclick={() => (closing = null)}>Cancel</button>
		</p>
	</form>
{/if}
{#if account.description && !editing}<p class="muted">{account.description}</p>{/if}
{#if account.kind === 'clearing'}
	<p class="small clearing" class:off={account.balance_cents !== 0}>
		{#if account.module_id === 'ledger'}Ledger's own: reconciliations finished with a difference post it here. {:else if account.module_id}Made by the {moduleName(account.module_id)} module. {/if}
		{account.hidden ? 'Hidden from account lists' : 'Shown in account lists'} (<a href="/settings/clearing">Settings → Clearing accounts</a>).
		{#if account.balance_cents === 0}Cleared: everything posted here has been matched by a posting the other way.{:else}
			<strong><Amount cents={naturalBalance(account.type, account.balance_cents)} currency={account.currency} /> not cleared yet.</strong>
			What is posted to a clearing account is meant to be cleared by a later posting the other way.{/if}
	</p>
{/if}
{#if root}
	<div class="card root-tools">
		<strong>Root</strong>
		<ErrorNotice error={rootError} />
		<div class="toolbar" style="margin:0.4rem 0 0; align-items:flex-end">
			<label>Type <select bind:value={rootType}>{#each ACCOUNT_TYPES as t (t)}<option value={t}>{t}</option>{/each}</select></label>
			<label>Currency <select bind:value={rootCurrency}>{#each CURRENCIES as c (c)}<option value={c}>{c}</option>{/each}</select></label>
			<button disabled={rootBusy || (rootType === account.type && rootCurrency === account.currency)} onclick={rootChange}>Change</button>
			<span class="spacer"></span>
			<button class="danger" disabled={rootBusy} onclick={rootDelete}>Delete account…</button>
		</div>
		<p class="muted small" style="margin:0.4rem 0 0">
			The currency can only change while nothing is posted to the account. Deleting it deletes every journal entry with a line in it.
			Both are logged under <a href="/settings/root">Settings → Root log</a> and can be reversed.
		</p>
	</div>
{/if}
{#if parentAccount || children.length}
	<p class="small">
		{#if parentAccount}Sub-account of <a href="/accounts/{encodeURIComponent(parentAccount.code)}"><span class="mono">{parentAccount.code}</span> {parentAccount.name}</a>.{/if}
		{#if children.length}
			Sub-accounts:
			{#each children as c, i (c.code)}{i ? ', ' : ''}<a href="/accounts/{encodeURIComponent(c.code)}"><span class="mono">{c.code}</span> {c.name}</a>{/each}.
			Balance with sub-accounts: <strong><Amount cents={naturalBalance(account.type, account.total_balance_cents)} currency={account.currency} /></strong>
			(this page lists what is posted to {account.code} itself).
		{/if}
	</p>
{/if}

{#if !closing}<ErrorNotice {error} />{/if}

{#if editing}
	<form
		class="card toolbar"
		onsubmit={(e) => {
			e.preventDefault();
			update({ ...(code.trim() !== account.code ? { code: code.trim() } : {}), name, description, ...(parent !== (account.parent_code ?? '') ? { parent_code: parent || null } : {}), ...(kind !== (account.kind ?? '') ? { kind: kind || null } : {}) });
		}}
	>
		<label>
			Code
			<input
				bind:value={code}
				required
				maxlength="32"
				pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
				size="8"
				class="mono"
				title="Letters, digits, dots, dashes and underscores. Entries stay with the account; modules that use this code are updated to the new one."
			/>
		</label>
		<label style="flex:1">Name <input bind:value={name} required maxlength="200" /></label>
		<label style="flex:2">Description <input bind:value={description} maxlength="1000" /></label>
		{#if kinds.length}
			<label>
				Tag
				<select bind:value={kind}>
					<option value="">— none —</option>
					{#each kinds as k (k.value)}<option value={k.value}>{k.label}</option>{/each}
				</select>
			</label>
		{/if}
		<label>
			Sub-account of
			<select bind:value={parent}>
				<option value="">— none (top level) —</option>
				{#each candidates as p (p.code)}<option value={p.code}>{p.code} {p.name}</option>{/each}
			</select>
		</label>
		<button class="primary" disabled={busy}>Save</button>
		<button type="button" onclick={() => (editing = false)}>Cancel</button>
	</form>
{/if}

<form class="toolbar" onsubmit={applyFilter}>
	<label>From <input type="date" bind:value={from} /></label>
	<label>To <input type="date" bind:value={to} /></label>
	<button>Apply</button>
	{#if data.from || data.to}<a class="button" href="?">Clear</a>{/if}
	<span class="spacer"></span>
	<a class="button" href="/journal?account_code={encodeURIComponent(account.code)}">Entries using this account</a>
</form>

<div class="table-wrap">
	<table>
		<thead>
			<tr>
				<th>Date</th><th>Entry</th><th>Description</th>
				<th class="num">Debit</th><th class="num">Credit</th><th class="num">Balance (Dr +)</th>
			</tr>
		</thead>
		<tbody>
			{#if data.from}
				<tr>
					<td class="mono">{data.from}</td><td></td><td class="muted">Opening balance</td><td></td><td></td>
					<td class="num"><Amount cents={data.ledger.opening_balance_cents} /></td>
				</tr>
			{/if}
			{#each data.ledger.lines as l (l.line_id)}
				<tr class="clickable" onclick={(ev) => openRow(ev, `/journal/${l.journal_entry_id}`)}>
					<td class="mono">{l.entry_date}</td>
					<td><a class="quiet" href="/journal/{l.journal_entry_id}">#{l.journal_entry_id}</a></td>
					<td>
						{l.description}
						{#each l.tags as t (tagKey(t))}
							<span class="badge tag {t.tag}" title={t.module_id ? `Set by ${t.module_id}` : 'Set by a person'}>{tagLabel(t)}</span>
						{/each}
						{#if l.memo}<div class="muted small">{l.memo}</div>{/if}
					</td>
					<td class="num"><Amount cents={l.debit_cents} blankZero /></td>
					<td class="num"><Amount cents={l.credit_cents} blankZero /></td>
					<td class="num"><Amount cents={l.running_balance_cents} /></td>
				</tr>
			{:else}
				<tr><td colspan="6" class="empty">No postings in this period.</td></tr>
			{/each}
		</tbody>
		<tfoot>
			<tr>
				<td colspan="5">Closing balance</td>
				<td class="num"><Amount cents={data.ledger.closing_balance_cents} currency={account.currency} /></td>
			</tr>
		</tfoot>
	</table>
</div>

<style>
	.close h2 {
		margin: 0 0 0.5rem;
		font-size: 1.05rem;
	}
	.close .choice {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
		margin: 0.4rem 0;
	}
	.close .choice select {
		width: auto;
		max-width: 100%;
	}
	.close .indent {
		margin-left: 1.6rem;
	}
	.root-tools {
		border-color: var(--danger);
	}
	.clearing.off {
		color: var(--warn);
	}
</style>
