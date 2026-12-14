// A fake NFSv4.2 server for tests, backed by a local directory that stands
// for the server's root (so an export /mnt/tank/backups is the folder
// <root>/mnt/tank/backups). Only the operations Ledger's client sends, with
// sessions checked loosely: slots and sequence ids must be right.
// Point the client at it with LEDGER_NFS_PORT=<port>.

import net from "node:net";
import { promises as fsp, type Stats } from "node:fs";
import path from "node:path";
import { XdrReader, XdrWriter } from "../src/nfs.ts";

export interface FakeNfs {
	port: number;
	/** Every AUTH_SYS uid seen. */
	uids: number[];
	/** Sessions started and destroyed. */
	sessions: { created: number; destroyed: number };
	/** The client's port of every connection. */
	ports: number[];
	/** Folders (local paths) where creating anything is refused with NFS4ERR_ACCESS. */
	readOnly: Set<string>;
	close(): Promise<void>;
}

/**
 * Options: minor = the NFSv4 minor version it speaks (to test a server without
 * 4.2); secure = refuse connections from ports above 1023 with NFS4ERR_PERM, as
 * NFS servers do unless they allow non-root mounts.
 */
export async function startFakeNfs(root: string, opts: { minor?: number; secure?: boolean } = {}): Promise<FakeNfs> {
	const handles = new Map<string, string>(); // hex handle -> local path
	const byPath = new Map<string, Buffer>();
	let next = 1;
	const fhOf = (p: string) => {
		let h = byPath.get(p);
		if (!h) {
			h = Buffer.alloc(8);
			h.writeUInt32BE(next++, 4);
			byPath.set(p, h);
			handles.set(h.toString("hex"), p);
		}
		return h;
	};
	const uids: number[] = [];
	const readOnly = new Set<string>();
	const sessions = { created: 0, destroyed: 0 };
	const slots = new Map<string, number[]>(); // session -> next seqid per slot
	const verf = Buffer.from("fakeverf");
	let stateids = 1;

	const bits = (r: XdrReader) => {
		const n = r.u32();
		const set = new Set<number>();
		for (let i = 0; i < n; i++) {
			const x = r.u32();
			for (let b = 0; b < 32; b++) if (x & (1 << b)) set.add(i * 32 + b);
		}
		return set;
	};
	const fattr = (w: XdrWriter, want: Set<number>, st: Stats, p: string) => {
		const have = [1, 4, 19, 33, 36, 37, 42, 53].filter((a) => want.has(a));
		const words = [0, 0];
		for (const a of have) words[a >> 5] = (words[a >> 5]! | (1 << (a & 31))) >>> 0;
		w.u32(2).u32(words[0]!).u32(words[1]!);
		const v = new XdrWriter();
		for (const a of have) {
			if (a === 1) v.u32(st.isDirectory() ? 2 : 1);
			if (a === 4) v.u64(st.size);
			if (a === 19) v.opaque(fhOf(p));
			if (a === 33) v.u32(st.mode & 0o7777);
			if (a === 36) v.string(String(st.uid));
			if (a === 37) v.string(String(st.gid));
			if (a === 42) v.u64(4e11);
			if (a === 53) v.i64(Math.floor(st.mtimeMs / 1000)).u32(0);
		}
		w.opaque(v.buffer());
	};
	const errno = (e: unknown) => ({ ENOENT: 2, EACCES: 13, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, ENOTEMPTY: 66 })[(e as NodeJS.ErrnoException).code ?? ""] ?? 5;
	const cinfo = (w: XdrWriter) => w.bool(true).u64(0).u64(1);
	const skipAttrs = (r: XdrReader) => {
		const set = bits(r);
		const v = new XdrReader(r.opaque());
		return { size: set.has(4) ? v.u64() : null };
	};

	async function compound(r: XdrReader, from: number): Promise<Buffer> {
		r.string(); // tag
		const minor = r.u32();
		if (opts.secure && from >= 1024) return new XdrWriter().u32(1).string("").u32(0).buffer();
		const n = r.u32();
		const out = new XdrWriter();
		const results: Buffer[] = [];
		let status = 0;
		if (minor !== (opts.minor ?? 2)) return new XdrWriter().u32(10021).string("").u32(0).buffer();
		let cur: string | undefined;
		let saved: string | undefined;
		const need = () => {
			if (!cur) throw Object.assign(new Error("no fh"), { nfs: 10020 });
			return cur;
		};
		for (let i = 0; i < n && status === 0; i++) {
			const op = r.u32();
			const w = new XdrWriter().u32(op);
			try {
				const body = new XdrWriter();
				switch (op) {
					case 42: {
						// EXCHANGE_ID
						r.fixed(8), r.opaque(), r.u32(), r.u32();
						if (r.u32()) throw new Error("impl id");
						body.u64(7).u32(1).u32(0x00010000).u32(0).u64(0).opaque(Buffer.from("fake")).opaque(Buffer.from("fake")).u32(0);
						break;
					}
					case 43: {
						// CREATE_SESSION
						r.u64(), r.u32(), r.u32();
						for (let c = 0; c < 2; c++) (r.u32(), r.u32(), r.u32(), r.u32(), r.u32(), r.u32(), r.u32());
						const sid = Buffer.alloc(16);
						sid.writeUInt32BE(++sessions.created);
						slots.set(sid.toString("hex"), [1, 1, 1, 1]);
						// Small requests, so files take several WRITEs and READs; four slots.
						body.fixed(sid).u32(1).u32(0);
						body.u32(0).u32(5120).u32(5120).u32(0).u32(16).u32(4).u32(0);
						body.u32(0).u32(4096).u32(4096).u32(0).u32(2).u32(1).u32(0);
						break;
					}
					case 44: {
						const s = r.fixed(16).toString("hex");
						if (slots.delete(s)) sessions.destroyed++;
						break;
					}
					case 57:
						r.u64();
						break;
					case 53: {
						// SEQUENCE
						const s = r.fixed(16);
						const seq = r.u32();
						const slot = r.u32();
						r.u32(), r.bool();
						const tab = slots.get(s.toString("hex"));
						if (!tab) throw Object.assign(new Error("session"), { nfs: 10052 });
						if (tab[slot] !== seq) throw Object.assign(new Error("seq"), { nfs: 10063 });
						tab[slot]! += 1;
						body.fixed(s).u32(seq).u32(slot).u32(3).u32(3).u32(0);
						break;
					}
					case 58:
						r.bool();
						break;
					case 24:
						cur = root;
						break;
					case 22: {
						const fh = r.opaque().toString("hex");
						cur = handles.get(fh);
						if (!cur) throw Object.assign(new Error("stale"), { nfs: 70 });
						break;
					}
					case 32:
						saved = need();
						break;
					case 10:
						body.opaque(fhOf(need()));
						break;
					case 15: {
						const p = path.join(need(), r.string());
						await fsp.stat(p);
						cur = p;
						break;
					}
					case 9: {
						const want = bits(r);
						fattr(body, want, await fsp.stat(need()), need());
						break;
					}
					case 6: {
						// CREATE (folders only)
						if (r.u32() !== 2) throw Object.assign(new Error("type"), { nfs: 10007 });
						const p = path.join(need(), r.string());
						skipAttrs(r);
						if (readOnly.has(path.dirname(p))) throw Object.assign(new Error("access"), { nfs: 13 });
						await fsp.mkdir(p);
						cur = p;
						cinfo(body).u32(0);
						break;
					}
					case 18: {
						// OPEN
						r.u32(), r.u32(), r.u32(), r.u64(), r.opaque();
						if (r.u32() === 1) {
							if (r.u32() !== 0) throw new Error("only UNCHECKED");
							const { size } = skipAttrs(r);
							const claim = r.u32();
							if (claim !== 0) throw new Error("CLAIM_NULL with create");
							const p = path.join(need(), r.string());
							if (readOnly.has(path.dirname(p))) throw Object.assign(new Error("access"), { nfs: 13 });
							const fd = await fsp.open(p, "a");
							if (size === 0) await fd.truncate(0);
							await fd.close();
							cur = p;
						} else {
							if (r.u32() !== 4) throw new Error("only CLAIM_FH");
							await fsp.stat(need());
						}
						const sid = Buffer.alloc(16);
						sid.writeUInt32BE(1);
						sid.writeUInt32BE(stateids++, 12);
						body.fixed(sid);
						cinfo(body).u32(0).u32(0).u32(0); // rflags, attrset, OPEN_DELEGATE_NONE
						break;
					}
					case 38: {
						// WRITE
						r.fixed(16);
						const off = r.u64();
						r.u32();
						const data = r.opaque();
						const fd = await fsp.open(need(), "r+");
						await fd.write(data, 0, data.length, off);
						await fd.close();
						body.u32(data.length).u32(0).fixed(verf);
						break;
					}
					case 5:
						r.u64(), r.u32();
						body.fixed(verf);
						break;
					case 25: {
						r.fixed(16);
						const off = r.u64();
						const count = r.u32();
						const fd = await fsp.open(need(), "r");
						const buf = Buffer.alloc(count);
						const { bytesRead } = await fd.read(buf, 0, count, off);
						const size = (await fd.stat()).size;
						await fd.close();
						body.bool(off + bytesRead >= size).opaque(buf.subarray(0, bytesRead));
						break;
					}
					case 4:
						r.u32();
						body.fixed(r.fixed(16));
						break;
					case 28: {
						const p = path.join(need(), r.string());
						if ((await fsp.stat(p)).isDirectory()) await fsp.rmdir(p);
						else await fsp.unlink(p);
						cinfo(body);
						break;
					}
					case 29: {
						const from = path.join(saved!, r.string());
						const to = path.join(need(), r.string());
						await fsp.rename(from, to);
						for (const [h, p] of [...handles]) {
							if (p === from || p.startsWith(from + "/")) {
								const np = to + p.slice(from.length);
								handles.set(h, np);
								byPath.delete(p);
								byPath.set(np, Buffer.from(h, "hex"));
							}
						}
						cinfo(cinfo(body));
						break;
					}
					case 26: {
						// READDIR: two entries a reply, so paging is exercised; cookies above 2^53.
						const cookie = r.u64n();
						r.fixed(8), r.u32(), r.u32();
						const want = bits(r);
						const dir = need();
						const names = (await fsp.readdir(dir)).sort();
						const BASE = 1n << 60n;
						const start = cookie === 0n ? 0 : Number(cookie - BASE);
						body.fixed(verf);
						const page = names.slice(start, start + 2);
						for (const [k, nm] of page.entries()) {
							const p = path.join(dir, nm);
							body.bool(true).u64(BASE + BigInt(start + k + 1)).string(nm);
							fattr(body, want, await fsp.stat(p), p);
						}
						body.bool(false).bool(start + page.length >= names.length);
						break;
					}
					default:
						throw Object.assign(new Error("op"), { nfs: 10044 });
				}
				w.u32(0);
				results.push(Buffer.concat([w.buffer(), body.buffer()]));
			} catch (e) {
				status = (e as { nfs?: number }).nfs ?? errno(e);
				results.push(w.u32(status).buffer());
			}
		}
		out.u32(status).string("").u32(results.length);
		return Buffer.concat([out.buffer(), ...results]);
	}

	async function handle(rec: Buffer, from: number): Promise<Buffer> {
		const r = new XdrReader(rec);
		const xid = r.u32();
		r.u32(), r.u32();
		const prog = r.u32();
		const vers = r.u32();
		const proc = r.u32();
		const flavor = r.u32();
		const cred = r.opaque();
		r.u32(), r.opaque();
		if (flavor === 1) {
			const c = new XdrReader(cred);
			c.u32(), c.string();
			uids.push(c.u32());
		}
		const head = new XdrWriter().u32(xid).u32(1).u32(0).u32(0).u32(0);
		if (prog !== 100003) return head.u32(1).buffer();
		if (vers !== 4) return head.u32(2).u32(3).u32(3).buffer();
		head.u32(0);
		return Buffer.concat([head.buffer(), proc === 1 ? await compound(r, from) : Buffer.alloc(0)]);
	}

	const ports: number[] = [];
	const srv = net.createServer((sock) => {
		const from = sock.remotePort ?? 0;
		ports.push(from);
		let buf = Buffer.alloc(0);
		// Calls are answered in order, one at a time.
		let chain = Promise.resolve();
		sock.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			while (buf.length >= 4) {
				const len = buf.readUInt32BE(0) & 0x7fffffff;
				if (buf.length < 4 + len) break;
				const rec = buf.subarray(4, 4 + len);
				buf = buf.subarray(4 + len);
				chain = chain.then(async () => {
					const out = await handle(rec, from);
					const h = Buffer.alloc(4);
					h.writeUInt32BE((0x80000000 | out.length) >>> 0);
					if (!sock.destroyed) sock.write(Buffer.concat([h, out]));
				});
			}
		});
		sock.on("error", () => {});
	});
	await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
	const port = (srv.address() as net.AddressInfo).port;
	return { port, uids, sessions, ports, readOnly, close: () => new Promise<void>((res) => srv.close(() => res())) };
}
