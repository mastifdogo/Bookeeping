// Database backups, on a schedule set in the app, to one of:
//
//   - the backup folder: a folder on the NAS that the Proxmox host mounts
//     and passes into the container at /backup (BACKUP_DIR), with
//     `sh pve-template.sh backup <ctid> <folder>`. Ledger just writes files
//     there. When it is mounted it is always used, and the NFS settings below
//     are ignored. This is the way to set backups up now (README, "Backups").
//   - an NFS export, reached with Ledger's own NFSv4.2 client (nfs.ts), so
//     nothing is mounted. The older way, kept until every server has moved
//     to the backup folder.
// (Ledger up to 0.46 could also back
// up to an SMB share, a mounted folder or Google Drive; their settings are
// dropped when the settings are next read.)
//
//   ledger backup run            back up now (ledger-backup.service; the updater
//                                runs it before installing a release)
//   ledger backup run --if-due   only if the schedule says so (ledger-backup.timer)
//
// With no NFS export set, backups are off: `ledger backup run` then keeps a
// local copy of each database on the server (BACKUP_STATE_DIR/local, the two
// newest), so an update still has a way back, and the dashboard says so.
//
// The app runs the same code for "Back up now". Settings and the outcome of
// the last run live in BACKUP_STATE_DIR (default /var/lib/ledger/backup, owned
// by the ledger user, mode 0700), outside the database.

