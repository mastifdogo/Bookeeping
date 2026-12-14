// A small NFSv4.2 client (RFC 8881 and 7862, over TCP) for backups to an NFS
// export.
//
// Ledger runs in an unprivileged container, where NFS can't be mounted, so it
// talks the protocol itself, the way smbclient does for SMB: one TCP
// connection to port 2049, a session (EXCHANGE_ID, CREATE_SESSION), then
// COMPOUND calls that each start with SEQUENCE. Credentials are AUTH_SYS (a
// uid and gid, no password), usually with a Mapall user on the NAS so the
// files belong to one NAS user whatever uid is sent.
//
// NFS servers only accept connections from a reserved port (below 1024) unless
// told otherwise ("Allow non-root mount" / insecure, which then applies to
// every export). So Ledger connects from one, as the kernel's own client does:
// its services are given CAP_NET_BIND_SERVICE (and no other capability) for
// that. Where it lacks it (a development machine), it falls back to an
// ordinary port, and the NAS must allow non-root mounts.

import net from "node:net";
import os from "node:os";
import { createReadStream, createWriteStream } from "node:fs";

const NFS = 100003;

/** The server's NFS port: 2049 (LEDGER_NFS_PORT only for tests). */
const nfsPort = () => Number(process.env.LEDGER_NFS_PORT) || 2049;

/** Reserved ports to connect from, as Linux's NFS client uses: 665 to 1023. */
const RESV_MIN = 665;
const RESV_MAX = 1023;

/**
 * Whether this process may connect from a reserved port: null until tried.
 * LEDGER_NFS_RESERVED_PORT=0 turns it off (tests).
 */
let reservedPorts: boolean | null = null;

/** Whether the last connection came from a reserved port (null before any). */
export function usedReservedPort(): boolean | null {
	return process.env.LEDGER_NFS_RESERVED_PORT === "0" ? false : reservedPorts;
}

// ---------------------------------------------------------------------------
// XDR
// ---------------------------------------------------------------------------

export class XdrWriter {
	private parts: Buffer[] = [];
	u32(v: number): this {
		const b = Buffer.alloc(4);
		b.writeUInt32BE(v >>> 0);
		this.parts.push(b);
		return this;
	}
	u64(v: number | bigint): this {
		const b = Buffer.alloc(8);
		b.writeBigUInt64BE(BigInt(v));
		this.parts.push(b);
		return this;
	}
	bool(v: boolean): this {
		return this.u32(v ? 1 : 0);
	}
	i64(v: number): this {
		const b = Buffer.alloc(8);
		b.writeBigInt64BE(BigInt(Math.trunc(v)));
		this.parts.push(b);
		return this;
	}
	/** Fixed-length opaque (no length word). */
	fixed(b: Buffer): this {
		this.parts.push(b);
		const pad = (4 - (b.length % 4)) % 4;
		if (pad) this.parts.push(Buffer.alloc(pad));
		return this;
	}
	opaque(b: Buffer): this {
		return this.u32(b.length).fixed(b);
	}
	string(s: string): this {
		return this.opaque(Buffer.from(s, "utf8"));
	}
	buffer(): Buffer {
		return Buffer.concat(this.parts);
	}
}

export class XdrReader {
	private off = 0;
	private b: Buffer;
	constructor(b: Buffer) {
		this.b = b;
	}
	private need(n: number) {
		if (this.off + n > this.b.length) throw new Error("NFS: a reply from the server was cut short");
	}
	u32(): number {
		this.need(4);
		const v = this.b.readUInt32BE(this.off);
		this.off += 4;
		return v;
	}
	u64(): number {
		this.need(8);
		const v = this.b.readBigUInt64BE(this.off);
		this.off += 8;
		return Number(v);
	}
	/** A 64-bit value kept whole (cookies, ids). */
	u64n(): bigint {
		this.need(8);
		const v = this.b.readBigUInt64BE(this.off);
		this.off += 8;
		return v;
	}
	i64(): number {
		this.need(8);
		const v = this.b.readBigInt64BE(this.off);
		this.off += 8;
		return Number(v);
	}
	bool(): boolean {
		return this.u32() !== 0;
	}
	fixed(n: number): Buffer {
		const pad = (4 - (n % 4)) % 4;
		this.need(n + pad);
		const v = this.b.subarray(this.off, this.off + n);
		this.off += n + pad;
		return v;
	}
	opaque(): Buffer {
		return this.fixed(this.u32());
	}
	string(): string {
		return this.opaque().toString("utf8");
	}
	get rest(): number {
		return this.b.length - this.off;
	}
}

// ---------------------------------------------------------------------------
// ONC RPC over TCP (RFC 5531), calls matched to replies by xid
// ---------------------------------------------------------------------------

export interface AuthSys {
	uid: number;
	gid: number;
}

