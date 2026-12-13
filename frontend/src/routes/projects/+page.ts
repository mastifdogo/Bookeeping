import { api, unwrapLoad } from '#lib/api/client.ts';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, url }) => {
	const includeClosed = url.searchParams.get('closed') === '1';
	const [projects, customers] = await Promise.all([
		api(fetch).GET('/projects', { params: { query: { status: includeClosed ? 'all' : 'active' } } }),
		api(fetch).GET('/entities', { params: { query: { role: 'customer', include_inactive: true } } })
	]);
	return { projects: unwrapLoad(projects).data, customers: unwrapLoad(customers).data, includeClosed };
};