import { spawn } from "node:child_process";
import { promises as fsp, statSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { getTypeParser, withDatabase } from "./db.ts";
import { csvRecord } from "./csv.ts";
import { csvText, writeGeneralLedger } from "./files.ts";
import { modulesDir, scanInstalled } from "./modules.ts";
import { listTree } from "./module-storage.ts";
import { closeLedgerNotice, postLedgerNotice } from "./dashboard.ts";
import { ConflictError, ValidationError } from "./errors.ts";
import { log } from "./log.ts";
import { accessHint, NF4DIR, NF4REG, NfsClient, NfsError, usedReservedPort, withNfs } from "./nfs.ts";
import { dueSlot, isTimeZone, nextScheduledTime, readSmallFile, writeFileAtomic } from "./update.ts";

export const CONFIG_FILE = "config.json";
export const STATUS_FILE = "status.json";

export function backupStateDir(): string {
	return process.env.BACKUP_STATE_DIR || "/var/lib/ledger/backup";
}

/**
 * The backup folder the Proxmox host passes in (BACKUP_DIR, default /backup),
 * or null when there is none. It must be a mount point: an empty /backup on
 * the container's own disk is not a backup, so it is never written to.
 * (BACKUP_DIR_MOUNT_CHECK=0 skips that check, for tests.)
 */
export function backupFolder(env: NodeJS.ProcessEnv = process.env): string | null {
	const dir = path.resolve(env.BACKUP_DIR || "/backup");
	try {
		const st = statSync(dir);
		if (!st.isDirectory()) return null;
		if (env.BACKUP_DIR_MOUNT_CHECK === "0") return dir;
		return statSync(path.dirname(dir)).dev !== st.dev ? dir : null;
	} catch {
		return null;
	}
}

/** The backup folder, when mounted, in place of the NFS export: always on. */
function withFolder(c: BackupConfig): BackupConfig {
	const folder = backupFolder();
	if (folder) c.share = { ...c.share, folder, enabled: true };
	else delete c.share.folder;
	return c;
}

export interface BackupSchedule {
	enabled: boolean;
	/** 0 = Sunday ... 6 = Saturday. */
	days: number[];
	/** "HH:MM", 24-hour. */
	time: string;
	timezone: string;
}

export interface ShareTarget {
	enabled: boolean;
	/**
	 * Set (never saved) while the host's backup folder is mounted: its path
	 * (/backup). Backups then go to <folder>/<directory>, and server, share,
	 * uid and gid are not used.
	 */
	folder?: string;
	/** The NFS server's name or IP address, the export's path (e.g. /mnt/tank/backups) and a folder inside it. */
	server: string;
	share: string;
	directory: string;
	/** The user and group ids Ledger sends (AUTH_SYS); a Mapall user on the NAS overrides them. */
	uid: number;
	gid: number;
	/** Backups older than this many days are deleted. */
	keep_days: number;
}

export interface BackupConfig {
	schedule: BackupSchedule;
	share: ShareTarget;
	/** Also save CSV copies beside each dump: the General Ledger and each module's tables. */
	include_csv: boolean;
}

export type BackupState = "idle" | "running" | "ok" | "warning" | "error";

export interface TargetResult {
	target: "share";
	ok: boolean;
	message: string;
}

export interface BackupStatus {
	state: BackupState;
	trigger: "manual" | "scheduled" | null;
	started_at: string | null;
	finished_at: string | null;
	message: string;
	file: string | null;
	size_bytes: number | null;
	results: TargetResult[];
	last_scheduled_for: string | null;
	/** When each destination last received a backup. */
	last_ok: { share: string | null };
}

const EMPTY_STATUS: BackupStatus = {
	state: "idle",
	trigger: null,
	started_at: null,
	finished_at: null,
	message: "",
	file: null,
	size_bytes: null,
	results: [],
	last_scheduled_for: null,
	last_ok: { share: null },
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// ledger-<stamp>.dump for the main database, ledger-<database>-<stamp>.dump
// for each other organization's.
// With CSV copies beside each dump: ledger[-<database>]-<stamp>-general-ledger.csv
// and ledger[-<database>]-<stamp>-<module>[-<table>].csv.
const DUMP_RE = /^ledger-(?:([a-z0-9_]+)-)?(\d{8}T\d{6}Z)(?:-([a-z0-9-]+))?\.(dump|csv)$/;
// Each backup run is one folder named with its date and time in the backup
// schedule's time zone and that zone's UTC offset, e.g.
// ledger-2026-11-11_20-30-00-0600, holding ledger.dump, general-ledger.csv,
// <module>[-<table>].csv and, for other organizations' books,
// <database>.dump and <database>-….csv. (Before 0.13.1 the files sat side by
// side, named by DUMP_RE; those are still tidied away.)
// Beside it, each run leaves settings-<same stamp>/settings.json: the
// organization's settings (its modules' settings and the backup schedule), a
// rolling backup of its own that a restore of the books doesn't touch.
const FOLDER_RE = /^(?:ledger|settings)-(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})([+-])(\d{2})(\d{2})$/;

/** The folder name for a backup made at `at` (ms), in time zone tz. */
export function backupFolderName(at: number, tz: string): string {
	const zone = isTimeZone(tz) ? tz : "UTC";
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
			.formatToParts(new Date(at))
			.map((x) => [x.type, x.value]),
	);
	const local = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
	const offset = Math.round((local - Math.floor(at / 1000) * 1000) / 60_000);
	const sign = offset < 0 ? "-" : "+";
	const abs = Math.abs(offset);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `ledger-${parts.year}-${parts.month}-${parts.day}_${parts.hour}-${parts.minute}-${parts.second}${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/** When the backup in a folder was made (ms), from its name; null if it isn't a backup folder. */
export function folderTime(name: string): number | null {
	const m = FOLDER_RE.exec(name);
	if (!m) return null;
	const local = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
	const offset = (m[7] === "-" ? -1 : 1) * (+m[8]! * 60 + +m[9]!);
	return local - offset * 60_000;
}

function localTimeZone(): string {
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
	return tz && isTimeZone(tz) ? tz : "UTC";
}

/** Before anything is saved: no NFS export, so backups are off. */
export function defaultConfig(env: NodeJS.ProcessEnv = process.env): BackupConfig {
	const keep = Number.parseInt(env.BACKUP_KEEP_DAYS ?? "", 10);
	return {
		schedule: { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], time: "02:30", timezone: localTimeZone() },
		share: { enabled: false, server: "", share: "", directory: "ledger-backups", uid: 990, gid: 990, keep_days: Number.isInteger(keep) && keep >= 1 && keep <= 3650 ? keep : 30 },
		include_csv: true,
	};
}

/** What readConfig keeps of a saved share: an NFS export only; anything else (SMB, a folder) means backups are off. */
function savedShare(v: Record<string, unknown> | undefined, def: ShareTarget): ShareTarget {
	const keep = Number.isInteger(v?.keep_days) && (v!.keep_days as number) >= 1 && (v!.keep_days as number) <= 3650 ? (v!.keep_days as number) : def.keep_days;
	// Saved by this version: no mode. Saved by an older one: mode says which destination
	// (an older file without mode, but with a user name or path, was an SMB share or a folder).
	const nfs = v !== undefined && ("mode" in v ? v.mode === "nfs" : !["username", "password", "domain", "path"].some((k) => k in v));
	if (!nfs) return { ...def, keep_days: keep };
	const str = (k: string, d: string) => (typeof v![k] === "string" ? (v[k] as string) : d);
	const id = (k: string) => (Number.isInteger(v[k]) && (v[k] as number) >= 0 ? (v[k] as number) : 990);
	const server = str("server", "");
	const share = str("share", "");
	return { enabled: v.enabled === true && server !== "" && share !== "", server, share, directory: str("directory", def.directory), uid: id("uid"), gid: id("gid"), keep_days: keep };
}

export async function readConfig(dir: string): Promise<BackupConfig> {
	const def = defaultConfig();
	const file = path.join(dir, CONFIG_FILE);
	const text = await readSmallFile(file);
	if (text === null) return withFolder(def);
	let v: Record<string, unknown>;
	try {
		v = JSON.parse(text) as Record<string, unknown>;
	} catch {
		return withFolder(def);
	}
	const obj = (x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);
	const c: BackupConfig = {
		schedule: { ...def.schedule, ...(obj(v.schedule) as Partial<BackupSchedule> | undefined) },
		share: savedShare(obj(v.share) ?? (obj(v.truenas) ? { ...obj(v.truenas), mode: "folder" } : undefined), def.share),
		include_csv: v.include_csv !== false,
	};
	// Settings from a version with other destinations (an SMB password, Google tokens):
	// written back without them, by the user who owns the settings (not root, whose
	// file the app could no longer read).
	const share = obj(v.share);
	const stale = "google" in v || "truenas" in v || (share !== undefined && Object.keys(share).some((k) => !["enabled", "server", "share", "directory", "uid", "gid", "keep_days"].includes(k)));
	if (stale) {
		const st = await fsp.stat(file).catch(() => null);
		if (st && process.getuid?.() === st.uid) await writeConfig(dir, c).catch((e: Error) => log.warn("backup settings: could not drop the old destinations", { err: e.message }));
	}
	return withFolder(c);
}

/**
 * Where an organization keeps its backup settings, status and working files:
 * the state directory itself for the main books ("" or the main database),
 * orgs/<database> inside it for any other organization.
 */
export function orgBackupDir(base: string, db: string): string {
	return db ? path.join(base, "orgs", db) : base;
}

/**
 * An organization's backup settings. Until its admins save their own, another
 * organization follows the main books' schedule and share, in a folder of its
 * own (named after its database) inside the main books' backup folder, so
 * its books are backed up from the start.
 */
export async function readOrgConfig(base: string, db: string): Promise<BackupConfig> {
	if (!db) return readConfig(base);
	const dir = orgBackupDir(base, db);
	if ((await readSmallFile(path.join(dir, CONFIG_FILE))) !== null) return readConfig(dir);
	const main = await readConfig(base);
	return withFolder({
		schedule: { ...main.schedule },
		include_csv: main.include_csv,
		share: { ...main.share, directory: main.share.directory ? `${main.share.directory}/${db}` : db },
	});
}

export async function writeConfig(dir: string, c: BackupConfig): Promise<void> {
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	// The backup folder is found, not chosen: it is never saved, and neither is
	// the "on" it brings (the NFS export's own switch is kept as it was).
	const { folder, ...share } = c.share;
	if (folder) {
		let before = false;
		try {
			before = (JSON.parse((await readSmallFile(path.join(dir, CONFIG_FILE))) ?? "{}") as { share?: { enabled?: unknown } }).share?.enabled === true;
		} catch {}
		share.enabled = before && share.server !== "" && share.share !== "";
	}
	const saved = share;
	await writeFileAtomic(path.join(dir, CONFIG_FILE), JSON.stringify({ ...c, share: saved }, null, 2) + "\n", 0o600);
}

export async function readBackupStatus(dir: string): Promise<BackupStatus> {
	const text = await readSmallFile(path.join(dir, STATUS_FILE));
	if (text === null) return { ...EMPTY_STATUS };
	try {
		const v = JSON.parse(text) as Partial<BackupStatus> & { last_ok?: { share?: string | null; truenas?: string | null } };
		// Results for destinations that are gone (Google Drive) are left out.
		const results = (v.results ?? []).filter((r) => (r.target as string) !== "google").map((r) => ({ ...r, target: "share" as const }));
		return { ...EMPTY_STATUS, ...v, results, last_ok: { share: v.last_ok?.share ?? v.last_ok?.truenas ?? null } };
	} catch {
		return { ...EMPTY_STATUS };
	}
}

async function writeStatus(dir: string, s: BackupStatus): Promise<void> {
	await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFileAtomic(path.join(dir, STATUS_FILE), JSON.stringify(s, null, 2) + "\n", 0o600);
}

/** Whether backups are set up on this server (install.sh creates the directory). */
export async function backupsInstalled(dir: string): Promise<boolean> {
	return (await fsp.stat(dir).catch(() => null))?.isDirectory() ?? false;
}

// ---------------------------------------------------------------------------
// Settings as the app shows and saves them
// ---------------------------------------------------------------------------

/** Settings for the browser (NFS has no secrets). */
export function publicConfig(c: BackupConfig) {
	return { schedule: c.schedule, include_csv: c.include_csv, share: c.share };
}

/** Applies a change from the settings page. */
export function applyConfigChange(c: BackupConfig, v: unknown): BackupConfig {
	const err = new ValidationError();
	const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
	const obj = (k: string, keys: string[]) => {
		const x = o[k];
		if (x === undefined || x === null) return null;
		if (typeof x !== "object" || Array.isArray(x)) {
			err.add(k, "must be an object");
			return null;
		}
		for (const key of Object.keys(x)) if (!keys.includes(key)) err.add(`${k}.${key}`, "unknown field");
		return x as Record<string, unknown>;
	};
	for (const k of Object.keys(o)) if (!["schedule", "share", "include_csv"].includes(k)) err.add(k, "unknown field");
	if (o.include_csv !== undefined && typeof o.include_csv !== "boolean") err.add("include_csv", "must be true or false");
	const next: BackupConfig = structuredClone(c);
	if (typeof o.include_csv === "boolean") next.include_csv = o.include_csv;

	const s = obj("schedule", ["enabled", "days", "time", "timezone"]);
	if (s) {
		if (typeof s.enabled !== "boolean") err.add("schedule.enabled", "must be true or false");
		const days = s.days;
		if (!Array.isArray(days) || days.length === 0 || days.length > 7 || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) || new Set(days).size !== days.length) {
			err.add("schedule.days", "must list one or more days of the week, 0 (Sunday) to 6 (Saturday)");
		}
		if (typeof s.time !== "string" || !TIME_RE.test(s.time)) err.add("schedule.time", 'must be a 24-hour time such as "02:30"');
		if (typeof s.timezone !== "string" || !isTimeZone(s.timezone)) err.add("schedule.timezone", "must be a time zone such as America/Toronto");
		next.schedule = { enabled: s.enabled as boolean, days: [...((days as number[]) ?? [])].sort((a, b) => a - b), time: s.time as string, timezone: s.timezone as string };
	}

	const t = obj("share", ["enabled", "server", "share", "directory", "uid", "gid", "keep_days"]);
	if (t) next.share = checkShare(t, c.share, err);
	err.throwIfAny();
	return next;
}

// ---------------------------------------------------------------------------
// The NFS export
// ---------------------------------------------------------------------------

const NAME = /^[^\\/:*?"<>|;\x00-\x1f]{1,80}$/;

/** Validates the export's settings from the page. Turned off, an empty server and export are fine. */
export function checkShare(t: Record<string, unknown>, cur: ShareTarget, err: ValidationError): ShareTarget {
	const str = (k: string) => (typeof t[k] === "string" ? (t[k] as string).trim() : t[k] === undefined ? "" : (err.add(`share.${k}`, "must be text"), ""));
	if (typeof t.enabled !== "boolean") err.add("share.enabled", "must be true or false");
	if (!Number.isInteger(t.keep_days) || (t.keep_days as number) < 1 || (t.keep_days as number) > 3650) err.add("share.keep_days", "must be 1 to 3650 days");
	const server = str("server").replace(/^nfs:\/\//, "").replace(/\/+$/, "");
	const share = str("share").replace(/(.)\/+$/, "$1");
	const directory = str("directory").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	// With the backup folder mounted, only the folder inside it and the days kept matter.
	const check = !cur.folder && (t.enabled === true || server !== "" || share !== "");
	if (check && !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$|^\[[0-9A-Fa-f:]+\]$/.test(server)) err.add("share.server", "must be the NFS server's name or IP address, e.g. truenas.local or 192.168.1.20");
	if (check && (!share.startsWith("/") || share.length > 1000 || /[\x00-\x1f]/.test(share))) err.add("share.share", "must be the export's path, e.g. /mnt/tank/backups");
	if (directory !== "" && (directory.length > 200 || !directory.split("/").every((d) => NAME.test(d) && d !== "." && d !== ".."))) err.add("share.directory", "must be a folder inside the export, e.g. ledger/backups");
	const id = (k: "uid" | "gid") => {
		if (t[k] === undefined) return cur[k] ?? 990;
		if (!Number.isInteger(t[k]) || (t[k] as number) < 0 || (t[k] as number) > 4294967294) err.add(`share.${k}`, "must be a number from 0 to 4294967294");
		return t[k] as number;
	};
	const out: ShareTarget = { enabled: t.enabled as boolean, server, share, directory, uid: id("uid"), gid: id("gid"), keep_days: t.keep_days as number };
	if (cur.folder) Object.assign(out, { folder: cur.folder, enabled: true });
	return out;
}

/** Where a backup goes, for messages: server:/export/folder. */
export function shareLabel(t: ShareTarget): string {
	if (t.folder) return path.join(t.folder, t.directory);
	return `${t.server}:${t.share}${t.directory ? `${t.share.endsWith("/") ? "" : "/"}${t.directory}` : ""}`;
}

/** Checks the export can be written to; reports free space. */
export async function testShare(t: ShareTarget, workDir: string): Promise<{ ok: boolean; message: string; free_bytes: number | null }> {
	return t.folder ? testFolder(t) : testNfs(t, workDir);
}

export interface BackupEntry {
	/** A backup folder (or, from before 0.13.1, a single .dump file). */
	name: string;
	size_bytes: number;
	modified_at: string;
}

/** The newest backups on the export, for the settings page: folders with their total size. */
export async function listShareDumps(t: ShareTarget, _workDir: string, limit = 10): Promise<BackupEntry[]> {
	return (t.folder ? listFolderDumps(t, limit) : listNfsDumps(t, limit)).catch(() => []);
}

const entryTime = (name: string) => folderTime(name) ?? dumpTime(name) ?? 0;
const newestFirst = (list: BackupEntry[]) => list.sort((a, b) => entryTime(b.name) - entryTime(a.name));

/** When a pre-0.13.1 backup file was made, from the stamp in its name (…-YYYYMMDDTHHMMSSZ[-…].dump|csv). */
function dumpTime(name: string): number | null {
	const m = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z(?:-[a-z0-9-]+)?\.(?:dump|csv)$/.exec(name);
	return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : null;
}

// ---------------------------------------------------------------------------
// Fetching a backup back (Settings → Backups → Restore)
// ---------------------------------------------------------------------------

/** Whether a name is a backup folder's (ledger-2026-11-11_20-30-00-0600). */
export const isBackupFolder = (name: string) => name.startsWith("ledger-") && FOLDER_RE.test(name);
/** Whether a name is a settings backup's folder (settings-2026-11-11_20-30-00-0600). */
export const isSettingsFolder = (name: string) => name.startsWith("settings-") && FOLDER_RE.test(name);
export const SETTINGS_FILE = "settings.json";

// Names Ledger itself gives files and folders in a backup; "_documents" (the file store) starts with an underscore.
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._ ()-]{0,127}$/;

/** Copies a backup folder from the export into dest (regular files only). */
export async function fetchShareBackup(t: ShareTarget, _workDir: string, name: string, dest: string): Promise<void> {
	if (!FOLDER_RE.test(name)) throw new Error(`${name} is not a backup folder`);
	await fsp.rm(dest, { recursive: true, force: true });
	await fsp.mkdir(dest, { recursive: true, mode: 0o700 });
	return t.folder ? fetchFolderBackup(t, name, dest) : fetchNfsBackup(t, name, dest);
}

/** Checks a dump file is a readable pg_dump archive. */
export const checkDump = (file: string) => run("pg_restore", ["--list", file]);

/** A file to put in a backup folder: where it is now, and its path inside the folder ("files/sales/a.pdf"). */
export interface BackupItem {
	src: string;
	rel: string;
}

/** The folders a set of items needs, parents first ("files", "files/sales", …). */
function foldersOf(items: BackupItem[]): string[] {
	const dirs = new Set<string>();
	for (const it of items) {
		const parts = it.rel.split("/").slice(0, -1);
		for (let k = 1; k <= parts.length; k++) dirs.add(parts.slice(0, k).join("/"));
	}
	return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

// The backup folder the Proxmox host passes in (/backup): plain files.

/** <folder>/<directory>, checked to stay inside the backup folder. */
function folderDir(t: ShareTarget): string {
	const root = t.folder!;
	const dir = path.resolve(root, t.directory);
	if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error(`${t.directory} is outside the backup folder`);
	return dir;
}

/** Why the backup folder can't be written, and what to do about it on the host. */
function folderHint(e: NodeJS.ErrnoException): string {
	if (e.code === "EACCES" || e.code === "EPERM" || e.code === "EROFS") {
		return ` On the Proxmox host, make the folder writable by Ledger's user (uid 990 in the container, 100990 on the host): chown -R 100990:100990 <the folder>, or map all users to it on the NAS; and check the mount isn't read-only (pct config <ctid>).`;
	}
	if (e.code === "ENOSPC") return " The NAS is full.";
	if (e.code === "EIO" || e.code === "ESTALE" || e.code === "ETIMEDOUT") return " The NAS may be off or unreachable from the Proxmox host.";
	return "";
}

async function onFolder<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (e) {
		(e as Error).message += folderHint(e as NodeJS.ErrnoException);
		throw e;
	}
}

async function testFolder(t: ShareTarget): Promise<{ ok: boolean; message: string; free_bytes: number | null }> {
	try {
		return await onFolder(async () => {
			const dir = folderDir(t);
			await fsp.mkdir(dir, { recursive: true, mode: 0o750 });
			const probe = path.join(dir, `.ledger-write-test-${process.pid}`);
			await fsp.writeFile(probe, "ok");
			await fsp.rm(probe, { force: true });
			const st = await fsp.statfs(dir).catch(() => null);
			const free = st ? st.bavail * st.bsize : null;
			return { ok: true, message: `${dir} is writable${free !== null ? `; ${(free / 1024 ** 3).toFixed(1)} GiB free` : ""}.`, free_bytes: free };
		});
	} catch (e) {
		return { ok: false, message: `Can't write to ${shareLabel(t)}: ${(e as Error).message}`, free_bytes: null };
	}
}

