import { api, unwrapLoad } from '#lib/api/client.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch }) => {
	const [accounts, ents, docs] = await Promise.all([
		api(fetch).GET('/accounts', { params: { query: { include_inactive: false } } }),
		api(fetch).GET('/entities'),
		api(fetch).GET('/documents', { params: { query: { kind: 'invoice', limit: 200 } } })
	]);
	return {
		accounts: unwrapLoad(accounts).data.filter((a) => !a.hidden),
		vendors: (ents.data?.data ?? []).filter((e) => e.is_vendor && e.is_active),
		documents: (docs.data?.data ?? []).map((d) => ({ id: d.id, title: d.title }))
	};
};
