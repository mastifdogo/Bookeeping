// A fake NFSv3 server for tests: portmapper, MOUNT and NFS on one TCP port,
// backed by a local directory. Only the calls Ledger's client makes.
// Point the client at it with LEDGER_NFS_PORTMAP_PORT=<port>.

import net from "node:net";
import { promises as fsp, type Stats } from "node:fs";
import path from "node:path";
import { XdrReader, XdrWriter } from "../src/nfs.ts";

export interface FakeNfs {
	port: number;
	/** Every AUTH_SYS uid seen. */
	uids: number[];
	close(): Promise<void>;
}

export async function startFakeNfs(root: string, exportPath = "/mnt/tank/backups"): Promise<FakeNfs> {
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
	const pathOf = (fh: Buffer) => handles.get(fh.toString("hex"));
	const uids: number[] = [];
	const verf = Buffer.from("fakeverf");

	const fattr = (w: XdrWriter, st: Stats) => {
		w.u32(st.isDirectory() ? 2 : 1).u32(st.mode & 0o7777).u32(1).u32(0).u32(0).u64(st.size).u64(st.size).u32(0).u32(0).u64(1).u64(st.ino);
		for (const t of [st.atimeMs, st.mtimeMs, st.ctimeMs]) w.u32(Math.floor(t / 1000)).u32(0);
	};
	const postOp = async (w: XdrWriter, p: string | undefined) => {
		const st = p ? await fsp.stat(p).catch(() => null) : null;
		if (st) fattr(w.bool(true), st);
		else w.bool(false);
	};
	const wcc = async (w: XdrWriter, p: string | undefined) => {
		w.bool(false);
		await postOp(w, p);
	};
	const errno = (e: unknown) => ({ ENOENT: 2, EACCES: 13, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, ENOTEMPTY: 66 })[(e as NodeJS.ErrnoException).code ?? ""] ?? 5;
	const readSattr = (r: XdrReader) => {
		if (r.bool()) r.u32();
		if (r.bool()) r.u32();
		if (r.bool()) r.u32();
		const size = r.bool() ? r.u64() : null;
		if (r.u32() === 2) (r.u32(), r.u32());
		if (r.u32() === 2) (r.u32(), r.u32());
		return { size };
	};

	async function nfs(proc: number, r: XdrReader): Promise<Buffer> {
		const w = new XdrWriter();
		const dirop = () => {
			const dir = pathOf(Buffer.from(r.opaque()));
			const name = r.string();
			return { dir, name, full: dir ? path.join(dir, name) : undefined };
		};
		try {
			switch (proc) {
				case 0:
					return w.buffer();
				case 1: {
					const p = pathOf(Buffer.from(r.opaque()));
					if (!p) return w.u32(70).buffer();
					fattr(w.u32(0), await fsp.stat(p));
					return w.buffer();
				}
				case 3: {
					const { dir, full } = dirop();
					const st = full ? await fsp.stat(full).catch(() => null) : null;
					if (!st) return (await postOp(w.u32(2), dir), w.buffer());
					w.u32(0).opaque(fhOf(full!));
					fattr(w.bool(true), st);
					await postOp(w, dir);
					return w.buffer();
				}
				case 6: {
					const p = pathOf(Buffer.from(r.opaque()))!;
					const off = r.u64();
					const count = r.u32();
					const fd = await fsp.open(p, "r");
					const buf = Buffer.alloc(count);
					const { bytesRead } = await fd.read(buf, 0, count, off);
					const size = (await fd.stat()).size;
					await fd.close();
					await postOp(w.u32(0), p);
					return w.u32(bytesRead).bool(off + bytesRead >= size).opaque(buf.subarray(0, bytesRead)).buffer();
				}
				case 7: {
					const p = pathOf(Buffer.from(r.opaque()))!;
					const off = r.u64();
					r.u32();
					r.u32();
					const data = r.opaque();
					const fd = await fsp.open(p, "r+");
					await fd.write(data, 0, data.length, off);
					await fd.close();
					await wcc(w.u32(0), p);
					return w.u32(data.length).u32(0).fixed(verf).buffer();
				}
				case 8:
				case 9: {
					const { dir, full } = dirop();
					if (proc === 8) {
						r.u32();
						const { size } = readSattr(r);
						const fd = await fsp.open(full!, "a");
						if (size === 0) await fd.truncate(0);
						await fd.close();
					} else {
						readSattr(r);
						await fsp.mkdir(full!);
					}
					w.u32(0).bool(true).opaque(fhOf(full!));
					await postOp(w, full);
					await wcc(w, dir);
					return w.buffer();
				}
				case 12:
				case 13: {
					const { dir, full } = dirop();
					if (proc === 12) await fsp.unlink(full!);
					else await fsp.rmdir(full!);
					await wcc(w.u32(0), dir);
					return w.buffer();
				}
				case 14: {
					const a = dirop();
					const b = dirop();
					await fsp.rename(a.full!, b.full!);
					// Handles follow the renamed tree.
					for (const [h, p] of handles) {
						if (p === a.full || p.startsWith(a.full + "/")) {
							const np = b.full + p.slice(a.full!.length);
							handles.set(h, np);
							byPath.delete(p);
							byPath.set(np, Buffer.from(h, "hex"));
						}
					}
					await wcc(w.u32(0), a.dir);
					await wcc(w, b.dir);
					return w.buffer();
				}
				case 17: {
					const p = pathOf(Buffer.from(r.opaque()))!;
					const cookie = r.u64();
					// Two entries a reply, so paging is exercised.
					const names = (await fsp.readdir(p)).sort();
					await postOp(w.u32(0), p);
					w.fixed(verf);
					const page = names.slice(cookie, cookie + 2);
					for (const [k, n] of page.entries()) {
						const full = path.join(p, n);
						w.bool(true).u64(1).string(n).u64(cookie + k + 1);
						fattr(w.bool(true), await fsp.stat(full));
						w.bool(true).opaque(fhOf(full));
					}
					return w.bool(false).bool(cookie + page.length >= names.length).buffer();
				}
				case 18: {
					await postOp(w.u32(0), pathOf(Buffer.from(r.opaque())));
					return w.u64(1e12).u64(5e11).u64(4e11).u64(1e6).u64(1e6).u64(1e6).u32(0).buffer();
				}
				case 19: {
					await postOp(w.u32(0), pathOf(Buffer.from(r.opaque())));
					// Small transfers, so files take several WRITEs and READs.
					return w.u32(4096).u32(4096).u32(1).u32(4096).u32(4096).u32(1).u32(4096).u64(1e12).u32(0).u32(1).u32(0).buffer();
				}
				case 21: {
					await wcc(w.u32(0), pathOf(Buffer.from(r.opaque())));
					return w.fixed(verf).buffer();
				}
				default:
					return w.u32(10004).buffer();
			}
		} catch (e) {
			return new XdrWriter().u32(errno(e)).u32(0).u32(0).buffer();
		}
	}

	async function handle(rec: Buffer): Promise<Buffer> {
		const r = new XdrReader(rec);
		const xid = r.u32();
		r.u32(), r.u32();
		const prog = r.u32();
		r.u32();
		const proc = r.u32();
		const flavor = r.u32();
		const cred = r.opaque();
		r.u32(), r.opaque();
		if (flavor === 1) {
			const c = new XdrReader(cred);
			c.u32(), c.string();
			uids.push(c.u32());
		}
		const head = new XdrWriter().u32(xid).u32(1).u32(0).u32(0).u32(0).u32(0).buffer();
		let body: Buffer;
		if (prog === 100000) {
			const want = r.u32();
			body = new XdrWriter().u32(want === 100005 || want === 100003 ? server.port : 0).buffer();
		} else if (prog === 100005) {
			if (proc === 1) {
				const dir = r.string();
				body = dir === exportPath ? new XdrWriter().u32(0).opaque(fhOf(root)).u32(1).u32(1).buffer() : new XdrWriter().u32(2).buffer();
			} else body = Buffer.alloc(0);
		} else body = await nfs(proc, r);
		return Buffer.concat([head, body]);
	}

	const server = { port: 0 };
	const srv = net.createServer((sock) => {
		let buf = Buffer.alloc(0);
		// Replies go out in order, one call at a time, as a real server may not.
		let chain = Promise.resolve();
		sock.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			while (buf.length >= 4) {
				const len = buf.readUInt32BE(0) & 0x7fffffff;
				if (buf.length < 4 + len) break;
				const rec = buf.subarray(4, 4 + len);
				buf = buf.subarray(4 + len);
				chain = chain.then(async () => {
					const out = await handle(rec);
					const h = Buffer.alloc(4);
					h.writeUInt32BE((0x80000000 | out.length) >>> 0);
					if (!sock.destroyed) sock.write(Buffer.concat([h, out]));
				});
			}
		});
		sock.on("error", () => {});
	});
	await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
	server.port = (srv.address() as net.AddressInfo).port;
	return {
		port: server.port,
		uids,
		close: () => new Promise<void>((res) => srv.close(() => res())),
	};
}