async function folderTreeSize(dir: string, depth = 0): Promise<number> {
	let size = 0;
	for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) size += depth < 5 ? await folderTreeSize(p, depth + 1) : 0;
		else if (e.isFile()) size += (await fsp.stat(p)).size;
	}
	return size;
}

async function listFolderDumps(t: ShareTarget, limit: number): Promise<BackupEntry[]> {
	const dir = folderDir(t);
	const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
	const out: BackupEntry[] = [];
	for (const e of entries) {
		const isDir = e.isDirectory() && FOLDER_RE.test(e.name);
		const isDump = e.isFile() && DUMP_RE.test(e.name) && e.name.endsWith(".dump");
		if (!isDir && !isDump) continue;
		const st = await fsp.stat(path.join(dir, e.name));
		out.push({ name: e.name, size_bytes: isDir ? 0 : st.size, modified_at: st.mtime.toISOString() });
	}
	const list = newestFirst(out).slice(0, limit);
	for (const b of list) if (FOLDER_RE.test(b.name)) b.size_bytes = await folderTreeSize(path.join(dir, b.name));
	return list;
}

async function fetchFolderBackup(t: ShareTarget, name: string, dest: string): Promise<void> {
	const top = path.join(folderDir(t), name);
	const st = await fsp.lstat(top).catch(() => null);
	if (!st?.isDirectory()) throw new Error(`${name} is no longer in ${shareLabel(t)}`);
	const walk = async (from: string, local: string, depth: number): Promise<void> => {
		await fsp.mkdir(local, { recursive: true, mode: 0o700 });
		for (const e of await fsp.readdir(from, { withFileTypes: true })) {
			if (!SAFE_NAME.test(e.name)) continue;
			// Links are skipped: only what Ledger itself wrote is read back.
			if (e.isDirectory()) {
				if (depth < 10) await walk(path.join(from, e.name), path.join(local, e.name), depth + 1);
			} else if (e.isFile()) await fsp.copyFile(path.join(from, e.name), path.join(local, e.name));
		}
	};
	await walk(top, dest, 0);
}

