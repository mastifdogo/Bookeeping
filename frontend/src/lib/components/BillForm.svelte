<script lang="ts">
	import { untrack } from 'svelte';
	// A bill's fields: the vendor, their number, bill and due dates, the lines
	// (what each part of the bill is for) and the bill itself under Documents.
	// Used to enter a bill and to change one. Once a payment counts, only the
	// fields that don't touch the books can change (locked).
	import AccountSelect from './AccountSelect.svelte';
	import ErrorNotice from './ErrorNotice.svelte';
	import { api, today, unwrap, type Account, type Entity } from '#lib/api/client.ts';
	import { centsToInput, formatCents, parseSignedAmount } from '#lib/money.ts';
	import type { BillFormValue } from '#lib/bills.ts';

	let {
		accounts,
		vendors,
		documents,
		initial = null,
		locked = false,
		submitLabel,
		busy = false,
		error = null,
		onsubmit,
		oncancel
	}: {
		accounts: Account[];
		vendors: Entity[];
		documents: { id: number; title: string; bill_id?: number | null }[];
		initial?: (BillFormValue & { description_default?: boolean }) | null;
		/** Payments count: lines, vendor and date can't change. */
		locked?: boolean;
		submitLabel: string;
		busy?: boolean;
		error?: unknown;
		onsubmit: (b: BillFormValue) => void | Promise<void>;
		oncancel?: () => void;
	} = $props();

	type Line = { key: number; account_code: string; amount: string; memo: string };
	let nextKey = 0;
	const NEW = 'new';
	// The form's own copy, set once from what it was opened with.
	const init = untrack(() => initial);
	const onlyVendor = untrack(() => (vendors.length === 1 ? String(vendors[0].id) : ''));
	let vendor = $state(init?.entity_id ? String(init.entity_id) : onlyVendor);
	let vendorName = $state('');
	let number = $state(init?.number ?? '');
	let billDate = $state(init?.bill_date ?? today());
	let dueDate = $state(init?.due_date ?? '');
	let description = $state(init?.description ?? '');
	let memo = $state(init?.memo ?? '');
	let documentId = $state(init?.document_id == null ? '' : String(init.document_id));
	let lines = $state<Line[]>(
		init?.lines.length
			? init.lines.map((l) => ({ key: nextKey++, account_code: l.account_code, amount: centsToInput(l.amount_cents), memo: l.memo }))
			: [{ key: nextKey++, account_code: '', amount: '', memo: '' }]
	);
	let localError = $state<unknown>(null);

	// What a bill is for: not accounts payable or anyone's own account; one currency, the first line's.
	let lineAccounts = $derived(accounts.filter((a) => !a.entity && a.kind !== 'payable'));
	let currency = $derived(accounts.find((a) => a.code === lines[0]?.account_code)?.currency ?? null);
	let parsed = $derived(lines.map((l) => (l.amount.trim() === '' ? null : parseSignedAmount(l.amount))));
	let total = $derived(parsed.reduce<number>((t, c) => t + (c ?? 0), 0));
	let ready = $derived(
		(vendor !== '' && (vendor !== NEW || vendorName.trim() !== '')) &&
			billDate !== '' &&
			lines.length > 0 &&
			lines.every((l, i) => l.account_code !== '' && parsed[i] !== null && parsed[i] !== 0) &&
			total > 0
	);

	const addLine = () => (lines = [...lines, { key: nextKey++, account_code: lines.at(-1)?.account_code ?? '', amount: '', memo: '' }]);
	const removeLine = (key: number) => (lines = lines.filter((l) => l.key !== key));

	async function submit(e: SubmitEvent) {
		e.preventDefault();
		localError = null;
		if (!ready) return;
		if (dueDate && dueDate < billDate) {
			localError = new Error('The due date must not be before the bill date.');
			return;
		}
		try {
			let entityId = Number(vendor);
			if (vendor === NEW) {
				const v = unwrap(await api().POST('/entities', { body: { name: vendorName.trim(), is_vendor: true } }));
				entityId = v.id;
				vendors.push(v);
				vendor = String(v.id);
				vendorName = '';
			}
			await onsubmit({
				entity_id: entityId,
				number: number.trim(),
				bill_date: billDate,
				due_date: dueDate || null,
				description: description.trim(),
				memo,
				document_id: documentId === '' ? null : Number(documentId),
				lines: lines.map((l, i) => ({ account_code: l.account_code, amount_cents: parsed[i]!, memo: l.memo.trim() }))
			});
		} catch (err) {
			localError = err;
		}
	}
</script>

