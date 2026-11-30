<script lang="ts">
	// Vendors' bills, kept by Ledger and shared with modules (ctx.bills).
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import Amount from '#lib/components/Amount.svelte';
	import { billBadge } from '#lib/bills.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let canEdit = $derived(page.data.user != null && page.data.user.role !== 'viewer');
	let q = $state('');
	let rows = $derived(
		data.bills.filter((b) => {
			const s = q.trim().toLowerCase();
			return !s || b.number.toLowerCase().includes(s) || b.vendor.name.toLowerCase().includes(s) || b.description.toLowerCase().includes(s);
		})
	);
	// What is left to pay, per currency, of the bills shown.
	let owed = $derived(
		[...rows.reduce((m, b) => m.set(b.currency, (m.get(b.currency) ?? 0) + b.left_cents), new Map<string, number>())].filter(([, c]) => c > 0)
	);

	function show(status: string, vendor: number | null) {
		const p = new URLSearchParams();
		if (status !== 'open') p.set('status', status);
		if (vendor) p.set('vendor', String(vendor));
		goto(`?${p}`);
	}
	const openRow = (e: MouseEvent, id: number) => {
		if (!(e.target as HTMLElement).closest('a, button, input')) goto(`/bills/${id}`);
	};
</script>

<div class="toolbar">
	<div class="segmented" role="radiogroup" aria-label="Show">
		{#each [['open', 'To pay'], ['overdue', 'Overdue'], ['paid', 'Paid'], ['void', 'Void'], ['all', 'All']] as [v, label] (v)}
			<label class:on={data.status === v}><input type="radio" name="status" value={v} checked={data.status === v} onchange={() => show(v, data.vendor)} /> {label}</label>
		{/each}
	</div>
	<select aria-label="Vendor" style="max-width:14rem" value={data.vendor ? String(data.vendor) : ''} onchange={(e) => show(data.status, Number(e.currentTarget.value) || null)}>
		<option value="">All vendors</option>
		{#each data.vendors as v (v.id)}<option value={String(v.id)}>{v.name}</option>{/each}
	</select>
	<input type="search" bind:value={q} placeholder="Find by number or vendor" aria-label="Find" style="max-width:14rem" />
	<span class="spacer"></span>
	{#if canEdit}<a class="button primary" href="/bills/new{data.vendor ? `?vendor=${data.vendor}` : ''}">+ New bill</a>{/if}
</div>

{#if owed.length > 0}
	<p class="small" style="margin-top:0">
		Left to pay on these:
		{#each owed as [cur, cents], i (cur)}{i > 0 ? ' · ' : ''}<strong><Amount {cents} /></strong> {cur}{/each}
	</p>
{/if}

<div class="table-wrap">
	{#if rows.length === 0}
		<div class="empty">
			{data.bills.length === 0
				? data.status === 'open'
					? 'No bills to pay.'
					: 'No bills here.'
				: 'None match.'}
			{#if canEdit && data.bills.length === 0}<a href="/bills/new">Enter a bill</a>{/if}
		</div>
	{:else}
		<table>
			<thead>
				<tr><th>Date</th><th>Vendor</th><th>Number</th><th>Due</th><th>Status</th><th class="num">Total</th><th class="num">Left to pay</th></tr>
			</thead>
			<tbody>
				{#each rows as b (b.id)}
					{@const badge = billBadge(b)}
					<tr class="clickable" class:void={b.status === 'void'} onclick={(e) => openRow(e, b.id)}>
						<td class="mono">{b.bill_date}</td>
						<td><a href="/bills/{b.id}">{b.vendor.name}</a>{#if b.description && !b.description.startsWith('Bill')}<div class="muted small">{b.description}</div>{/if}</td>
						<td>{b.number}</td>
						<td class="mono" class:late={b.overdue}>{b.due_date ?? ''}</td>
						<td><span class="badge {badge.cls}">{badge.label}</span></td>
						<td class="num"><Amount cents={b.total_cents} /> <span class="muted small">{b.currency}</span></td>
						<td class="num">{#if b.status !== 'void'}<Amount cents={b.left_cents} blankZero />{/if}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</div>

<style>
	tr.clickable {
		cursor: pointer;
	}
	tr.void td {
		color: var(--muted);
		text-decoration: line-through;
	}
	tr.void td:nth-child(5) {
		text-decoration: none;
	}
	.late {
		color: var(--danger, #b91c1c);
		font-weight: 600;
	}
	.spacer {
		flex: 1;
	}
</style>