async function copyToFolder(folder: string, items: BackupItem[], t: ShareTarget, now: number): Promise<string> {
	return onFolder(async () => {
		const dir = folderDir(t);
		await fsp.mkdir(dir, { recursive: true, mode: 0o750 });
		// Copy into a temporary folder, then rename it, so a half-written backup never looks complete.
		const tmp = path.join(dir, `.${folder}.tmp`);
		await fsp.rm(tmp, { recursive: true, force: true });
		await fsp.mkdir(tmp, { mode: 0o750 });
		for (const d of foldersOf(items)) await fsp.mkdir(path.join(tmp, d), { recursive: true, mode: 0o750 });
		for (const it of items) await fsp.copyFile(it.src, path.join(tmp, it.rel));
		// A backup started in the same second (by hand, twice) replaces the first.
		await fsp.rm(path.join(dir, folder), { recursive: true, force: true });
		await fsp.rename(tmp, path.join(dir, folder));
		let removed = 0;
		for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
			if (e.name === folder) continue;
			const at = e.isDirectory() ? folderTime(e.name) : DUMP_RE.test(e.name) ? dumpTime(e.name) : null;
			if (at !== null && now - at > t.keep_days * 86_400_000) {
				await fsp.rm(path.join(dir, e.name), { recursive: true, force: true });
				if (isBackupFolder(e.name)) removed++;
			}
		}
		return `Saved ${folder} to ${dir}${removed ? `; removed ${removed} older than ${t.keep_days} days` : ""}.`;
	});
}

