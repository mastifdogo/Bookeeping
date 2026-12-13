<script lang="ts">
	// Projects: one list shared by Ledger and its modules, like customers and
	// vendors. The invoicing module bills a project, the time-tracking module
	// logs hours to it; each keeps only its id. Closed, never deleted.
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import ErrorNotice from '#lib/components/ErrorNotice.svelte';
	import { api, unwrap, type Project } from '#lib/api/client.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let canEdit = $derived(page.data.user != null && page.data.user.role !== 'viewer');

	let q = $state('');
	let customer = $state('');
	let rows = $derived(
		data.projects.filter(
			(p) =>
				(customer === '' || String(p.entity_id ?? 0) === customer) &&
				(!q.trim() || `${p.name} ${p.code} ${p.customer?.name ?? ''}`.toLowerCase().includes(q.trim().toLowerCase()))
		)
	);
	let activeCustomers = $derived(data.customers.filter((c) => c.is_active));

	type Form = { name: string; entity_id: string; code: string; notes: string };
	const blank = (): Form => ({ name: '', entity_id: '', code: '', notes: '' });
	let form = $state<Form>(blank());
	let editing = $state<number | 'new' | null>(null);
	let busy = $state(false);
	let error = $state<unknown>(null);
	let notice = $state('');

	function start(p: Project | null) {
		error = null;
		notice = '';
		editing = p ? p.id : 'new';
		form = p ? { name: p.name, entity_id: p.entity_id === null ? '' : String(p.entity_id), code: p.code, notes: p.notes } : blank();
	}

	async function act(fn: () => Promise<string>) {
		busy = true;
		error = null;
		try {
			notice = await fn();
			editing = null;
			await invalidateAll();
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}

	const save = (ev: SubmitEvent) => {
		ev.preventDefault();
		const body = { name: form.name, entity_id: form.entity_id === '' ? null : Number(form.entity_id), code: form.code, notes: form.notes };
		return act(async () => {
			if (editing === 'new') {
				const p = unwrap(await api().POST('/projects', { body }));
				return `Added ${p.name}.`;
			}
			const p = unwrap(await api().PATCH('/projects/{projectId}', { params: { path: { projectId: editing as number } }, body }));
			return `Saved ${p.name}.`;
		});
	};
	const setStatus = (p: Project, status: 'active' | 'closed') =>
		act(async () => {
			unwrap(await api().PATCH('/projects/{projectId}', { params: { path: { projectId: p.id } }, body: { status } }));
			return status === 'closed' ? `${p.name} is closed: it stays on what was recorded for it but isn't offered for new work.` : `${p.name} is open again.`;
		});

	function toggleClosed(ev: Event) {
		goto((ev.currentTarget as HTMLInputElement).checked ? '?closed=1' : '?', { reset: false });
	}
</script>

<div class="toolbar">
	<span class="muted">Projects</span>
	<span class="spacer"></span>
	<label class="inline"><input type="checkbox" checked={data.includeClosed} onchange={toggleClosed} /> Show closed</label>
	{#if canEdit}<button class="primary" onclick={() => (editing === 'new' ? (editing = null) : start(null))}>{editing === 'new' ? 'Close' : '+ New'}</button>{/if}
</div>
<p class="muted small">One list for Ledger and its modules: invoices, quotes and logged hours can belong to a project. A project is for one customer, or none for internal work.</p>

{#if notice}<div class="notice ok">{notice}</div>{/if}

{#if editing !== null}
	<form class="card" onsubmit={save}>
		<ErrorNotice {error} />
		<div class="row">
			<label style="flex:2">Name <input bind:value={form.name} required maxlength="200" /></label>
			<label style="flex:2"
				>Customer
				<select bind:value={form.entity_id}>
					<option value="">None (internal)</option>
					{#each data.customers as c (c.id)}
						{#if c.is_active || String(c.id) === form.entity_id}<option value={String(c.id)}>{c.name}{c.is_active ? '' : ' (inactive)'}</option>{/if}
					{/each}
				</select>
			</label>
			<label style="flex:1">Code <input bind:value={form.code} maxlength="50" placeholder="optional" /></label>
		</div>
		<div class="row">
			<label style="flex:1">Notes <input bind:value={form.notes} maxlength="5000" /></label>
		</div>
		{#if activeCustomers.length === 0}<p class="muted small">No customers yet: <a href="/entities">add one under Entities</a>.</p>{/if}
		<p style="margin-bottom:0">
			<button class="primary" disabled={busy}>{editing === 'new' ? 'Add' : 'Save'}</button>
			<button type="button" onclick={() => (editing = null)}>Cancel</button>
		</p>
	</form>
{:else}
	<ErrorNotice {error} />
{/if}

<div class="toolbar">
	<select bind:value={customer} aria-label="Customer" style="max-width:16rem">
		<option value="">All customers</option>
		<option value="0">No customer (internal)</option>
		{#each data.customers as c (c.id)}<option value={String(c.id)}>{c.name}</option>{/each}
	</select>
	<input type="search" bind:value={q} placeholder="Find by name or code" aria-label="Find by name or code" style="max-width:16rem" />
</div>

<div class="table-wrap">
	{#if rows.length === 0}
		<div class="empty">{data.projects.length === 0 ? 'No projects yet.' : 'None match.'}</div>
	{:else}
		<table>
			<thead><tr><th>Project</th><th>Customer</th><th>Code</th><th>Added by</th><th></th></tr></thead>
			<tbody>
				{#each rows as p (p.id)}
					<tr class:closed={p.status === 'closed'}>
						<td>
							<strong>{p.name}</strong>{#if p.status === 'closed'} <span class="badge warn">closed</span>{/if}
							{#if p.notes}<div class="muted small">{p.notes}</div>{/if}
						</td>
						<td>{#if p.customer}<a href="/journal?entity_id={p.customer.id}">{p.customer.name}</a>{:else}<span class="muted">Internal</span>{/if}</td>
						<td>{p.code}</td>
						<td class="muted">{p.module_id || 'a person'}</td>
						<td class="num actions">
							{#if canEdit}
								<button disabled={busy} onclick={() => start(p)}>Edit</button>
								<button disabled={busy} onclick={() => setStatus(p, p.status === 'closed' ? 'active' : 'closed')}>{p.status === 'closed' ? 'Reopen' : 'Close'}</button>
							{/if}
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</div>

<style>
	.row {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		align-items: flex-end;
		margin-bottom: 0.6rem;
	}
	.actions {
		white-space: nowrap;
	}
	tr.closed td {
		color: var(--muted);
	}
</style>
