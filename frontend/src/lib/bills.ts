// Bills on the Bills page: what the form gives, and how a bill's status reads.
import type { Bill } from '#lib/api/client.ts';

export type BillFormValue = {
	entity_id: number;
	number: string;
	bill_date: string;
	due_date: string | null;
	description: string;
	memo: string;
	document_id: number | null;
	lines: { account_code: string; amount_cents: number; memo: string }[];
};

/** The status as a badge: its words and its colour class. */
export function billBadge(b: Pick<Bill, 'status' | 'overdue'>): { label: string; cls: string } {
	if (b.status === 'void') return { label: 'void', cls: '' };
	if (b.status === 'paid') return { label: 'paid', cls: 'ok' };
	if (b.overdue) return { label: b.status === 'partially_paid' ? 'overdue, part paid' : 'overdue', cls: 'danger' };
	return b.status === 'partially_paid' ? { label: 'partially paid', cls: 'warn' } : { label: 'open', cls: 'warn' };
}
