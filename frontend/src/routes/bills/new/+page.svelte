<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import BillForm from '#lib/components/BillForm.svelte';
	import { api, today, unwrap } from '#lib/api/client.ts';
	import type { BillFormValue } from '#lib/bills.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let busy = $state(false);
	let error = $state<unknown>(null);
	// ?vendor=<id> starts with that vendor chosen; ?document=<id> (from the Bills tab under Documents) with that file attached,
	// and its vendor and date when it has them.
	const q = page.url.searchParams;
	const doc = untrack(() => data.documents.find((d) => d.id === Number(q.get('document'))));
	const preset = Number(q.get('vendor')) || doc?.entity_id || 0;
	const initial: BillFormValue | null =
		preset || doc
			? { entity_id: preset, number: '', bill_date: doc?.doc_date ?? today(), due_date: null, description: '', memo: '', document_id: doc?.id ?? null, lines: [] }
			: null;

	async function save(b: BillFormValue) {
		busy = true;
		error = null;
		try {
			const made = unwrap(await api().POST('/bills', { body: { ...b, description: b.description || undefined } }));
			await goto(`/bills/${made.id}`);
		} catch (err) {
			error = err;
		} finally {
			busy = false;
		}
	}
</script>

<p class="muted small" style="margin-top:0">
	A vendor's bill to pay now or later. Entering it posts one entry: each line debited, the vendor's own account under accounts payable credited with
	the total, until it is paid.
</p>
<BillForm accounts={data.accounts} vendors={data.vendors} documents={data.documents} {initial} submitLabel="Enter bill" {busy} {error} onsubmit={save} oncancel={() => history.back()} />
