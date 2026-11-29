import { api, unwrapLoad } from '#lib/api/client.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, params }) => {
	const id = Number(params.id);
	const [res, statements, ents] = await Promise.all([
		api(fetch).GET('/reconciliations/{reconciliationId}', { params: { path: { reconciliationId: id } } }),
		api(fetch).GET('/documents', { params: { query: { kind: 'statement', limit: 200 } } }),
		api(fetch).GET('/entities')
	]);
	// Vendors, for a bill made when a credit card's reconciliation is finished.
	const vendors = (ents.data?.data ?? []).filter((e) => e.is_vendor && e.is_active);
	return { detail: unwrapLoad(res), statements: unwrapLoad(statements).data, vendors };
};