class RpcConnection {
	private sock: net.Socket;
	private buf: Buffer = Buffer.alloc(0);
	private frags: Buffer[] = [];
	private pending = new Map<number, { resolve: (r: XdrReader) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
	private xid = (Math.random() * 0x7fffffff) | 0;
	private closed: Error | null = null;

	private host: string;

	private constructor(sock: net.Socket, host: string, port: number) {
		this.sock = sock;
		this.host = host;
		sock.on("data", (d) => this.onData(d));
		sock.on("error", (e) => this.fail(netError(e, host, port)));
		sock.on("close", () => this.fail(new Error(`NFS: the server at ${host}:${port} closed the connection`)));
	}

	/**
	 * Connects from a reserved port where this process may (trying others
	 * while one is taken), otherwise from an ordinary one.
	 */
	static async open(host: string, port: number, timeoutMs = 15_000): Promise<RpcConnection> {
		if (process.env.LEDGER_NFS_RESERVED_PORT !== "0" && reservedPorts !== false) {
			const start = RESV_MIN + Math.floor(Math.random() * (RESV_MAX - RESV_MIN + 1));
			for (let k = 0; k < 40; k++) {
				const localPort = RESV_MIN + ((start - RESV_MIN + k * 37) % (RESV_MAX - RESV_MIN + 1));
				try {
					const c = await RpcConnection.openFrom(host, port, timeoutMs, localPort);
					reservedPorts = true;
					return c;
				} catch (e) {
					const code = (e as { code?: string }).code;
					if (code === "EADDRINUSE" || code === "EADDRNOTAVAIL") continue;
					if (code === "EACCES" || code === "EPERM") {
						reservedPorts = false;
						break;
					}
					throw e;
				}
			}
		}
		return RpcConnection.openFrom(host, port, timeoutMs);
	}

	private static openFrom(host: string, port: number, timeoutMs: number, localPort?: number): Promise<RpcConnection> {
		return new Promise((resolve, reject) => {
			const sock = net.connect({ host: host.replace(/^\[|\]$/g, ""), port, ...(localPort ? { localPort } : {}) });
			const timer = setTimeout(() => {
				sock.destroy();
				reject(new Error(`NFS: ${host} didn't answer on port ${port}`));
			}, timeoutMs);
			sock.once("connect", () => {
				clearTimeout(timer);
				sock.setNoDelay(true);
				sock.removeAllListeners("error");
				resolve(new RpcConnection(sock, host, port));
			});
			sock.once("error", (e) => {
				clearTimeout(timer);
				sock.destroy();
				const code = (e as NodeJS.ErrnoException).code;
				// Binding the local port: the caller tries another, or an ordinary one.
				if (localPort && (code === "EADDRINUSE" || code === "EADDRNOTAVAIL" || code === "EACCES" || code === "EPERM")) reject(e);
				else reject(netError(e, host, port));
			});
		});
	}

	private fail(e: Error) {
		if (this.closed) return;
		this.closed = e;
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(e);
		}
		this.pending.clear();
	}

	private onData(d: Buffer) {
		this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
		while (this.buf.length >= 4) {
			const head = this.buf.readUInt32BE(0);
			const len = head & 0x7fffffff;
			if (this.buf.length < 4 + len) return;
			this.frags.push(this.buf.subarray(4, 4 + len));
			this.buf = this.buf.subarray(4 + len);
			if (head & 0x80000000) {
				const rec = Buffer.concat(this.frags);
				this.frags = [];
				this.onRecord(rec);
			}
		}
	}

	private onRecord(rec: Buffer) {
		const r = new XdrReader(rec);
		const xid = r.u32();
		const p = this.pending.get(xid);
		if (!p) return;
		this.pending.delete(xid);
		clearTimeout(p.timer);
		try {
			if (r.u32() !== 1) throw new Error("NFS: the server sent something other than a reply");
			if (r.u32() !== 0) {
				// MSG_DENIED
				const why = r.u32();
				if (why === 1) {
					const stat = r.u32();
					throw new Error(`NFS: the server refused Ledger's credentials (${AUTH_STAT[stat] ?? `auth error ${stat}`})`);
				}
				throw new Error("NFS: the server doesn't speak this RPC version");
			}
			r.u32(); // verifier flavor
			r.opaque();
			const accept = r.u32();
			if (accept !== 0) throw new Error(`NFS: ${ACCEPT_STAT[accept] ?? `the call failed (${accept})`}`);
			p.resolve(r);
		} catch (e) {
			p.reject(e as Error);
		}
	}

	call(prog: number, vers: number, proc: number, args: Buffer, auth: AuthSys | null, timeoutMs = 60_000): Promise<XdrReader> {
		if (this.closed) return Promise.reject(this.closed);
		const xid = (this.xid = (this.xid + 1) >>> 0);
		const w = new XdrWriter().u32(xid).u32(0).u32(2).u32(prog).u32(vers).u32(proc);
		if (auth) {
			const body = new XdrWriter()
				.u32(Math.floor(Date.now() / 1000))
				.string(os.hostname().slice(0, 255))
				.u32(auth.uid)
				.u32(auth.gid)
				.u32(1)
				.u32(auth.gid)
				.buffer();
			w.u32(1).opaque(body);
		} else w.u32(0).u32(0);
		w.u32(0).u32(0); // verifier: AUTH_NONE
		const msg = Buffer.concat([w.buffer(), args]);
		const head = Buffer.alloc(4);
		head.writeUInt32BE((0x80000000 | msg.length) >>> 0);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(xid);
				reject(new Error(`NFS: ${this.host} stopped answering`));
			}, timeoutMs);
			this.pending.set(xid, { resolve, reject, timer });
			this.sock.write(Buffer.concat([head, msg]));
		});
	}

	close() {
		this.fail(new Error("NFS: connection closed"));
		this.sock.destroy();
	}
}

