import { api, unwrapLoad } from '#lib/api/client.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, params }) => {
	const id = Number(params.id);
	const [bill, accounts, ents, docs, older] = await Promise.all([
		api(fetch).GET('/bills/{billId}', { params: { path: { billId: id } } }),
		api(fetch).GET('/accounts', { params: { query: { include_inactive: false } } }),
		api(fetch).GET('/entities'),
		api(fetch).GET('/documents', { params: { query: { kind: 'bill', limit: 200 } } }),
		api(fetch).GET('/documents', { params: { query: { kind: 'invoice', limit: 100 } } })
	]);
	return {
		bill: unwrapLoad(bill),
		accounts: unwrapLoad(accounts).data.filter((a) => !a.hidden),
		vendors: (ents.data?.data ?? []).filter((e) => e.is_vendor),
		// Bills' files first, then invoices (where bills were filed before they had a kind of their own).
		documents: [...(docs.data?.data ?? []), ...(older.data?.data ?? [])].map((d) => ({ id: d.id, title: d.kind === 'invoice' ? `${d.title} (invoices)` : d.title, bill_id: d.bill_id, entity_id: d.entity_id, doc_date: d.doc_date }))
	};
};
