<script lang="ts">
	// One bill: its lines and payments; pay it (in parts), change it while
	// nothing is paid, void it once its payments are off.
	import { page } from '$app/state';
	import Amount from '#lib/components/Amount.svelte';
	import AccountSelect from '#lib/components/AccountSelect.svelte';
	import BillForm from '#lib/components/BillForm.svelte';
	import ErrorNotice from '#lib/components/ErrorNotice.svelte';
	import { api, kindLabel, today, unwrap, type BillDetail, type Currency } from '#lib/api/client.ts';
	import { billBadge, type BillFormValue } from '#lib/bills.ts';
	import { centsToInput, formatCents, parseAmount } from '#lib/money.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let b = $state<BillDetail>(undefined!);
	$effect.pre(() => {
		b = data.bill;
	});
	let canEdit = $derived(page.data.user != null && page.data.user.role !== 'viewer');
	let active = $derived(b.status !== 'void');
	let badge = $derived(billBadge(b));
	let counted = $derived(b.payments.filter((p) => p.counted));

	let mode = $state<'pay' | 'link' | 'edit' | 'void' | null>(null);
	let busy = $state(false);
	let error = $state<unknown>(null);
	let notice = $state('');

	async function run(fn: () => Promise<BillDetail>, done: string) {
		busy = true;
		error = null;
		notice = '';
		try {
			b = await fn();
			mode = null;
			notice = done;
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}
	const path = () => ({ params: { path: { billId: b.id } } });

	// --- Pay ---------------------------------------------------------------
	const isBank = (a: (typeof data.accounts)[number]) => a.kind === 'chequing' || a.kind === 'savings' || a.kind === 'credit_card';
	let payAccounts = $derived(
		[...data.accounts.filter(isBank), ...data.accounts.filter((a) => !isBank(a) && !a.entity && (a.type === 'asset' || a.type === 'liability') && a.kind !== 'payable')]
			.filter((a) => a.currency === b.currency)
			.map((a) => ({ ...a, name: a.kind ? `${a.name} (${kindLabel(a.kind)})` : a.name }))
	);
	let payFrom = $state('');
	let payDate = $state(today());
	let payAmount = $state('');
	let payRef = $state('');
	let linkEntry = $state('');
	let linkAmount = $state('');
	function startPay(m: 'pay' | 'link') {
		payAmount = centsToInput(b.left_cents);
		linkAmount = '';
		mode = m;
	}
	function pay(e: SubmitEvent) {
		e.preventDefault();
		const cents = parseAmount(payAmount);
		if (cents === null || cents <= 0) return (error = new Error('The amount must be more than zero, such as 123.45.'));
		run(
			async () => unwrap(await api().POST('/bills/{billId}/payments', { ...path(), body: { account_code: payFrom, entry_date: payDate, amount_cents: cents, reference: payRef.trim() || undefined } })),
			cents < b.left_cents ? `Paid ${formatCents(cents)} ${b.currency}; ${formatCents(b.left_cents - cents)} is left.` : `Paid ${formatCents(cents)} ${b.currency}: the bill is paid.`
		);
	}
	function link(e: SubmitEvent) {
		e.preventDefault();
		const entryId = Number(linkEntry.replace(/^#/, ''));
		const cents = linkAmount.trim() === '' ? undefined : parseAmount(linkAmount);
		if (!Number.isSafeInteger(entryId) || entryId < 1) return (error = new Error('Give the payment entry’s number, such as 123.'));
		if (cents === null || (cents !== undefined && cents <= 0)) return (error = new Error('The amount must be more than zero, such as 123.45.'));
		run(async () => unwrap(await api().POST('/bills/{billId}/payments', { ...path(), body: { entry_id: entryId, amount_cents: cents } })), `Entry #${entryId} is linked as a payment.`);
	}
	function removePayment(entryId: number) {
		if (!confirm(`Take entry #${entryId} off this bill? The payment entry stays in the books; reverse it there if it was a mistake.`)) return;
		run(async () => unwrap(await api().DELETE('/bills/{billId}/payments/{entryId}', { params: { path: { billId: b.id, entryId } } })), `Entry #${entryId} is no longer a payment of this bill.`);
	}

	// --- Edit and void --------------------------------------------------------
	let initial = $derived<BillFormValue>({
		entity_id: b.vendor.id,
		number: b.number,
		bill_date: b.bill_date,
		due_date: b.due_date,
		description: b.description,
		memo: b.memo,
		document_id: b.document_id,
		lines: b.lines.map((l) => ({ account_code: l.account_code, amount_cents: l.amount_cents, memo: l.memo }))
	});
	function save(v: BillFormValue) {
		const locked = b.paid_cents > 0;
		const same = JSON.stringify(v.lines) === JSON.stringify(initial.lines);
		return run(
			async () =>
				unwrap(
					await api().PATCH('/bills/{billId}', {
						...path(),
						body: {
							number: v.number,
							due_date: v.due_date,
							description: v.description || undefined,
							memo: v.memo,
							document_id: v.document_id,
							...(locked ? {} : { entity_id: v.entity_id, bill_date: v.bill_date, ...(same ? {} : { lines: v.lines }) })
						}
					})
				),
			'Saved.'
		);
	}
	let voidReason = $state('');
	function doVoid(e: SubmitEvent) {
		e.preventDefault();
		run(async () => unwrap(await api().POST('/bills/{billId}/void', { ...path(), body: { reason: voidReason.trim() || undefined } })), 'The bill is void: its entry is reversed.');
	}
</script>

<div class="toolbar">
	<h1 style="margin:0">
		{b.vendor.name}{#if b.number}<span class="muted">&nbsp;·&nbsp;</span><span class="mono">{b.number}</span>{/if}
		<span class="badge {badge.cls}">{badge.label}</span>
	</h1>
	<span class="spacer"></span>
	{#if canEdit && active}
		{#if b.left_cents > 0}
			<button class="primary" disabled={busy} onclick={() => startPay('pay')}>Pay</button>
			<button disabled={busy} onclick={() => startPay('link')} title="An entry already in the books pays it (a cheque entered earlier, a bank import)">Link a payment</button>
		{/if}
		<button disabled={busy} onclick={() => (mode = mode === 'edit' ? null : 'edit')}>Edit</button>
		<button disabled={busy || counted.length > 0} onclick={() => (mode = 'void')} title={counted.length > 0 ? 'Take its payments off first' : 'Reverse its entry'}>Void</button>
	{/if}
</div>

{#if notice}<div class="notice ok">{notice}</div>{/if}
{#if mode !== 'edit'}<ErrorNotice {error} />{/if}

{#if mode === 'pay'}
	<form class="card act" onsubmit={pay}>
		<h2>Pay</h2>
		<div class="row">
			<label style="flex:2; min-width:14rem">
				Paid from
				<AccountSelect bind:value={payFrom} accounts={payAccounts} label="Paid from" required placeholder="Bank or card…" defaults={{ type: 'asset', currency: b.currency as Currency }} />
			</label>
			<label>Date <input type="date" bind:value={payDate} required /></label>
			<label>Amount <input class="amount" inputmode="decimal" bind:value={payAmount} required size="10" /></label>
			<label style="flex:1; min-width:9rem">Reference <input bind:value={payRef} maxlength="100" placeholder="Cheque / confirmation #" /></label>
		</div>
		<p class="muted small">{formatCents(b.left_cents)} {b.currency} is left. Pay less for a part payment; the rest stays to pay.</p>
		<p style="margin-bottom:0">
			<button class="primary" disabled={busy || !payFrom}>Pay</button>
			<button type="button" onclick={() => (mode = null)}>Cancel</button>
		</p>
	</form>
{:else if mode === 'link'}
	<form class="card act" onsubmit={link}>
		<h2>Link a payment already in the books</h2>
		<div class="row">
			<label>Entry # <input bind:value={linkEntry} required size="8" inputmode="numeric" placeholder="123" /></label>
			<label>Amount (optional) <input class="amount" inputmode="decimal" bind:value={linkAmount} size="10" placeholder="all of it" /></label>
		</div>
		<p class="muted small">
			The entry stays as it is; it is shown as a payment of this bill. Give an amount when it pays several bills. Find it under
			<a href="/journal?entity_id={b.vendor.id}" target="_blank" rel="noopener">{b.vendor.name}'s entries</a>.
		</p>
		<p style="margin-bottom:0">
			<button class="primary" disabled={busy}>Link</button>
			<button type="button" onclick={() => (mode = null)}>Cancel</button>
		</p>
	</form>
{:else if mode === 'void'}
	<form class="card act" onsubmit={doVoid}>
		<h2>Void this bill</h2>
		<p class="small">Its entry #{b.entry_id} is reversed, so nothing is owed for it. The bill stays listed as void. This can't be undone.</p>
		<label>Why (optional) <input bind:value={voidReason} maxlength="500" placeholder="Entered twice, cancelled…" /></label>
		<p style="margin-bottom:0">
			<button class="danger" disabled={busy}>Void bill</button>
			<button type="button" onclick={() => (mode = null)}>Cancel</button>
		</p>
	</form>
{:else if mode === 'edit'}
	<BillForm
		accounts={data.accounts}
		vendors={data.vendors}
		documents={data.documents}
		{initial}
		locked={b.paid_cents > 0}
		submitLabel="Save"
		{busy}
		{error}
		onsubmit={save}
		oncancel={() => (mode = null)}
	/>
{/if}

<div class="summary">
	<div class="card stat">
		<span class="muted small">Total</span>
		<strong class="big"><Amount cents={b.total_cents} /> <span class="small muted">{b.currency}</span></strong>
	</div>
	<div class="card stat">
		<span class="muted small">Paid</span>
		<strong class="big"><Amount cents={b.paid_cents} /></strong>
		<span class="muted small">{counted.length} payment{counted.length === 1 ? '' : 's'}</span>
	</div>
	<div class="card stat" class:due={active && b.left_cents > 0} class:late={b.overdue}>
		<span class="muted small">Left to pay</span>
		<strong class="big"><Amount cents={active ? b.left_cents : 0} /></strong>
		<span class="small">
			{#if !active}Void{b.void_reason ? `: ${b.void_reason}` : ''}{:else if b.left_cents === 0}Paid in full{:else if b.due_date}Due {b.due_date}{b.overdue ? ': overdue' : ''}{:else}No due date{/if}
		</span>
	</div>
</div>

<div class="card facts">
	<dl>
		<dt>Bill date</dt><dd class="mono">{b.bill_date}</dd>
		<dt>Due</dt><dd class="mono">{b.due_date ?? '—'}</dd>
		<dt>Description</dt><dd>{b.description}</dd>
		<dt>Entry</dt><dd>{#if b.entry_id}<a href="/journal/{b.entry_id}">#{b.entry_id}</a>{:else}—{/if}{#if b.void_entry_id} · reversed by <a href="/journal/{b.void_entry_id}">#{b.void_entry_id}</a>{/if}</dd>
		{#if b.document_id}<dt>The bill</dt><dd><a href="/api/v1/documents/{b.document_id}/file" target="_blank" rel="noopener">{b.document_title ?? 'Open'}</a></dd>{/if}
		{#if b.memo}<dt>Memo</dt><dd class="pre">{b.memo}</dd>{/if}
		<dt>Entered</dt><dd>{b.module_id ? `by the ${b.module_id} module` : b.created_by ? `by ${b.created_by}` : ''}{b.voided_at ? ` · voided${b.voided_by ? ` by ${b.voided_by}` : ''}` : ''}</dd>
	</dl>
</div>

<h2>Lines</h2>
<div class="table-wrap">
	<table>
		<thead><tr><th>Account</th><th>Memo</th><th class="num">Amount</th></tr></thead>
		<tbody>
			{#each b.lines as l (l.line_number)}
				<tr><td><a href="/accounts/{l.account_code}" class="mono">{l.account_code}</a> {l.account_name}</td><td>{l.memo}</td><td class="num"><Amount cents={l.amount_cents} /></td></tr>
			{/each}
		</tbody>
	</table>
</div>

<h2>Payments</h2>
<div class="table-wrap">
	{#if b.payments.length === 0}
		<div class="empty">None yet.</div>
	{:else}
		<table>
			<thead><tr><th>Date</th><th>Entry</th><th>Description</th><th class="num">Amount</th><th></th></tr></thead>
			<tbody>
				{#each b.payments as p (p.entry_id)}
					<tr class:void={!p.counted}>
						<td class="mono">{p.entry_date}</td>
						<td><a href="/journal/{p.entry_id}">#{p.entry_id}</a></td>
						<td>{p.description}{#if !p.counted} <span class="badge">reversed</span>{/if}{#if p.note}<div class="muted small">{p.note}</div>{/if}</td>
						<td class="num"><Amount cents={p.amount_cents} /></td>
						<td class="num">{#if canEdit && active}<button class="link" disabled={busy} onclick={() => removePayment(p.entry_id)}>Take off</button>{/if}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</div>

<style>
	.spacer {
		flex: 1;
	}
	.act h2 {
		margin: 0 0 0.6rem;
		font-size: 1.05rem;
	}
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		align-items: flex-end;
		margin-bottom: 0.6rem;
	}
	.summary {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
		gap: 1rem;
		margin: 1rem 0;
	}
	.stat {
		display: flex;
		flex-direction: column;
		gap: 0.2rem;
		margin: 0;
	}
	.big {
		font-size: 1.5rem;
	}
	.due {
		box-shadow: inset 4px 0 var(--warn);
	}
	.late {
		box-shadow: inset 4px 0 var(--danger, #b91c1c);
	}
	.facts dl {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 0.3rem 1rem;
		margin: 0;
	}
	.facts dt {
		color: var(--muted);
	}
	.facts dd {
		margin: 0;
	}
	.pre {
		white-space: pre-wrap;
	}
	h2 {
		font-size: 1.1rem;
		margin: 1.25rem 0 0.5rem;
	}
	tr.void td {
		color: var(--muted);
	}
	button.link {
		background: none;
		border: none;
		padding: 0;
		color: var(--accent);
		cursor: pointer;
	}
</style>