const AUTH_STAT: Record<number, string> = {
	1: "bad credentials",
	2: "credentials rejected; the export may only allow connections from a reserved port: allow non-root mounts (insecure) on the NAS, or give Ledger's services CAP_NET_BIND_SERVICE",
	3: "bad verifier",
	4: "verifier rejected",
	5: "credentials too weak; the export may need AUTH_SYS (sys) security",
};
const ACCEPT_STAT: Record<number, string> = {
	1: "the server doesn't offer this program (is NFS turned on?)",
	2: "the server doesn't offer NFS version 4 (turn on NFSv4 on the NAS)",
	3: "the server doesn't support this call",
	4: "the server couldn't read a call",
	5: "the server had an error",
};

function netError(e: Error, host: string, port: number): Error {
	const code = (e as NodeJS.ErrnoException).code;
	if (code === "ECONNREFUSED") return new Error(`NFS: ${host} refused the connection on port ${port} (is NFS turned on?)`);
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new Error(`NFS: the server's name ${host} couldn't be found; use its IP address or full name`);
	if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return new Error(`NFS: ${host} can't be reached`);
	if (code === "ETIMEDOUT") return new Error(`NFS: ${host} didn't answer`);
	return new Error(`NFS: ${e.message}`);
}


// ---------------------------------------------------------------------------
// NFSv4.2
// ---------------------------------------------------------------------------

const MINOR = 2;

// Operations.
const OP = {
	CLOSE: 4,
	COMMIT: 5,
	CREATE: 6,
	GETATTR: 9,
	GETFH: 10,
	LOOKUP: 15,
	OPEN: 18,
	PUTFH: 22,
	PUTROOTFH: 24,
	READ: 25,
	READDIR: 26,
	REMOVE: 28,
	RENAME: 29,
	SAVEFH: 32,
	WRITE: 38,
	EXCHANGE_ID: 42,
	CREATE_SESSION: 43,
	DESTROY_SESSION: 44,
	SEQUENCE: 53,
	DESTROY_CLIENTID: 57,
	RECLAIM_COMPLETE: 58,
} as const;

// Attributes (by number) and their bitmap words.
const A_TYPE = 1;
const A_SIZE = 4;
const A_FILEHANDLE = 19;
const A_MODE = 33;
const A_OWNER = 36;
const A_OWNER_GROUP = 37;
const A_SPACE_AVAIL = 42;
const A_TIME_MODIFY = 53;

const NF4REG = 1;
const NF4DIR = 2;

const NFS4ERR: Record<number, string> = {
	1: "not permitted (check the export's owner or Mapall user)",
	2: "not found",
	5: "I/O error on the server",
	13: "permission denied (check the export's owner or Mapall user)",
	17: "already exists",
	20: "not a folder",
	21: "is a folder",
	22: "invalid argument",
	27: "file too large",
	28: "the export is full",
	30: "the export is read-only",
	63: "name too long",
	66: "folder not empty",
	69: "over quota",
	70: "stale file handle",
	10001: "bad file handle",
	10004: "not supported",
	10006: "server fault",
	10008: "the server is busy; try again",
	10013: "the server has just restarted; try again in a minute",
	10016: "the export doesn't allow AUTH_SYS (sys) security",
	10021: "the server doesn't offer NFS 4.2 (turn on NFSv4 on the NAS)",
	10052: "the server forgot the session",
};

export class NfsError extends Error {
	status: number;
	constructor(status: number, what: string) {
		super(`NFS: ${what}: ${NFS4ERR[status] ?? `error ${status}`}`);
		this.status = status;
	}
}

export interface NfsAttr {
	type: number; // 1 file, 2 directory
	size: number;
	mtime: number; // ms
}

export interface NfsEntry {
	name: string;
	fh: Buffer;
	attr: NfsAttr;
}

/** A bitmap4 of attribute numbers. */
function bitmap(w: XdrWriter, attrs: number[]): XdrWriter {
	const words: number[] = [];
	for (const a of attrs) {
		const i = a >> 5;
		while (words.length <= i) words.push(0);
		words[i] = (words[i]! | (1 << (a & 31))) >>> 0;
	}
	w.u32(words.length);
	for (const x of words) w.u32(x);
	return w;
}

function readBitmap(r: XdrReader): Set<number> {
	const n = r.u32();
	const set = new Set<number>();
	for (let i = 0; i < n; i++) {
		const x = r.u32();
		for (let b = 0; b < 32; b++) if (x & (1 << b)) set.add(i * 32 + b);
	}
	return set;
}

