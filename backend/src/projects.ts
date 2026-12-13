// Projects: a piece of work, usually for one customer. One list shared by
// Ledger (its Projects page) and every module (ctx.projects), so the invoicing
// module, the time-tracking module and the rest bill, log and report against
// the same project instead of each keeping its own. Like entities they are
// never deleted, only closed: other records point at them.

import type { App } from "./app.ts";
import { isPgError, queryRow, queryRows } from "./db.ts";
import { ConflictError, NotFoundError, ValidationError } from "./errors.ts";
import { log } from "./log.ts";
import { checkText, trimSpace } from "./text.ts";

export const PROJECT_STATUSES = ["active", "closed"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export interface Project {
	id: number;
	name: string;
	/** The customer it is for (an entity), or null for internal work. */
	entity_id: number | null;
	customer: { id: number; name: string } | null;
	code: string;
	notes: string;
	status: ProjectStatus;
	/** The module that added it; "" when a person did. */
	module_id: string;
	created_at: Date;
	updated_at: Date;
}

export interface ProjectInput {
	name?: unknown;
	entity_id?: unknown;
	code?: unknown;
	notes?: unknown;
	status?: unknown;
}

/** What modules' ctx.projects.onChange listeners are told. */
export interface ProjectChange {
	project_id: number;
	action: "created" | "updated";
	/** The module that made the change; null when a person did. */
	module_id: string | null;
}

export interface ProjectFilter {
	/** Only this customer's projects; 0 for those with no customer. */
	entity_id?: number | null;
	/** "active" (the default), "closed" or "all". */
	status?: ProjectStatus | "all" | null;
	/** Part of the name or code. */
	q?: string | null;
}

const COLUMNS = `p.id, p.name, p.entity_id, e.name AS customer_name, p.code, p.notes, p.status, p.module_id, p.created_at, p.updated_at`;
const FROM = `projects p LEFT JOIN entities e ON e.id = p.entity_id`;
type Row = Omit<Project, "id" | "entity_id" | "customer"> & { id: bigint; entity_id: bigint | null; customer_name: string | null };
const toProject = (r: Row): Project => {
	const { customer_name, ...rest } = r;
	const entityId = r.entity_id === null ? null : Number(r.entity_id);
	return { ...rest, id: Number(r.id), entity_id: entityId, customer: entityId === null ? null : { id: entityId, name: customer_name ?? "" } };
};
const KEYS = ["name", "entity_id", "code", "notes", "status"];

function check(v: ValidationError, input: ProjectInput, creating: boolean): void {
	const o = input as Record<string, unknown>;
	for (const k of Object.keys(o)) if (!KEYS.includes(k)) v.add(k, "unknown field");
	if (creating || o.name !== undefined) {
		if (typeof o.name !== "string") v.add("name", "is required");
		else checkText(v, "name", o.name, 1, 200);
	}
	if (o.entity_id !== undefined && o.entity_id !== null && !(Number.isSafeInteger(o.entity_id) && (o.entity_id as number) > 0)) v.add("entity_id", "must be a customer's id or null");
	if (o.code !== undefined) {
		if (typeof o.code !== "string") v.add("code", "must be text");
		else checkText(v, "code", o.code, 0, 50);
	}
	if (o.notes !== undefined) {
		if (typeof o.notes !== "string") v.add("notes", "must be text");
		else checkText(v, "notes", o.notes, 0, 5000);
	}
	if (o.status !== undefined && !PROJECT_STATUSES.includes(o.status as ProjectStatus)) v.add("status", "must be active or closed");
}

/** The customer must exist and be a customer (an inactive one is kept on projects it already has). */
async function checkCustomer(app: App, v: ValidationError, entityId: number | null, current: number | null = null): Promise<void> {
	if (entityId === null || entityId === current) return;
	const e = await queryRow<{ is_customer: boolean; is_active: boolean }>(app.db, `SELECT is_customer, is_active FROM entities WHERE id = $1`, [entityId]);
	if (!e) v.add("entity_id", "no such customer");
	else if (!e.is_customer) v.add("entity_id", "is not a customer: make them one under Entities first");
	else if (!e.is_active) v.add("entity_id", "is inactive");
}

const duplicate = (name: string) => new ConflictError(`there is already a project called ${name} for that customer`);

function announce(app: App, change: ProjectChange): void {
	for (const m of app.modules?.modules.values() ?? []) {
		if (m.error) continue;
		for (const fn of m.projectListeners ?? []) {
			Promise.resolve()
				.then(() => fn(change))
				.catch((err: Error) => log.error("module project listener failed", { module: m.manifest.id, err: err.message }));
		}
	}
}

export async function listProjects(app: App, f: ProjectFilter = {}): Promise<Project[]> {
	const status = f.status ?? "active";
	const rows = await queryRows<Row>(
		app.db,
		`SELECT ${COLUMNS} FROM ${FROM}
		  WHERE ($1::text = 'all' OR p.status = $1)
		    AND ($2::bigint IS NULL OR ($2 = 0 AND p.entity_id IS NULL) OR p.entity_id = $2)
		    AND ($3::text IS NULL OR position(lower($3) IN lower(p.name || ' ' || p.code)) > 0)
		  ORDER BY p.status, lower(COALESCE(e.name, '')), lower(p.name), p.id`,
		[status, f.entity_id ?? null, f.q ? f.q.trim() || null : null],
	);
	return rows.map(toProject);
}

export async function getProject(app: App, id: number): Promise<Project> {
	const r = Number.isSafeInteger(id) && id > 0 ? await queryRow<Row>(app.db, `SELECT ${COLUMNS} FROM ${FROM} WHERE p.id = $1`, [id]) : null;
	if (!r) throw new NotFoundError();
	return toProject(r);
}

/** The project with that name (any capitals) for that customer (null: one with no customer), or null. */
export async function findProject(app: App, name: string, entityId: number | null = null): Promise<Project | null> {
	const r = await queryRow<Row>(
		app.db,
		`SELECT ${COLUMNS} FROM ${FROM} WHERE lower(btrim(p.name)) = lower($1) AND COALESCE(p.entity_id, 0) = $2`,
		[trimSpace(String(name)), entityId === null || entityId === undefined ? 0 : Number(entityId)],
	);
	return r ? toProject(r) : null;
}

export async function createProject(app: App, input: ProjectInput, moduleId: string | null = null): Promise<Project> {
	const v = new ValidationError();
	check(v, input, true);
	const entityId = input.entity_id === undefined || input.entity_id === null ? null : Number(input.entity_id);
	if (v.size === 0) await checkCustomer(app, v, entityId);
	v.throwIfAny();
	const name = trimSpace(input.name as string);
	let id: bigint;
	try {
		const r = await queryRow<{ id: bigint }>(
			app.db,
			`INSERT INTO projects (name, entity_id, code, notes, status, module_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
			[name, entityId, trimSpace((input.code as string | undefined) ?? ""), ((input.notes as string | undefined) ?? "").trim(), (input.status as string | undefined) ?? "active", moduleId ?? ""],
		);
		id = r!.id;
	} catch (err) {
		if (isPgError(err) && err.constraint === "projects_name_unique") throw duplicate(name);
		throw err;
	}
	announce(app, { project_id: Number(id), action: "created", module_id: moduleId });
	return getProject(app, Number(id));
}

export async function updateProject(app: App, id: number, input: ProjectInput, moduleId: string | null = null): Promise<Project> {
	const v = new ValidationError();
	check(v, input, false);
	if (Object.keys(input).length === 0) v.add("", "nothing to change");
	const cur = await getProject(app, id);
	const entityId = input.entity_id === undefined ? cur.entity_id : input.entity_id === null ? null : Number(input.entity_id);
	if (v.size === 0) await checkCustomer(app, v, entityId, cur.entity_id);
	v.throwIfAny();
	const next = {
		name: input.name === undefined ? cur.name : trimSpace(input.name as string),
		code: input.code === undefined ? cur.code : trimSpace(input.code as string),
		notes: input.notes === undefined ? cur.notes : (input.notes as string).trim(),
		status: (input.status as ProjectStatus | undefined) ?? cur.status,
	};
	try {
		await queryRow(app.db, `UPDATE projects SET name = $2, entity_id = $3, code = $4, notes = $5, status = $6, updated_at = now() WHERE id = $1`, [id, next.name, entityId, next.code, next.notes, next.status]);
	} catch (err) {
		if (isPgError(err) && err.constraint === "projects_name_unique") throw duplicate(next.name);
		throw err;
	}
	announce(app, { project_id: id, action: "updated", module_id: moduleId });
	return getProject(app, id);
}

/** The project with that name for that customer, added (or opened again) if needed. */
export async function ensureProject(app: App, name: string, entityId: number | null = null, details: ProjectInput = {}, moduleId: string | null = null): Promise<Project> {
	const cur = await findProject(app, name, entityId);
	if (cur) return cur.status === "active" ? cur : updateProject(app, cur.id, { status: "active" }, moduleId);
	try {
		return await createProject(app, { ...details, name, entity_id: entityId }, moduleId);
	} catch (err) {
		// Someone added it in the meantime.
		const again = err instanceof ConflictError ? await findProject(app, name, entityId) : null;
		if (!again) throw err;
		return again;
	}
}