/** Copies a backup folder's files to wherever this organization's backups go. */
const copyOut = (folder: string, items: BackupItem[], t: ShareTarget, now: number) => (t.folder ? copyToFolder(folder, items, t, now) : copyToNfs(folder, items, t, now));

// An NFS export, through Ledger's own NFSv4.2 client.

/**
 * Whether a change of share settings points at another place on an NFS
 * server. NFS has no password (anyone may claim any uid), so like a folder on
 * the server only admins of the main books choose one: otherwise one
 * organization's admin could reach another's backups on the same export.
 */
export function nfsPlaceChanged(next: ShareTarget, cur: ShareTarget): boolean {
	// In the backup folder, only the folder inside it can change.
	if (cur.folder) return next.directory !== cur.directory;
	// Turning backups off, or clearing the export, is no new place to write to.
	if (!next.enabled && !next.server && !next.share) return false;
	return (["server", "share", "directory", "uid", "gid"] as const).some((k) => next[k] !== cur[k]);
}

const nfsTarget = (t: ShareTarget) => ({ server: t.server, export: t.share, uid: t.uid ?? 990, gid: t.gid ?? 990 });

/**
 * Runs fn on the export; on "permission denied" the error also says whose the
 * backup folder is against the uid/gid Ledger sends, and what to change on the NAS.
 */
async function onNfs<T>(t: ShareTarget, fn: (c: NfsClient) => Promise<T>): Promise<T> {
	return withNfs(nfsTarget(t), async (c) => {
		try {
			return await fn(c);
		} catch (e) {
			if (e instanceof NfsError && e.status === 13) e.message += await accessHint(c, nfsTarget(t), t.directory, "Ledger").catch(() => "");
			throw e;
		}
	});
}

async function testNfs(t: ShareTarget, workDir: string): Promise<{ ok: boolean; message: string; free_bytes: number | null }> {
	try {
		return await onNfs(t, async (c) => {
			const dir = await c.mkdirp(t.directory);
			await fsp.mkdir(workDir, { recursive: true, mode: 0o700 });
			const probe = path.join(workDir, `ledger-nfs-test-${process.pid}-${Date.now()}`);
			await fsp.writeFile(probe, "ok");
			try {
				await c.upload(dir, ".ledger-write-test", probe);
				await c.remove(dir, ".ledger-write-test");
			} finally {
				await fsp.rm(probe, { force: true });
			}
			const free = await c.freeBytes(dir).catch(() => null);
			const port = usedReservedPort() === false ? " Ledger connected from an ordinary port (its service lacks CAP_NET_BIND_SERVICE), so the NAS has to allow non-root mounts." : "";
			return { ok: true, message: `${shareLabel(t)} is writable${free !== null ? `; ${(free / 1024 ** 3).toFixed(1)} GiB free` : ""}.${port}`, free_bytes: free };
		});
	} catch (e) {
		const msg = (e as Error).message;
		// A server that only takes reserved ports answers a connection from another with "not permitted" or a refused credential.
		const hint = usedReservedPort() === false && /not permitted|credentials rejected|too weak/.test(msg) ? " Ledger could only connect from an ordinary port (its service lacks CAP_NET_BIND_SERVICE): allow non-root mounts on the NAS, or update Ledger's systemd units." : "";
		return { ok: false, message: `Can't write to ${shareLabel(t)}: ${msg}${hint}`, free_bytes: null };
	}
}

/** The total size of the files in a folder on the export (and its folders, a few levels down). */
async function nfsTreeSize(c: NfsClient, fh: Buffer, depth = 0): Promise<number> {
	let size = 0;
	for (const e of await c.readdir(fh)) {
		if (e.attr.type === NF4DIR) size += depth < 5 ? await nfsTreeSize(c, e.fh, depth + 1) : 0;
		else size += e.attr.size;
	}
	return size;
}

async function listNfsDumps(t: ShareTarget, limit: number): Promise<BackupEntry[]> {
	return withNfs(nfsTarget(t), async (c) => {
		const dir = await c.walk(t.directory);
		if (!dir) return [];
		const out: BackupEntry[] = [];
		for (const e of await c.readdir(dir)) {
			if (e.attr.type === NF4DIR && FOLDER_RE.test(e.name)) out.push({ name: e.name, size_bytes: 0, modified_at: new Date(e.attr.mtime).toISOString() });
			else if (e.attr.type === NF4REG && DUMP_RE.test(e.name) && e.name.endsWith(".dump")) out.push({ name: e.name, size_bytes: e.attr.size, modified_at: new Date(e.attr.mtime).toISOString() });
		}
		const list = newestFirst(out).slice(0, limit);
		for (const b of list) {
			if (!FOLDER_RE.test(b.name)) continue;
			const fh = (await c.lookup(dir, b.name))?.fh;
			if (fh) b.size_bytes = await nfsTreeSize(c, fh);
		}
		return list;
	});
}

async function fetchNfsBackup(t: ShareTarget, name: string, dest: string): Promise<void> {
	await withNfs(nfsTarget(t), async (c) => {
		const dir = await c.walk(t.directory);
		const top = dir ? await c.lookup(dir, name) : null;
		if (!top || top.attr.type !== NF4DIR) throw new Error(`${name} is no longer on ${shareLabel(t)}`);
		const walk = async (fh: Buffer, local: string, depth: number): Promise<void> => {
			await fsp.mkdir(local, { recursive: true, mode: 0o700 });
			for (const e of await c.readdir(fh)) {
				if (!SAFE_NAME.test(e.name)) continue;
				if (e.attr.type === NF4DIR) {
					if (depth < 10) await walk(e.fh, path.join(local, e.name), depth + 1);
				} else if (e.attr.type === NF4REG) await c.download(e.fh, path.join(local, e.name), e.name);
			}
		};
		await walk(top.fh, dest, 0);
	});
}

async function copyToNfs(folder: string, items: BackupItem[], t: ShareTarget, now: number): Promise<string> {
	return onNfs(t, async (c) => {
		const dir = await c.mkdirp(t.directory);
		// Upload into a temporary folder, then rename it, so a half-written backup never looks complete.
		const tmp = `.${folder}.tmp`;
		await c.removeTree(dir, tmp);
		const tmpFh = await c.mkdir(dir, tmp);
		const dirs = new Map<string, Buffer>([["", tmpFh]]);
		for (const d of foldersOf(items)) {
			const parent = dirs.get(d.split("/").slice(0, -1).join("/"))!;
			dirs.set(d, await c.mkdir(parent, d.split("/").at(-1)!));
		}
		for (const it of items) {
			const parts = it.rel.split("/");
			await c.upload(dirs.get(parts.slice(0, -1).join("/"))!, parts.at(-1)!, it.src);
		}
		// A backup started in the same second (by hand, twice) replaces the first.
		await c.removeTree(dir, folder);
		await c.rename(dir, tmp, dir, folder);
		// Old backups: folders by the time in their name, and files from before 0.13.1 by theirs.
		let removed = 0;
		for (const e of await c.readdir(dir)) {
			if (e.name === folder) continue;
			const at = e.attr.type === NF4DIR ? folderTime(e.name) : DUMP_RE.test(e.name) ? dumpTime(e.name) : null;
			if (at !== null && now - at > t.keep_days * 86_400_000) {
				await c.removeTree(dir, e.name);
				if (isBackupFolder(e.name)) removed++;
			}
		}
		return `Saved ${folder} to ${shareLabel(t)}${removed ? `; removed ${removed} older than ${t.keep_days} days` : ""}.`;
	});
}