<form class="card" onsubmit={submit}>
	<ErrorNotice error={localError ?? error} />
	<div class="row">
		<label style="flex:2; min-width:12rem">
			Vendor
			<select bind:value={vendor} required disabled={locked}>
				<option value="" disabled>Choose a vendor…</option>
				{#each vendors as v (v.id)}<option value={String(v.id)}>{v.name}</option>{/each}
				<option value={NEW}>+ New vendor…</option>
			</select>
		</label>
		{#if vendor === NEW}
			<label style="flex:2; min-width:12rem">New vendor's name <input bind:value={vendorName} required maxlength="200" /></label>
		{/if}
		<label style="flex:1; min-width:9rem">Their number <input bind:value={number} maxlength="100" placeholder="Invoice #" /></label>
		<label>Bill date <input type="date" bind:value={billDate} required disabled={locked} /></label>
		<label>Due <input type="date" bind:value={dueDate} min={billDate} /></label>
	</div>

	<div class="table-wrap lines">
		<table>
			<thead>
				<tr><th>For (account)</th><th>Memo</th><th class="num">Amount</th><th></th></tr>
			</thead>
			<tbody>
				{#each lines as l, i (l.key)}
					<tr>
						<td style="min-width:14rem">
							{#if locked}
								<span class="mono">{l.account_code}</span> {accounts.find((a) => a.code === l.account_code)?.name ?? ''}
							{:else}
								<AccountSelect
									bind:value={l.account_code}
									accounts={i === 0 || !currency ? lineAccounts : lineAccounts.filter((a) => a.currency === currency)}
									label="Account of line {i + 1}"
									required
									defaults={{ type: 'expense', currency: currency ?? undefined }}
								/>
							{/if}
						</td>
						<td><input bind:value={l.memo} maxlength="500" disabled={locked} aria-label="Memo of line {i + 1}" placeholder="Memo" /></td>
						<td class="num">
							<input
								class="amount"
								inputmode="decimal"
								bind:value={l.amount}
								required
								disabled={locked}
								placeholder="0.00"
								size="10"
								aria-label="Amount of line {i + 1}"
								aria-invalid={parsed[i] === null && l.amount.trim() !== '' ? 'true' : undefined}
							/>
						</td>
						<td class="num">
							{#if !locked && lines.length > 1}<button type="button" class="link" onclick={() => removeLine(l.key)} aria-label="Remove line {i + 1}">Remove</button>{/if}
						</td>
					</tr>
				{/each}
			</tbody>
			<tfoot>
				<tr>
					<td colspan="2">{#if !locked}<button type="button" onclick={addLine}>+ Line</button>{/if}</td>
					<td class="num"><strong>{formatCents(total)}</strong> {currency ?? ''}</td>
					<td></td>
				</tr>
			</tfoot>
		</table>
	</div>
	{#if locked}<p class="muted small">It has payments, so its vendor, date and lines can't change. Take the payments off first to change them.</p>{/if}

	<div class="row">
		<label style="flex:2; min-width:14rem">Description <input bind:value={description} maxlength="500" placeholder="Bill {number || ''} - vendor" /></label>
		<label style="flex:2; min-width:14rem">
			<span>The bill (document){#if documentId}&nbsp;<a href="/api/v1/documents/{documentId}/file" target="_blank" rel="noopener">open it</a>{/if}</span>
			<select bind:value={documentId}>
				<option value="">— none —</option>
				{#each documents as d (d.id)}<option value={String(d.id)}>{d.title}</option>{/each}
			</select>
		</label>
	</div>
	<label>Memo <textarea bind:value={memo} maxlength="2000" rows="2"></textarea></label>
	<p style="margin-bottom:0">
		<button class="primary" disabled={busy || !ready}>{busy ? 'Saving…' : submitLabel}</button>
		{#if oncancel}<button type="button" onclick={oncancel}>Cancel</button>{/if}
		{#if !ready && total <= 0 && lines.every((l) => l.amount.trim() !== '')}<span class="muted small">The total must be more than zero.</span>{/if}
	</p>
</form>

<style>
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		align-items: flex-end;
		margin-bottom: 0.75rem;
	}
	select,
	textarea {
		width: 100%;
	}
	.lines {
		margin-bottom: 0.75rem;
	}
	.lines td input:not(.amount) {
		width: 100%;
	}
	/* Phones: each line stacked (account on top, memo and amount below) instead of a wide row. */
	@media (max-width: 640px) {
		.lines thead {
			display: none;
		}
		.lines tr {
			display: grid;
			grid-template-columns: minmax(0, 1fr) 7rem auto;
			gap: 0.4rem;
			align-items: center;
			padding: 0.5rem;
			border-bottom: 1px solid var(--border);
		}
		.lines td {
			display: block;
			padding: 0;
			border: none;
			min-width: 0 !important;
		}
		.lines tbody td:first-child {
			grid-column: 1 / -1;
		}
		.lines td input.amount {
			width: 100%;
		}
		.lines tfoot td:empty {
			display: none;
		}
	}
	button.link {
		background: none;
		border: none;
		padding: 0;
		color: var(--accent);
		cursor: pointer;
	}
</style>