/** A fattr4, of the attributes this client asks for (the server sends them in attribute order). */
type Fattr = NfsAttr & { fh?: Buffer; avail?: number; mode?: number; owner?: string; group?: string };

function readFattr(r: XdrReader): Fattr {
	const set = readBitmap(r);
	const v = new XdrReader(r.opaque());
	const out: Fattr = { type: 0, size: 0, mtime: 0 };
	for (const a of [...set].sort((x, y) => x - y)) {
		if (a === A_TYPE) out.type = v.u32();
		else if (a === A_SIZE) out.size = v.u64();
		else if (a === A_FILEHANDLE) out.fh = Buffer.from(v.opaque());
		else if (a === A_MODE) out.mode = v.u32() & 0o7777;
		else if (a === A_OWNER) out.owner = v.string();
		else if (a === A_OWNER_GROUP) out.group = v.string();
		else if (a === A_SPACE_AVAIL) out.avail = v.u64();
		else if (a === A_TIME_MODIFY) out.mtime = v.i64() * 1000 + Math.floor(v.u32() / 1e6);
		else break; // not asked for: nothing after it can be read
	}
	return out;
}

/** fattr4 setting the mode (and the size, for a file emptied as it's opened). */
function setAttrs(w: XdrWriter, mode: number, size?: number): XdrWriter {
	bitmap(w, size === undefined ? [A_MODE] : [A_SIZE, A_MODE]);
	const v = new XdrWriter();
	if (size !== undefined) v.u64(size);
	v.u32(mode);
	return w.opaque(v.buffer());
}

const skipChangeInfo = (r: XdrReader) => (r.bool(), r.u64(), r.u64());

/** One operation of a COMPOUND: its number and arguments. */
interface Op {
	op: number;
	args?: (w: XdrWriter) => void;
}
const putfh = (fh: Buffer): Op => ({ op: OP.PUTFH, args: (w) => w.opaque(fh) });
const lookup = (name: string): Op => ({ op: OP.LOOKUP, args: (w) => w.string(name) });
const getattr = (attrs: number[]): Op => ({ op: OP.GETATTR, args: (w) => bitmap(w, attrs) });
const GETFH: Op = { op: OP.GETFH };
const ENTRY_ATTRS = [A_TYPE, A_SIZE, A_TIME_MODIFY];

/** The results of a COMPOUND, read one operation at a time. */
class Results {
	private r: XdrReader;
	private what: string;
	constructor(r: XdrReader, what: string) {
		this.r = r;
		this.what = what;
	}
	/** Reads the next result's operation and status: throws NfsError unless it succeeded. */
	next(op: number): XdrReader {
		const got = this.r.u32();
		const st = this.r.u32();
		if (st !== 0) throw new NfsError(st, this.what);
		if (got !== op) throw new Error(`NFS: ${this.what}: the server answered operation ${got} for ${op}`);
		return this.r;
	}
}

export interface NfsTarget {
	server: string;
	/** The export's path on the server, e.g. /mnt/tank/backups. */
	export: string;
	uid: number;
	gid: number;
}