// ---------------------------------------------------------------------------
// Running a backup
// ---------------------------------------------------------------------------

/**
 * Writes CSV copies of one database into a backup folder: <prefix>general-ledger.csv
 * and every table of each module's schema as <prefix><module>[-<table>].csv
 * (prefix "" for the main books, "<database>-" for another organization's).
 * Read in one consistent snapshot. Returns the files written.
 */
export async function writeCsvCopies(databaseUrl: string, dir: string, prefix: string, modulesDirPath: string): Promise<string[]> {
	const base = path.join(dir, prefix.replace(/-$/, ""));
	const named = (rest: string) => (prefix ? `${base}-${rest}` : path.join(dir, rest));
	const names = new Map<string, string>(); // schema → module id
	for (const m of await scanInstalled(modulesDirPath).catch(() => [])) names.set(`mod_${m.manifest.id.replaceAll("-", "_")}`, m.manifest.id);
	const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000, types: { getTypeParser } as pg.CustomTypesConfig });
	await client.connect();
	const out: string[] = [];
	try {
		await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
		const gl = named("general-ledger.csv");
		const fh = await fsp.open(gl, "w", 0o600);
		try {
			await writeGeneralLedger(client, (chunk) => fh.write(chunk).then(() => undefined));
		} finally {
			await fh.close();
		}
		out.push(gl);
		const tables = (
			await client.query<{ schema: string; table: string }>(
				`SELECT table_schema AS schema, table_name AS table FROM information_schema.tables
				  WHERE table_schema LIKE 'mod\\_%' AND table_type = 'BASE TABLE' ORDER BY 1, 2`,
			)
		).rows;
		const bySchema = new Map<string, string[]>();
		for (const t of tables) bySchema.set(t.schema, [...(bySchema.get(t.schema) ?? []), t.table]);
		const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "x";
		for (const [schema, list] of bySchema) {
			const id = slug(names.get(schema) ?? schema.slice(4));
			for (const table of list) {
				const file = named(`${id}${list.length > 1 ? `-${slug(table)}` : ""}.csv`);
				const q = (x: string) => `"${x.replaceAll('"', '""')}"`;
				// Binary columns (a module's stored files) are noted, not copied: the .dump has them, and a
				// spreadsheet can't use base64. Rows are read in batches through a cursor and written as they
				// come, so a large table neither fills memory nor overruns the longest string V8 can hold.
				const cell = (v: unknown) =>
					v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : Buffer.isBuffer(v) ? `(binary, ${v.length} bytes; in the .dump)` : typeof v === "object" ? JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)) : String(v);
				// int2/4/8, float4/8 and numeric stay as numbers; text gets the spreadsheet-formula guard.
				const numeric = new Set([20, 21, 23, 700, 701, 1700]);
				await client.query(`DECLARE csv_rows NO SCROLL CURSOR FOR SELECT * FROM ${q(schema)}.${q(table)}`);
				const th = await fsp.open(file, "w", 0o600);
				try {
					for (let first = true; ; first = false) {
						const r = await client.query("FETCH 500 FROM csv_rows");
						let text = first ? csvRecord(r.fields.map((f) => f.name)) : "";
						for (const row of r.rows) {
							text += csvRecord(r.fields.map((f) => {
								const v = cell((row as Record<string, unknown>)[f.name]);
								return numeric.has(f.dataTypeID) ? v : csvText(v);
							}));
						}
						if (text) await th.write(text);
						if (r.rows.length < 500) break;
					}
				} finally {
					await th.close();
					await client.query("CLOSE csv_rows");
				}
				out.push(file);
			}
		}
		await client.query("COMMIT");
		return out;
	} catch (err) {
		for (const f of out) await fsp.rm(f, { force: true });
		throw new Error(`CSV copies: ${(err as Error).message}`, { cause: err });
	} finally {
		await client.end().catch(() => {});
	}
}

