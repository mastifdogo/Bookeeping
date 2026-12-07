// A small NFSv3 client (RFC 1813, over TCP) for backups to an NFS export.
//
// Ledger runs in an unprivileged container, where NFS can't be mounted, so it
// talks the protocol itself, the way smbclient does for SMB: the portmapper
// (port 111) names the MOUNT and NFS ports, MOUNT gives the export's root
// file handle, and NFS calls do the rest. Credentials are AUTH_SYS (a uid and
// gid, no password), sent from an ordinary (non-reserved) port, so the export
// must allow that: "Allow non-root mount" / insecure, and usually a Mapall
// user so the files belong to one NAS user whatever uid is sent.

import net from "node:net";
import os from "node:os";
import { createReadStream, createWriteStream } from "node:fs";

const PORTMAP = 100000;
const MOUNT = 100005;
const NFS = 100003;

const portmapPort = () => Number(process.env.LEDGER_NFS_PORTMAP_PORT) || 111;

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

	static open(host: string, port: number, timeoutMs = 15_000): Promise<RpcConnection> {
		return new Promise((resolve, reject) => {
			const sock = net.connect({ host: host.replace(/^\[|\]$/g, ""), port });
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
				reject(netError(e, host, port));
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
	2: "credentials rejected; the export may only allow connections from a reserved port: allow non-root mounts (insecure) on the NAS",
	3: "bad verifier",
	4: "verifier rejected",
	5: "credentials too weak; the export may need AUTH_SYS (sys) security",
};
const ACCEPT_STAT: Record<number, string> = {
	1: "the server doesn't offer this program (is NFS turned on?)",
	2: "the server doesn't offer NFS version 3 (turn on NFSv3 on the NAS)",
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
// NFSv3
// ---------------------------------------------------------------------------

const NFS3ERR: Record<number, string> = {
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
};

export class NfsError extends Error {
	status: number;
	constructor(status: number, what: string) {
		super(`NFS: ${what}: ${NFS3ERR[status] ?? `error ${status}`}`);
		this.status = status;
	}
}

const MNTERR: Record<number, string> = {
	1: "the server doesn't allow this computer to use the export (check the export's allowed hosts/networks)",
	2: "there is no export by that path on the server",
	13: "the server doesn't allow this computer to use the export (check the export's allowed hosts/networks, and allow non-root mounts)",
	20: "the export path is not a folder",
	22: "the export path is not valid",
};

export interface NfsAttr {
	type: number; // 1 file, 2 directory
	mode: number;
	size: number;
	mtime: number; // ms
}

export interface NfsEntry {
	name: string;
	fh: Buffer;
	attr: NfsAttr;
}

const NF3REG = 1;
const NF3DIR = 2;

function readFattr(r: XdrReader): NfsAttr {
	const type = r.u32();
	const mode = r.u32();
	r.u32(); // nlink
	r.u32(); // uid
	r.u32(); // gid
	const size = r.u64();
	r.u64(); // used
	r.u32(), r.u32(); // rdev
	r.u64(); // fsid
	r.u64(); // fileid
	r.u32(), r.u32(); // atime
	const ms = r.u32() * 1000 + Math.floor(r.u32() / 1e6);
	r.u32(), r.u32(); // ctime
	return { type, mode, size, mtime: ms };
}
const postOpAttr = (r: XdrReader): NfsAttr | null => (r.bool() ? readFattr(r) : null);
function skipWcc(r: XdrReader) {
	if (r.bool()) (r.u64(), r.u32(), r.u32(), r.u32(), r.u32()); // pre_op: size, mtime, ctime
	postOpAttr(r);
}
const dirop = (w: XdrWriter, dir: Buffer, name: string) => w.opaque(dir).string(name);
/** sattr3 setting only the mode. */
const sattrMode = (w: XdrWriter, mode: number) => w.bool(true).u32(mode).bool(false).bool(false).bool(false).u32(0).u32(0);

export interface NfsTarget {
	server: string;
	/** The export's path on the server, e.g. /mnt/tank/backups. */
	export: string;
	uid: number;
	gid: number;
}

export class NfsClient {
	private rpc: RpcConnection;
	private auth: AuthSys;
	root: Buffer;
	readMax = 65536;
	writeMax = 65536;

	private constructor(rpc: RpcConnection, auth: AuthSys, root: Buffer) {
		this.rpc = rpc;
		this.auth = auth;
		this.root = root;
	}

	/** Connects and mounts the export. */
	static async connect(t: NfsTarget): Promise<NfsClient> {
		const auth = { uid: t.uid, gid: t.gid };
		const pm = await RpcConnection.open(t.server, portmapPort());
		let mountPort: number;
		let nfsPort: number;
		try {
			const getport = async (prog: number, vers: number) => (await pm.call(PORTMAP, 2, 3, new XdrWriter().u32(prog).u32(vers).u32(6).u32(0).buffer(), null, 15_000)).u32();
			mountPort = await getport(MOUNT, 3);
			nfsPort = (await getport(NFS, 3)) || 2049;
		} finally {
			pm.close();
		}
		if (!mountPort) throw new Error("NFS: the server doesn't offer NFSv3 mounts over TCP (turn on NFSv3 on the NAS)");
		const mnt = await RpcConnection.open(t.server, mountPort);
		let root: Buffer;
		try {
			const r = await mnt.call(MOUNT, 3, 1, new XdrWriter().string(t.export).buffer(), auth, 15_000);
			const st = r.u32();
			if (st !== 0) throw new Error(`NFS: ${MNTERR[st] ?? `the server refused the export (${st})`}`);
			root = Buffer.from(r.opaque());
			// UMNT: only bookkeeping on the server; its failure doesn't matter.
			await mnt.call(MOUNT, 3, 3, new XdrWriter().string(t.export).buffer(), auth, 5_000).catch(() => {});
		} finally {
			mnt.close();
		}
		const rpc = await RpcConnection.open(t.server, nfsPort);
		const c = new NfsClient(rpc, auth, root);
		try {
			const r = await c.call(19, new XdrWriter().opaque(root).buffer(), "the export");
			postOpAttr(r);
			const rtmax = r.u32();
			r.u32(), r.u32();
			const wtmax = r.u32();
			if (rtmax) c.readMax = Math.min(c.readMax, rtmax);
			if (wtmax) c.writeMax = Math.min(c.writeMax, wtmax);
		} catch (e) {
			rpc.close();
			throw e;
		}
		return c;
	}

	close() {
		this.rpc.close();
	}

	/** Makes an NFS call; returns the reader after a status of NFS3_OK, throws NfsError otherwise. */
	private async call(proc: number, args: Buffer, what: string): Promise<XdrReader> {
		const r = await this.rpc.call(NFS, 3, proc, args, this.auth);
		const st = r.u32();
		if (st !== 0) throw new NfsError(st, what);
		return r;
	}

	async getattr(fh: Buffer): Promise<NfsAttr> {
		return readFattr(await this.call(1, new XdrWriter().opaque(fh).buffer(), "reading attributes"));
	}

	/** The file handle and attributes of name in dir, or null if there's none. */
	async lookup(dir: Buffer, name: string): Promise<NfsEntry | null> {
		try {
			const r = await this.call(3, dirop(new XdrWriter(), dir, name).buffer(), name);
			const fh = Buffer.from(r.opaque());
			const attr = postOpAttr(r) ?? (await this.getattr(fh));
			return { name, fh, attr };
		} catch (e) {
			if (e instanceof NfsError && e.status === 2) return null;
			throw e;
		}
	}

	async mkdir(dir: Buffer, name: string): Promise<Buffer> {
		try {
			const r = await this.call(9, sattrMode(dirop(new XdrWriter(), dir, name), 0o755).buffer(), `creating ${name}`);
			if (r.bool()) return Buffer.from(r.opaque());
		} catch (e) {
			if (!(e instanceof NfsError && e.status === 17)) throw e;
		}
		const e = await this.lookup(dir, name);
		if (!e) throw new Error(`NFS: ${name} could not be created`);
		if (e.attr.type !== NF3DIR) throw new Error(`NFS: ${name} exists and is not a folder`);
		return e.fh;
	}

	/** Walks (creating as needed) a path of folders from the export's root. */
	async mkdirp(rel: string): Promise<Buffer> {
		let fh = this.root;
		for (const part of rel.split("/").filter(Boolean)) fh = await this.mkdir(fh, part);
		return fh;
	}

	/** Walks a path of folders from the export's root without creating any; null when one is missing. */
	async walk(rel: string): Promise<Buffer | null> {
		let fh = this.root;
		for (const part of rel.split("/").filter(Boolean)) {
			const e = await this.lookup(fh, part);
			if (!e || e.attr.type !== NF3DIR) return null;
			fh = e.fh;
		}
		return fh;
	}

	async readdir(dir: Buffer): Promise<NfsEntry[]> {
		const out: NfsEntry[] = [];
		let cookie = 0n;
		let verf = Buffer.alloc(8);
		for (;;) {
			const w = new XdrWriter().opaque(dir).u64(cookie).fixed(verf).u32(8192).u32(65536);
			const r = await this.call(17, w.buffer(), "listing a folder");
			postOpAttr(r);
			verf = Buffer.from(r.fixed(8));
			const missing: NfsEntry[] = [];
			while (r.bool()) {
				r.u64(); // fileid
				const name = r.string();
				const c = r.u64();
				cookie = BigInt(c);
				const attr = postOpAttr(r);
				const fh = r.bool() ? Buffer.from(r.opaque()) : null;
				if (name === "." || name === "..") continue;
				if (fh && attr) out.push({ name, fh, attr });
				else missing.push({ name, fh: fh ?? Buffer.alloc(0), attr: attr ?? { type: 0, mode: 0, size: 0, mtime: 0 } });
			}
			const eof = r.bool();
			for (const m of missing) {
				const e = await this.lookup(dir, m.name);
				if (e) out.push(e);
			}
			if (eof) return out;
		}
	}

	async remove(dir: Buffer, name: string): Promise<void> {
		await this.call(12, dirop(new XdrWriter(), dir, name).buffer(), `deleting ${name}`);
	}

	/** Deletes a file or a folder and everything in it; nothing if it isn't there. */
	async removeTree(dir: Buffer, name: string, depth = 0): Promise<void> {
		const e = await this.lookup(dir, name);
		if (!e) return;
		if (e.attr.type === NF3DIR && depth < 20) {
			for (const c of await this.readdir(e.fh)) await this.removeTree(e.fh, c.name, depth + 1);
			await this.call(13, dirop(new XdrWriter(), dir, name).buffer(), `deleting ${name}`);
		} else await this.remove(dir, name);
	}

	async rename(fromDir: Buffer, from: string, toDir: Buffer, to: string): Promise<void> {
		await this.call(14, dirop(dirop(new XdrWriter(), fromDir, from), toDir, to).buffer(), `renaming ${from}`);
	}

	/** Free bytes for this user (FSSTAT abytes). */
	async freeBytes(fh: Buffer = this.root): Promise<number> {
		const r = await this.call(18, new XdrWriter().opaque(fh).buffer(), "reading free space");
		postOpAttr(r);
		r.u64(), r.u64();
		return r.u64();
	}

	/** Copies a local file to name in dir (replacing one that's there). */
	async upload(dir: Buffer, name: string, src: string): Promise<void> {
		// UNCHECKED, mode 0644 and size 0, so a file that's already there is emptied.
		const args = dirop(new XdrWriter(), dir, name).u32(0).bool(true).u32(0o644).bool(false).bool(false).bool(true).u64(0).u32(0).u32(0).buffer();
		const r = await this.call(8, args, `creating ${name}`);
		const fh = r.bool() ? Buffer.from(r.opaque()) : (await this.lookup(dir, name))?.fh;
		if (!fh) throw new Error(`NFS: ${name} could not be created`);
		let verf: Buffer | null = null;
		let offset = 0;
		const inflight = new Set<Promise<void>>();
		let failed: Error | null = null;
		const stream = createReadStream(src, { highWaterMark: this.writeMax });
		for await (const chunk of stream as AsyncIterable<Buffer>) {
			if (failed) break;
			const at = offset;
			offset += chunk.length;
			const p = this.writeChunk(fh, at, chunk, name)
				.then((v) => {
					if (verf && !verf.equals(v)) failed ??= new Error("NFS: the server restarted during the backup; run it again");
					verf ??= v;
				})
				.catch((e: Error) => {
					failed ??= e;
				})
				.finally(() => inflight.delete(p));
			inflight.add(p);
			if (inflight.size >= 8) await Promise.race(inflight);
		}
		stream.destroy();
		await Promise.all(inflight);
		if (failed) throw failed;
		const c = await this.call(21, new XdrWriter().opaque(fh).u64(0).u32(0).buffer(), `saving ${name}`);
		skipWcc(c);
		const cv = c.fixed(8);
		if (verf && !(verf as Buffer).equals(cv)) throw new Error("NFS: the server restarted during the backup; run it again");
	}

	private async writeChunk(fh: Buffer, offset: number, data: Buffer, name: string): Promise<Buffer> {
		let done = 0;
		let verf = Buffer.alloc(8);
		while (done < data.length) {
			const part = data.subarray(done);
			const r = await this.call(7, new XdrWriter().opaque(fh).u64(offset + done).u32(part.length).u32(0).opaque(part).buffer(), `writing ${name}`);
			skipWcc(r);
			const n = r.u32();
			r.u32(); // committed
			verf = Buffer.from(r.fixed(8));
			if (n === 0) throw new Error(`NFS: writing ${name}: the server wrote nothing`);
			done += n;
		}
		return verf;
	}

	/** Copies a file on the export to a local file. */
	async download(fh: Buffer, dest: string, name: string): Promise<void> {
		const out = createWriteStream(dest, { mode: 0o600 });
		const done = new Promise<void>((resolve, reject) => {
			out.on("finish", resolve);
			out.on("error", reject);
		});
		try {
			let offset = 0;
			for (;;) {
				const r = await this.call(6, new XdrWriter().opaque(fh).u64(offset).u32(this.readMax).buffer(), `reading ${name}`);
				postOpAttr(r);
				r.u32(); // count
				const eof = r.bool();
				const data = r.opaque();
				if (data.length && !out.write(data)) await new Promise<void>((res) => out.once("drain", () => res()));
				offset += data.length;
				if (eof || data.length === 0) break;
			}
		} finally {
			out.end();
		}
		await done;
	}
}

export { NF3DIR, NF3REG };

/** Runs fn with a connected client, closing it afterwards. */
export async function withNfs<T>(t: NfsTarget, fn: (c: NfsClient) => Promise<T>): Promise<T> {
	const c = await NfsClient.connect(t);
	try {
		return await fn(c);
	} finally {
		c.close();
	}
}
