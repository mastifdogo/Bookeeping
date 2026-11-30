import { api, unwrapLoad } from '#lib/api/client.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, params }) => {
	const id = Number(params.id);
	const [bill, accounts, ents, docs] = await Promise.all([
		api(fetch).GET('/bills/{billId}', { params: { path: { billId: id } } }),
		api(fetch).GET('/accounts', { params: { query: { include_inactive: false } } }),
		api(fetch).GET('/entities'),
		api(fetch).GET('/documents', { params: { query: { kind: 'invoice', limit: 200 } } })
	]);
	return {
		bill: unwrapLoad(bill),
		accounts: unwrapLoad(accounts).data.filter((a) => !a.hidden),
		vendors: (ents.data?.data ?? []).filter((e) => e.is_vendor),
		documents: (docs.data?.data ?? []).map((d) => ({ id: d.id, title: d.title }))
	};
};