function run(cmd: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
		let err = "";
		p.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
		p.on("error", reject);
		p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (${code}): ${err.trim().split("\n").slice(-2).join(" / ")}`))));
	});
}

/** What a settings backup holds. Secrets set in modules' settings are in it, as they are in the dump. */
export interface OrgSettingsFile {
	ledger_settings: 1;
	made_at: string;
	organization: string;
	/** Each module's saved settings (module id → values). */
	modules: Record<string, Record<string, unknown>>;
	/** The backup schedule and what is kept (destinations and their passwords are not in the file). */
	backup: { schedule: BackupSchedule; include_csv: boolean; share_keep_days: number; google_keep_count?: number };
}

async function orgSettings(db: pg.Client, config: BackupConfig, at: number): Promise<OrgSettingsFile> {
	const mods = await db.query<{ module_id: string; values: Record<string, unknown> }>(`SELECT module_id, "values" FROM module_settings ORDER BY module_id`).catch(() => ({ rows: [] }));
	const org = await db.query<{ name: string }>(`SELECT name FROM organizations WHERE id = 1`).catch(() => ({ rows: [] as { name: string }[] }));
	return {
		ledger_settings: 1,
		made_at: new Date(at).toISOString(),
		organization: org.rows[0]?.name ?? "",
		modules: Object.fromEntries(mods.rows.map((r) => [r.module_id, r.values])),
		backup: { schedule: config.schedule, include_csv: config.include_csv, share_keep_days: config.share.keep_days },
	};
}

export interface BackupOptions {
	/** The organization's backup directory (orgBackupDir): settings, status, working files. */
	dir: string;
	/** The organization's database. */
	databaseUrl: string;
	/** The organization's settings (default: config.json in dir). */
	config?: BackupConfig;
	/** The organization's name, for the settings file. */
	orgName?: string;
	trigger: "manual" | "scheduled";
	now?: () => number;
	/** Installed modules, to name their CSV copies (default: /var/lib/ledger/modules). */
	modulesDir?: string;
	/** The organization's files directory (CSV_DIR, or .orgs/<database> in it), where modules keep their files (ctx.storage). */
	csvDir?: string;
	/** Writes a database's CSV copies (tests make it fail). */
	csvCopies?: typeof writeCsvCopies;
	/** Writes a database's dump (tests replace pg_dump). */
	dump?: (file: string, databaseUrl: string) => Promise<void>;
}

export interface BackupOutcome {
	ran: boolean;
	ok: boolean;
	status: BackupStatus;
}

const LOCK_KEY = 0x1ed6e7; // pg_try_advisory_lock key: one backup at a time

/**
 * Dumps one organization's database and sends it to each of that
 * organization's enabled destinations. Never
 * throws for a failed backup: the outcome is in the status file, and ok is
 * true when at least one destination got the dump.
 */
export async function runBackup(o: BackupOptions): Promise<BackupOutcome> {
	const now = o.now ?? Date.now;
	const config = o.config ?? (await readConfig(o.dir));
	const prev = await readBackupStatus(o.dir);
	let slot: number | null = null;
	if (o.trigger === "scheduled") {
		slot = dueSlot(config.schedule, now(), prev.last_scheduled_for);
		if (slot === null) return { ran: false, ok: true, status: prev };
	}

	const client = new pg.Client({ connectionString: o.databaseUrl, connectionTimeoutMillis: 10_000 });
	await client.connect();
	try {
		const locked = (await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK_KEY])).rows[0]!.ok;
		if (!locked) throw new ConflictError("a backup is already running");

		const name = backupFolderName(now(), config.schedule.timezone);
		const status: BackupStatus = {
			...prev,
			state: "running",
			trigger: o.trigger,
			started_at: new Date(now()).toISOString(),
			finished_at: null,
			message: "Backing up…",
			file: name,
			size_bytes: null,
			results: [],
			last_scheduled_for: slot !== null ? new Date(slot).toISOString() : prev.last_scheduled_for,
		};
		await writeStatus(o.dir, status);

		const targets = config.share.enabled ? (["share"] as const) : [];
		const workDir = path.join(o.dir, "tmp");
		const localDir = path.join(workDir, name);
		try {
			if (targets.length === 0) throw new Error(BACKUPS_OFF);
			await fsp.mkdir(localDir, { recursive: true, mode: 0o700 });
			// This organization's database only: every organization backs up by its own settings.
			const dumps = [{ file: path.join(localDir, "ledger.dump"), prefix: "", url: o.databaseUrl }];
			status.size_bytes = 0;
			const csvs: string[] = [];
			const csvProblems: string[] = [];
			for (const d of dumps) {
				await (o.dump ?? ((f, url) => run("pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", `--file=${f}`, url])))(d.file, d.url);
				if (!o.dump) await run("pg_restore", ["--list", d.file]); // the archive must be readable
				status.size_bytes += (await fsp.stat(d.file)).size;
				if (config.include_csv) {
					// The CSV copies are a convenience; the dump is the backup, so it goes out even if they fail.
					try {
						csvs.push(...(await (o.csvCopies ?? writeCsvCopies)(d.url, localDir, d.prefix, o.modulesDir ?? modulesDir())));
					} catch (e) {
						csvProblems.push((e as Error).message);
						log.error("backup CSV copies failed", { file: path.basename(d.file), err: (e as Error).message });
					}
				}
			}
			// What goes in the folder: the dumps and CSVs made here, and the files modules keep
			// (from the organization's files directory, as files/<module>/…).
			const items: BackupItem[] = (await listTree(localDir)).map((f) => ({ src: f.full, rel: f.rel }));
			const csvDir = o.csvDir ?? (process.env.CSV_DIR || "/app/csv_data");
			const stored: BackupItem[] = [];
			for (const f of await listTree(path.join(csvDir, ".modules"))) stored.push({ src: f.full, rel: `files/${f.rel}` });
			items.push(...stored);
			// The organization's settings, as a separate rolling backup beside the books'.
			const settingsName = name.replace(/^ledger-/, "settings-");
			const settingsDir = path.join(workDir, settingsName);
			await fsp.mkdir(settingsDir, { recursive: true, mode: 0o700 });
			await fsp.writeFile(path.join(settingsDir, SETTINGS_FILE), JSON.stringify({ ...(await orgSettings(client, config, now())), ...(o.orgName !== undefined ? { organization: o.orgName } : {}) }, null, 2) + "\n", { mode: 0o600 });
			const settingsItems: BackupItem[] = [{ src: path.join(settingsDir, SETTINGS_FILE), rel: SETTINGS_FILE }];
			for (const t of targets) {
				try {
					const messages = [await copyOut(name, items, config.share, now())];
					await copyOut(settingsName, settingsItems, config.share, now());
					messages.push(`Settings saved beside it as ${settingsName}.`);
					const parts = ["the database dump"];
					if (csvs.length) parts.push(`${csvs.length} CSV ${csvs.length === 1 ? "copy" : "copies"} (general ledger${csvs.length > dumps.length ? " and modules" : ""})`);
					if (stored.length) parts.push(`${stored.length} file${stored.length === 1 ? "" : "s"} kept by modules`);
					if (parts.length > 1) messages.push(`It holds ${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}.`);
					status.results.push({ target: t, ok: true, message: messages.join(" ") });
					status.last_ok[t] = new Date(now()).toISOString();
				} catch (e) {
					status.results.push({ target: t, ok: false, message: (e as Error).message });
				}
			}
			const okCount = status.results.filter((r) => r.ok).length;
			status.state = okCount === targets.length ? "ok" : okCount > 0 ? "warning" : "error";
			const label = (_t: string) => (config.share.folder ? "the backup folder" : "the NFS export");
			status.message =
				status.state === "ok"
					? `Backed up to ${status.results.map((r) => label(r.target)).join(" and ")}.`
					: status.results
							.filter((r) => !r.ok)
							.map((r) => `${label(r.target)}: ${r.message}`)
							.join(" ");
			if (csvProblems.length > 0) {
				// The dump went out; say the CSV copies didn't, and why.
				if (status.state === "ok") status.state = "warning";
				status.message += ` The CSV copies couldn't be made: ${csvProblems.join(" ")}`;
			}
		} catch (e) {
			status.state = "error";
			status.message = (e as Error).message;
		} finally {
			await fsp.rm(localDir, { recursive: true, force: true });
			await fsp.rm(path.join(workDir, name.replace(/^ledger-/, "settings-")), { recursive: true, force: true });
		}
		status.finished_at = new Date(now()).toISOString();
		await writeStatus(o.dir, status);
		log[status.state === "ok" ? "info" : "error"]("backup", { state: status.state, message: status.message, size_bytes: status.size_bytes });

		// Tell the dashboard about problems; a success clears the old warning.
		try {
			if (status.state === "ok") await closeLedgerNotice(client, "backup");
			else if (status.message === BACKUPS_OFF) await noticeBackupsOff(client);
			else {
				await postLedgerNotice(client, {
					key: "backup",
					title: status.state === "warning" ? "Backup partly failed" : "Backup failed",
					body: status.message,
					level: status.state === "warning" ? "warning" : "danger",
					link: "/settings/backups",
				});
			}
		} catch (e) {
			log.warn("could not post the backup result to the dashboard", { err: (e as Error).message });
		}
		return { ran: true, ok: status.state !== "error", status };
	} finally {
		await client.end().catch(() => undefined);
	}
}