interface Stateid {
	raw: Buffer; // 16 bytes: seqid and other
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class NfsClient {
	private rpc: RpcConnection;
	private auth: AuthSys;
	private clientid = 0n;
	private session = Buffer.alloc(16);
	/** The next sequence id of each slot; a slot is in use while it's in busy. */
	private slots: number[] = [];
	private busy = new Set<number>();
	private waiting: (() => void)[] = [];
	private owner = Buffer.from(`ledger-${os.hostname()}-${process.pid}-${Math.random().toString(36).slice(2)}`);
	root: Buffer = Buffer.alloc(0);
	readMax = 262144;
	writeMax = 262144;

	private constructor(rpc: RpcConnection, auth: AuthSys) {
		this.rpc = rpc;
		this.auth = auth;
	}

	/** Connects, starts a session and finds the export. */
	static async connect(t: NfsTarget): Promise<NfsClient> {
		const rpc = await RpcConnection.open(t.server, nfsPort());
		const c = new NfsClient(rpc, { uid: t.uid, gid: t.gid });
		try {
			await c.startSession();
			c.root = await c.exportHandle(t.export);
		} catch (e) {
			await c.close();
			throw e;
		}
		return c;
	}

	/** A COMPOUND without SEQUENCE (session set-up and tear-down). */
	private async bare(ops: Op[], what: string, timeoutMs = 30_000): Promise<Results> {
		const w = new XdrWriter().string("").u32(MINOR).u32(ops.length);
		for (const o of ops) {
			w.u32(o.op);
			o.args?.(w);
		}
		const r = await this.rpc.call(NFS, 4, 1, w.buffer(), this.auth, timeoutMs);
		const st = r.u32();
		r.string(); // tag
		const count = r.u32();
		// A failed COMPOUND still carries the results up to the failing operation: Results.next reports it.
		// With none (e.g. refused outright, as from a port the server doesn't accept), the status says why.
		if (st === 10021 || (st !== 0 && count === 0)) throw new NfsError(st, what);
		return new Results(r, what);
	}

	private async startSession(): Promise<void> {
		const verifier = Buffer.alloc(8);
		verifier.writeDoubleBE(Date.now());
		let res = await this.bare(
			[
				{
					op: OP.EXCHANGE_ID,
					args: (w) =>
						w
							.fixed(verifier)
							.opaque(this.owner)
							.u32(0x00010000) // EXCHGID4_FLAG_USE_NON_PNFS
							.u32(0) // SP4_NONE
							.u32(0), // no implementation id
				},
			],
			"connecting",
		);
		let r = res.next(OP.EXCHANGE_ID);
		this.clientid = r.u64n();
		const seq = r.u32();
		const channel = (w: XdrWriter, size: number, ops: number, reqs: number) => w.u32(0).u32(size).u32(size).u32(0).u32(ops).u32(reqs).u32(0);
		res = await this.bare(
			[
				{
					op: OP.CREATE_SESSION,
					args: (w) => {
						w.u64(this.clientid).u32(seq).u32(0);
						channel(w, 1_049_600, 16, 8); // fore channel
						channel(w, 8192, 2, 1); // back channel (unused: no callbacks asked for)
						w.u32(0x40000000).u32(1).u32(0); // callback program; AUTH_NONE
					},
				},
			],
			"starting a session",
		);
		r = res.next(OP.CREATE_SESSION);
		this.session = Buffer.from(r.fixed(16));
		r.u32(); // sequence
		r.u32(); // flags
		r.u32(); // header padding
		const maxReq = r.u32();
		const maxResp = r.u32();
		r.u32(); // cached
		r.u32(); // max operations
		const slots = Math.max(1, Math.min(8, r.u32()));
		this.slots = Array.from({ length: slots }, () => 1);
		// Room for the COMPOUND around the data.
		this.writeMax = Math.max(1024, Math.min(this.writeMax, maxReq - 1024));
		this.readMax = Math.max(1024, Math.min(this.readMax, maxResp - 1024));
		try {
			(await this.compound([{ op: OP.RECLAIM_COMPLETE, args: (w) => w.bool(false) }], "starting a session")).next(OP.RECLAIM_COMPLETE);
		} catch (e) {
			// NFS4ERR_COMPLETE_ALREADY
			if (!(e instanceof NfsError && e.status === 10054)) throw e;
		}
	}

	private async takeSlot(): Promise<number> {
		for (;;) {
			const free = this.slots.findIndex((_, i) => !this.busy.has(i));
			if (free >= 0) {
				this.busy.add(free);
				return free;
			}
			await new Promise<void>((res) => this.waiting.push(res));
		}
	}

	private giveSlot(i: number) {
		this.busy.delete(i);
		this.waiting.shift()?.();
	}

	/** A COMPOUND in the session: SEQUENCE, then ops. Retries while the server says it's busy. */
	private async compound(ops: Op[], what: string): Promise<Results> {
		for (let attempt = 0; ; attempt++) {
			const slot = await this.takeSlot();
			let res: Results;
			try {
				const seq: Op = {
					op: OP.SEQUENCE,
					args: (w) =>
						w
							.fixed(this.session)
							.u32(this.slots[slot]!)
							.u32(slot)
							.u32(this.slots.length - 1)
							.bool(false),
				};
				res = await this.bare([seq, ...ops], what, 60_000);
				try {
					const r = res.next(OP.SEQUENCE);
					r.fixed(16); // session
					r.u32(), r.u32(), r.u32(), r.u32(), r.u32(); // sequence, slot, highest and target slots, status flags
				} catch (e) {
					if (e instanceof NfsError && e.status === 10008 && attempt < 30) {
						await sleep(500);
						continue;
					}
					throw e;
				}
				this.slots[slot]! += 1;
			} finally {
				this.giveSlot(slot);
			}
			return res;
		}
	}

	/** Runs ops and reads their results with read; retries while the server says it's busy or restarting. */
	private async run<T>(ops: Op[], what: string, read: (res: Results) => T): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			const res = await this.compound(ops, what);
			try {
				return read(res);
			} catch (e) {
				if (e instanceof NfsError && (e.status === 10008 || e.status === 10013) && attempt < 60) {
					await sleep(1000);
					continue;
				}
				throw e;
			}
		}
	}

	async close(): Promise<void> {
		if (this.slots.length) {
			const quick = async (ops: Op[]) => {
				const w = new XdrWriter().string("").u32(MINOR).u32(ops.length);
				for (const o of ops) (w.u32(o.op), o.args?.(w));
				await this.rpc.call(NFS, 4, 1, w.buffer(), this.auth, 3_000).catch(() => {});
			};
			await quick([{ op: OP.DESTROY_SESSION, args: (w) => w.fixed(this.session) }]);
			await quick([{ op: OP.DESTROY_CLIENTID, args: (w) => w.u64(this.clientid) }]);
			this.slots = [];
		}
		this.rpc.close();
	}

	/** The export's file handle: LOOKUP each part of its path from the server's root. */
	private async exportHandle(exp: string): Promise<Buffer> {
		const parts = exp.split("/").filter(Boolean);
		try {
			return await this.run([{ op: OP.PUTROOTFH }, ...parts.map(lookup), GETFH], "the export", (res) => {
				res.next(OP.PUTROOTFH);
				for (let i = 0; i < parts.length; i++) res.next(OP.LOOKUP);
				return Buffer.from(res.next(OP.GETFH).opaque());
			});
		} catch (e) {
			if (e instanceof NfsError && e.status === 2) throw new Error(`NFS: there is no export ${exp} on the server, or it isn't shared with this computer (check the export's allowed hosts/networks)`);
			throw e;
		}
	}

	async getattr(fh: Buffer): Promise<NfsAttr> {
		return this.run([putfh(fh), getattr(ENTRY_ATTRS)], "reading attributes", (res) => {
			res.next(OP.PUTFH);
			return readFattr(res.next(OP.GETATTR));
		});
	}

	/** Owner, group and mode of a file or folder as the server reports them; null if it won't say. */
	async ownership(fh: Buffer): Promise<{ owner: string; group: string; mode: number } | null> {
		try {
			return await this.run([putfh(fh), getattr([A_MODE, A_OWNER, A_OWNER_GROUP])], "reading the owner", (res) => {
				res.next(OP.PUTFH);
				const a = readFattr(res.next(OP.GETATTR));
				return a.mode === undefined ? null : { owner: a.owner ?? "?", group: a.group ?? "?", mode: a.mode };
			});
		} catch {
			return null;
		}
	}

	/** The file handle and attributes of name in dir, or null if there's none. */
	async lookup(dir: Buffer, name: string): Promise<NfsEntry | null> {
		try {
			return await this.run([putfh(dir), lookup(name), GETFH, getattr(ENTRY_ATTRS)], name, (res) => {
				res.next(OP.PUTFH);
				res.next(OP.LOOKUP);
				const fh = Buffer.from(res.next(OP.GETFH).opaque());
				const a = readFattr(res.next(OP.GETATTR));
				return { name, fh, attr: { type: a.type, size: a.size, mtime: a.mtime } };
			});
		} catch (e) {
			if (e instanceof NfsError && e.status === 2) return null;
			throw e;
		}
	}

	async mkdir(dir: Buffer, name: string): Promise<Buffer> {
		try {
			return await this.run(
				[putfh(dir), { op: OP.CREATE, args: (w) => setAttrs(w.u32(NF4DIR).string(name), 0o755) }, GETFH],
				`creating ${name}`,
				(res) => {
					res.next(OP.PUTFH);
					const r = res.next(OP.CREATE);
					skipChangeInfo(r);
					readBitmap(r);
					return Buffer.from(res.next(OP.GETFH).opaque());
				},
			);
		} catch (e) {
			if (!(e instanceof NfsError && e.status === 17)) throw e;
		}
		const e = await this.lookup(dir, name);
		if (!e) throw new Error(`NFS: ${name} could not be created`);
		if (e.attr.type !== NF4DIR) throw new Error(`NFS: ${name} exists and is not a folder`);
		return e.fh;
	}

	/** Walks (creating as needed) a path of folders from the export. */
	async mkdirp(rel: string): Promise<Buffer> {
		let fh = this.root;
		for (const part of rel.split("/").filter(Boolean)) fh = await this.mkdir(fh, part);
		return fh;
	}

	/** Walks a path of folders from the export without creating any; null when one is missing. */
	async walk(rel: string): Promise<Buffer | null> {
		let fh = this.root;
		for (const part of rel.split("/").filter(Boolean)) {
			const e = await this.lookup(fh, part);
			if (!e || e.attr.type !== NF4DIR) return null;
			fh = e.fh;
		}
		return fh;
	}

	async readdir(dir: Buffer): Promise<NfsEntry[]> {
		const out: NfsEntry[] = [];
		let cookie = 0n;
		let verf = Buffer.alloc(8);
		for (;;) {
			const op: Op = { op: OP.READDIR, args: (w) => bitmap(w.u64(cookie).fixed(verf).u32(16384).u32(65536), [...ENTRY_ATTRS, A_FILEHANDLE]) };
			const eof = await this.run([putfh(dir), op], "listing a folder", (res) => {
				res.next(OP.PUTFH);
				const r = res.next(OP.READDIR);
				verf = Buffer.from(r.fixed(8));
				while (r.bool()) {
					cookie = r.u64n();
					const name = r.string();
					const a = readFattr(r);
					if (a.fh) out.push({ name, fh: a.fh, attr: { type: a.type, size: a.size, mtime: a.mtime } });
				}
				return r.bool();
			});
			if (eof) return out;
		}
	}

	async remove(dir: Buffer, name: string): Promise<void> {
		await this.run([putfh(dir), { op: OP.REMOVE, args: (w) => w.string(name) }], `deleting ${name}`, (res) => {
			res.next(OP.PUTFH);
			res.next(OP.REMOVE);
		});
	}

	/** Deletes a file or a folder and everything in it; nothing if it isn't there. */
	async removeTree(dir: Buffer, name: string, depth = 0): Promise<void> {
		const e = await this.lookup(dir, name);
		if (!e) return;
		if (e.attr.type === NF4DIR && depth < 20) for (const c of await this.readdir(e.fh)) await this.removeTree(e.fh, c.name, depth + 1);
		await this.remove(dir, name);
	}

	async rename(fromDir: Buffer, from: string, toDir: Buffer, to: string): Promise<void> {
		await this.run([putfh(fromDir), { op: OP.SAVEFH }, putfh(toDir), { op: OP.RENAME, args: (w) => w.string(from).string(to) }], `renaming ${from}`, (res) => {
			res.next(OP.PUTFH);
			res.next(OP.SAVEFH);
			res.next(OP.PUTFH);
			res.next(OP.RENAME);
		});
	}

	/** Free bytes for this user (space_avail). */
	async freeBytes(fh: Buffer = this.root): Promise<number | null> {
		return this.run([putfh(fh), getattr([A_SPACE_AVAIL])], "reading free space", (res) => {
			res.next(OP.PUTFH);
			return readFattr(res.next(OP.GETATTR)).avail ?? null;
		});
	}

	/** OPEN args: share access (no delegation wanted), the open owner, then how. */
	private openArgs(w: XdrWriter, access: number): XdrWriter {
		return w
			.u32(0) // seqid (unused in 4.1+)
			.u32(access | 0x0400) // OPEN4_SHARE_ACCESS_WANT_NO_DELEG
			.u32(0) // deny none
			.u64(this.clientid)
			.opaque(this.owner);
	}

	private readOpen(r: XdrReader): Stateid {
		const raw = Buffer.from(r.fixed(16));
		skipChangeInfo(r);
		r.u32(); // rflags
		readBitmap(r); // attrset
		const deleg = r.u32();
		if (deleg === 3) {
			// OPEN_DELEGATE_NONE_EXT: why, and for contention/resource whether it may come later.
			const why = r.u32();
			if (why === 1 || why === 2) r.bool();
		}
		// Read and write delegations aren't asked for (WANT_NO_DELEG), and without a back channel aren't given.
		return { raw };
	}

	private async closeFile(fh: Buffer, sid: Stateid, what: string) {
		await this.run([putfh(fh), { op: OP.CLOSE, args: (w) => w.u32(0).fixed(sid.raw) }], what, (res) => {
			res.next(OP.PUTFH);
			res.next(OP.CLOSE);
		}).catch(() => {});
	}

	/** Copies a local file to name in dir (replacing one that's there). */
	async upload(dir: Buffer, name: string, src: string): Promise<void> {
		const open: Op = {
			op: OP.OPEN,
			args: (w) => {
				this.openArgs(w, 2); // write
				w.u32(1).u32(0); // OPEN4_CREATE, UNCHECKED4
				setAttrs(w, 0o644, 0); // emptied if it's there
				w.u32(0).string(name); // CLAIM_NULL
			},
		};
		const { sid, fh } = await this.run([putfh(dir), open, GETFH], `creating ${name}`, (res) => {
			res.next(OP.PUTFH);
			const sid = this.readOpen(res.next(OP.OPEN));
			return { sid, fh: Buffer.from(res.next(OP.GETFH).opaque()) };
		});
		try {
			let verf: Buffer | null = null;
			let offset = 0;
			const inflight = new Set<Promise<void>>();
			let failed: Error | null = null;
			const stream = createReadStream(src, { highWaterMark: this.writeMax });
			for await (const chunk of stream as AsyncIterable<Buffer>) {
				if (failed) break;
				const at = offset;
				offset += chunk.length;
				const p = this.writeChunk(fh, sid, at, chunk, name)
					.then((v) => {
						if (verf && !verf.equals(v)) failed ??= new Error("NFS: the server restarted during the backup; run it again");
						verf ??= v;
					})
					.catch((e: Error) => {
						failed ??= e;
					})
					.finally(() => inflight.delete(p));
				inflight.add(p);
				if (inflight.size >= this.slots.length) await Promise.race(inflight);
			}
			stream.destroy();
			await Promise.all(inflight);
			if (failed) throw failed;
			const cv = await this.run([putfh(fh), { op: OP.COMMIT, args: (w) => w.u64(0).u32(0) }], `saving ${name}`, (res) => {
				res.next(OP.PUTFH);
				return Buffer.from(res.next(OP.COMMIT).fixed(8));
			});
			if (verf && !(verf as Buffer).equals(cv)) throw new Error("NFS: the server restarted during the backup; run it again");
		} finally {
			await this.closeFile(fh, sid, `closing ${name}`);
		}
	}

	private async writeChunk(fh: Buffer, sid: Stateid, offset: number, data: Buffer, name: string): Promise<Buffer> {
		let done = 0;
		let verf = Buffer.alloc(8);
		while (done < data.length) {
			const part = data.subarray(done);
			const at = offset + done;
			const n = await this.run([putfh(fh), { op: OP.WRITE, args: (w) => w.fixed(sid.raw).u64(at).u32(0).opaque(part) }], `writing ${name}`, (res) => {
				res.next(OP.PUTFH);
				const r = res.next(OP.WRITE);
				const n = r.u32();
				r.u32(); // committed
				verf = Buffer.from(r.fixed(8));
				return n;
			});
			if (n === 0) throw new Error(`NFS: writing ${name}: the server wrote nothing`);
			done += n;
		}
		return verf;
	}

	/** Copies a file on the export to a local file. */
	async download(fh: Buffer, dest: string, name: string): Promise<void> {
		const open: Op = {
			op: OP.OPEN,
			args: (w) => {
				this.openArgs(w, 1); // read
				w.u32(0); // OPEN4_NOCREATE
				w.u32(4); // CLAIM_FH: the current file handle
			},
		};
		const sid = await this.run([putfh(fh), open], `opening ${name}`, (res) => {
			res.next(OP.PUTFH);
			return this.readOpen(res.next(OP.OPEN));
		});
		const out = createWriteStream(dest, { mode: 0o600 });
		const done = new Promise<void>((resolve, reject) => {
			out.on("finish", resolve);
			out.on("error", reject);
		});
		try {
			let offset = 0;
			for (;;) {
				const at = offset;
				const { eof, data } = await this.run([putfh(fh), { op: OP.READ, args: (w) => w.fixed(sid.raw).u64(at).u32(this.readMax) }], `reading ${name}`, (res) => {
					res.next(OP.PUTFH);
					const r = res.next(OP.READ);
					const eof = r.bool();
					return { eof, data: Buffer.from(r.opaque()) };
				});
				if (data.length && !out.write(data)) await new Promise<void>((res) => out.once("drain", () => res()));
				offset += data.length;
				if (eof || data.length === 0) break;
			}
		} finally {
			out.end();
			await this.closeFile(fh, sid, `closing ${name}`);
		}
		await done;
	}
}

