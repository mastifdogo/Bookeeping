import { api, unwrapLoad } from '#lib/api/client.ts';
import type { PageLoad } from './$types';

const STATUSES = ['open', 'overdue', 'paid', 'void', 'all'] as const;
export type BillsShow = (typeof STATUSES)[number];

export const load: PageLoad = async ({ fetch, url }) => {
	const q = url.searchParams;
	const asked = q.get('status') ?? 'open';
	const status: BillsShow = (STATUSES as readonly string[]).includes(asked) ? (asked as BillsShow) : 'open';
	const entity = Number(q.get('vendor')) || null;
	const [bills, ents] = await Promise.all([
		api(fetch).GET('/bills', { params: { query: { status, entity_id: entity ?? undefined, limit: 500 } } }),
		api(fetch).GET('/entities')
	]);
	return { bills: unwrapLoad(bills).data, vendors: (ents.data?.data ?? []).filter((e) => e.is_vendor), status, vendor: entity };
};