/** What every place says while no NFS export is set. */
export const BACKUPS_OFF = "Backups are off until a backup folder on the NAS is passed in from the Proxmox host (sh pve-template.sh backup <ctid> <folder>), or an NFS export is set under Settings → Backups.";

/**
 * Tells an organization's dashboard that its backups are off, unless it
 * already says so: an open notice is left alone, and one an admin closed stays
 * closed for a week.
 */
export async function noticeBackupsOff(db: pg.Client): Promise<void> {
	const r = await db
		.query<{ open: boolean; recent: boolean; body: string; title: string }>(
			`SELECT closed_at IS NULL AS open, closed_at > now() - interval '7 days' AS recent, body, title
			   FROM dashboard_items WHERE source = 'ledger' AND kind = 'notification' AND key = 'backup'`,
		)
		.catch(() => ({ rows: [] as { open: boolean; recent: boolean; body: string; title: string }[] }));
	const row = r.rows[0];
	if (row && row.title === "Backups are off" && row.body === BACKUPS_OFF && (row.open || row.recent)) return;
	await postLedgerNotice(db, { key: "backup", title: "Backups are off", body: BACKUPS_OFF, level: "warning", link: "/settings/backups" });
}

/** How many local copies are kept per organization. */
const LOCAL_KEEP = 2;

/**
 * With no NFS export, `ledger backup run` (and so the updater, before it
 * installs a release, and a restore, before it replaces the books) keeps a
 * copy of the database on the server instead: <dir>/local/<folder name>.dump,
 * the newest two. A way back from a bad update, not a backup: it is on the
 * same disk as the books.
 */
export async function localCopy(dir: string, databaseUrl: string, now = Date.now(), tz = "UTC", dump?: (file: string, databaseUrl: string) => Promise<void>): Promise<string> {
	const local = path.join(dir, "local");
	await fsp.mkdir(local, { recursive: true, mode: 0o700 });
	const name = `${backupFolderName(now, tz)}.dump`;
	const tmp = path.join(local, `.${name}.tmp`);
	try {
		await (dump ?? ((f, url) => run("pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", `--file=${f}`, url])))(tmp, databaseUrl);
		if (!dump) await run("pg_restore", ["--list", tmp]);
		await fsp.rename(tmp, path.join(local, name));
	} catch (e) {
		await fsp.rm(tmp, { force: true });
		throw e;
	}
	const old = (await fsp.readdir(local))
		.filter((n) => n.endsWith(".dump") && folderTime(n.slice(0, -5)) !== null)
		.sort((a, b) => folderTime(b.slice(0, -5))! - folderTime(a.slice(0, -5))!)
		.slice(LOCAL_KEEP);
	for (const n of old) await fsp.rm(path.join(local, n), { force: true });
	return path.join(local, name);
}

/** Schedule info for the settings page. */
export function nextBackupTime(c: BackupConfig, now = Date.now()): string | null {
	const t = nextScheduledTime(c.schedule, now);
	return t === null ? null : new Date(t).toISOString();
}

// ---------------------------------------------------------------------------
// `ledger backup run`
// ---------------------------------------------------------------------------

export const BACKUP_USAGE = `usage:
  ledger backup run            back up every organization now, to the backup folder the Proxmox host passes
                               in (/backup), or else to the NFS export its admins set in the app
                               (one with neither gets a local copy on the server instead)
  ledger backup run --if-due   only the organizations whose schedule says so (ledger-backup.timer)`;

export async function runBackupCommand(args: string[]): Promise<void> {
	const ifDue = args.length === 2 && args[1] === "--if-due";
	if (args[0] !== "run" || (args.length !== 1 && !ifDue)) throw new Error(BACKUP_USAGE);
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl) throw new Error("DATABASE_URL is not set (run as ledger-backup.service, which loads /etc/ledger/ledger.env)");
	const base = backupStateDir();
	if (!(await backupsInstalled(base))) throw new Error(`${base} does not exist; run deploy/install.sh from a current release`);
	const csvDir = process.env.CSV_DIR || "/app/csv_data";
	// The main books, then every other organization, each by its own settings.
	const orgs: { name: string; db: string }[] = [{ name: "Main books", db: "" }];
	const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
	await client.connect();
	try {
		const r = await client.query<{ name: string; db_name: string }>(`SELECT name, db_name FROM organizations WHERE id <> 1 AND status = 'ready' ORDER BY id`).catch(() => ({ rows: [] }));
		for (const o of r.rows) if (/^[a-z_][a-z0-9_]{0,62}$/.test(o.db_name)) orgs.push({ name: o.name, db: o.db_name });
		const main = await client.query<{ name: string }>(`SELECT name FROM organizations WHERE id = 1`).catch(() => ({ rows: [] }));
		if (main.rows[0]) orgs[0]!.name = main.rows[0].name;
	} finally {
		await client.end().catch(() => undefined);
	}
	for (const org of orgs) {
		try {
			const config = await readOrgConfig(base, org.db);
			const url = org.db ? withDatabase(databaseUrl, org.db) : databaseUrl;
			if (!config.share.enabled) {
				// No NFS export: say so on the dashboard; asked by hand (or by the updater), keep a local copy.
				const db = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
				await db.connect();
				try {
					await noticeBackupsOff(db);
				} finally {
					await db.end().catch(() => undefined);
				}
				if (ifDue) continue;
				const file = await localCopy(orgBackupDir(base, org.db), url, Date.now(), config.schedule.timezone);
				process.stdout.write(`${org.name}: ${BACKUPS_OFF} Kept a local copy instead: ${file}\n`);
				continue;
			}
			const out = await runBackup({
				dir: orgBackupDir(base, org.db),
				databaseUrl: url,
				config,
				csvDir: org.db ? path.join(csvDir, ".orgs", org.db) : csvDir,
				orgName: org.name,
				trigger: ifDue ? "scheduled" : "manual",
			});
			if (!out.ran) continue;
			process.stdout.write(`${org.name}: ${out.status.state}: ${out.status.message}\n`);
			for (const r of out.status.results) process.stdout.write(`  ${r.target}: ${r.ok ? "ok" : "FAILED"}: ${r.message}\n`);
			if (!out.ok) process.exitCode = 1;
		} catch (e) {
			process.stdout.write(`${org.name}: FAILED: ${(e as Error).message}\n`);
			process.exitCode = 1;
		}
	}
}