export { NF4DIR, NF4REG };

/**
 * After NFS4ERR_ACCESS (status 13): who owns the deepest folder of directory that
 * exists, against the uid/gid the client sends, and what to change on the NAS.
 * Append it to the error's message: `${e.message}${await accessHint(c, t, dir, "Ledger")}`.
 */
export async function accessHint(c: NfsClient, t: NfsTarget, directory: string, app = "The app"): Promise<string> {
	let fh = c.root;
	let where = t.export;
	try {
		for (const part of directory.split("/").filter(Boolean)) {
			const e = await c.lookup(fh, part);
			if (!e || e.attr.type !== NF4DIR) break;
			fh = e.fh;
			where = `${where.replace(/\/+$/, "")}/${part}`;
		}
	} catch {
		// say what is known
	}
	const info = await c.ownership(fh);
	const sends = `uid ${t.uid}, gid ${t.gid}`;
	if (!info)
		return `. ${app} writes as ${sends}: on the NAS, set the export's Mapall User and Mapall Group to a user that can write to ${where}, or set ${app}'s uid/gid to its owner's.`;
	const num = (s: string) => (/^(\d+)(@.*)?$/.exec(s) ? Number(/^(\d+)/.exec(s)![1]) : null);
	const uid = num(info.owner);
	const gid = num(info.group);
	const allowed =
		uid === t.uid ? !!(info.mode & 0o200) : gid === t.gid ? !!(info.mode & 0o020) : uid === null || gid === null ? null : !!(info.mode & 0o002);
	const said = `${where} belongs to ${info.owner}:${info.group} (mode ${info.mode.toString(8)}) and ${app} writes as ${sends}`;
	if (allowed)
		return `. ${said}, which those permissions allow, so the NAS is changing or refusing the user: check the export's Maproot/Mapall settings and the dataset's ACL.`;
	if (uid === 0 || info.owner.split("@")[0] === "root")
		return `. ${said}. The folder belongs to root, which NFS clients don't get to be: on the NAS give the dataset an ordinary owner with write permission (TrueNAS: Datasets > Permissions > Edit), set the export's Mapall User and Group to that user, and set ${app}'s NFS uid/gid to its ids.`;
	const ids = uid !== null && gid !== null ? `${uid}/${gid}` : "the owner's";
	return `. ${said}. On the NAS, set the export's Mapall User and Mapall Group to ${info.owner} and ${info.group} (TrueNAS: Shares > NFS > edit > Advanced Options), or set ${app}'s NFS uid/gid to ${ids}.`;
}

/** Runs fn with a connected client, closing it afterwards. */
export async function withNfs<T>(t: NfsTarget, fn: (c: NfsClient) => Promise<T>): Promise<T> {
	const c = await NfsClient.connect(t);
	try {
		return await fn(c);
	} finally {
		await c.close();
	}
}
