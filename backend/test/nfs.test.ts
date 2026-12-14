// Backups to an NFS export (NFSv4.2), against the fake NFS server in fake-nfs.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startFakeNfs } from "./fake-nfs.ts";
import { withNfs } from "../src/nfs.ts";
import { checkShare, defaultConfig, fetchShareBackup, listShareDumps, nfsPlaceChanged, shareLabel, testShare, type ShareTarget } from "../src/backup.ts";
import { ValidationError } from "../src/errors.ts";

async function setup(t: import("node:test").TestContext, minor?: number, secure?: boolean) {
	const root = await mkdtemp(path.join(tmpdir(), "ledger-nfs-"));
	const exp = path.join(root, "server", "mnt", "tank", "backups");
	const work = path.join(root, "work");
	await mkdir(exp, { recursive: true });
	const srv = await startFakeNfs(path.join(root, "server"), { minor, secure });
	const prev = process.env.LEDGER_NFS_PORT;
	const prevResv = process.env.LEDGER_NFS_RESERVED_PORT;
	process.env.LEDGER_NFS_PORT = String(srv.port);
	t.after(async () => {
		if (prevResv === undefined) delete process.env.LEDGER_NFS_RESERVED_PORT;
		else process.env.LEDGER_NFS_RESERVED_PORT = prevResv;
		if (prev === undefined) delete process.env.LEDGER_NFS_PORT;
		else process.env.LEDGER_NFS_PORT = prev;
		await srv.close();
		await rm(root, { recursive: true, force: true });
	});
	const share: ShareTarget = { ...defaultConfig().share, server: "127.0.0.1", share: "/mnt/tank/backups", directory: "ledger/nightly", uid: 3000, gid: 3001 };
	return { root, exp, work, srv, share };
}

test("NFS: settings are checked", () => {
	const cur = defaultConfig().share;
	const good = { server: "truenas.local", share: "/mnt/tank/backups/", directory: "ledger", uid: 1000, gid: 1000 };
	const err = new ValidationError();
	const s = checkShare({ enabled: true, keep_days: 7, ...good }, cur, err);
	err.throwIfAny();
	assert.equal(s.share, "/mnt/tank/backups");
	assert.equal(shareLabel(s), "truenas.local:/mnt/tank/backups/ledger");
	for (const bad of [{ share: "tank/backups" }, { server: "bad host!" }, { directory: "../up" }, { uid: -1 }, { gid: 1.5 }]) {
		const e = new ValidationError();
		checkShare({ enabled: true, keep_days: 7, ...good, ...bad }, cur, e);
		assert.throws(() => e.throwIfAny(), ValidationError, JSON.stringify(bad));
	}
	// Without uid/gid the saved ones (or Ledger's own, 990) are kept.
	const e2 = new ValidationError();
	const kept = checkShare({ enabled: true, keep_days: 7, server: "nas", share: "/x" }, cur, e2);
	assert.equal(kept.uid, 990);
	// Only another place on an NFS server counts as a change of place.
	assert.equal(nfsPlaceChanged(s, s), false);
	assert.equal(nfsPlaceChanged({ ...s, keep_days: 3 }, s), false);
	assert.equal(nfsPlaceChanged({ ...s, directory: "other" }, s), true);
	assert.equal(nfsPlaceChanged({ ...s, uid: 0 }, s), true);
	assert.equal(nfsPlaceChanged(s, cur), true);
	assert.equal(nfsPlaceChanged(cur, s), false);
});

test("NFS: test, write, list, fetch and remove", async (t) => {
	const { exp, work, srv, share } = await setup(t);

	const r = await testShare(share, work);
	assert.equal(r.ok, true, r.message);
	assert.match(r.message, /127\.0\.0\.1:\/mnt\/tank\/backups\/ledger\/nightly is writable; [\d.]+ GiB free/);
	assert.deepEqual(await readdir(path.join(exp, "ledger", "nightly")), []); // the probe is gone
	assert.ok(srv.uids.includes(3000));

	const bad = await testShare({ ...share, share: "/mnt/nope" }, work);
	assert.equal(bad.ok, false);
	assert.match(bad.message, /no export \/mnt\/nope on the server/);

	// A file bigger than one WRITE (the fake allows about 4 KiB) and a folder tree, then read back.
	const big = Buffer.alloc(50_000);
	for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 251;
	const src = path.join(work, "big.bin");
	await writeFile(src, big);
	await withNfs({ server: "127.0.0.1", export: share.share, uid: 1, gid: 1 }, async (c) => {
		const dir = await c.mkdirp("ledger/nightly");
		const f = await c.mkdir(dir, "ledger-2026-11-11_02-30-00+0000");
		await c.upload(f, "ledger.dump", src);
		const sub = await c.mkdir(f, "files");
		await c.upload(sub, "a.pdf", src);
		// Uploading again replaces the file rather than growing it.
		await c.upload(f, "ledger.dump", src);
		const old = await c.mkdir(dir, "ledger-2026-10-01_02-30-00+0000");
		await c.upload(old, "ledger.dump", src);
		for (let i = 0; i < 5; i++) await c.upload(dir, `note-${i}.txt`, src); // paging in READDIRPLUS
		assert.equal((await c.readdir(dir)).length, 7);
		await c.removeTree(dir, "ledger-2026-10-01_02-30-00+0000");
		await c.removeTree(dir, "missing"); // nothing to do
	});
	assert.deepEqual(await readFile(path.join(exp, "ledger/nightly/ledger-2026-11-11_02-30-00+0000/ledger.dump")), big);

	const list = await listShareDumps(share, work);
	assert.deepEqual(
		list.map((b) => [b.name, b.size_bytes]),
		[["ledger-2026-11-11_02-30-00+0000", 2 * big.length]],
	);

	const dest = path.join(work, "restore");
	await fetchShareBackup(share, work, "ledger-2026-11-11_02-30-00+0000", dest);
	assert.deepEqual(await readFile(path.join(dest, "ledger.dump")), big);
	assert.deepEqual(await readFile(path.join(dest, "files", "a.pdf")), big);
	await assert.rejects(fetchShareBackup(share, work, "ledger-2026-01-01_00-00-00+0000", dest), /no longer on/);
	// Every session was ended.
	assert.ok(srv.sessions.created >= 5);
	assert.equal(srv.sessions.destroyed, srv.sessions.created);
});

test("NFS: permission denied says whose folder it is", async (t) => {
	const { exp, work, srv, share } = await setup(t);
	const folder = path.join(exp, "ledger", "nightly");
	await mkdir(folder, { recursive: true });
	srv.readOnly.add(folder);
	const r = await testShare(share, work);
	assert.equal(r.ok, false);
	assert.match(r.message, /permission denied/);
	assert.match(r.message, /\/mnt\/tank\/backups\/ledger\/nightly belongs to \d+:\d+ \(mode \d+\) and Ledger writes as uid 3000, gid 3001/);
	assert.match(r.message, /Mapall|ordinary owner/);
});

test("NFS: a server without NFS 4.2", async (t) => {
	const { work, share } = await setup(t, 1);
	const r = await testShare(share, work);
	assert.equal(r.ok, false);
	assert.match(r.message, /doesn't offer NFS 4\.2/);
});

test("NFS: a server that isn't there", async (t) => {
	const { work, share } = await setup(t);
	process.env.LEDGER_NFS_PORT = "1"; // nothing listens on port 1
	const r = await testShare(share, work);
	assert.equal(r.ok, false);
	assert.match(r.message, /refused the connection/);
	assert.deepEqual(await listShareDumps(share, work), []);
});

// Whether this test run may open reserved ports (root, or CAP_NET_BIND_SERVICE).
async function canBindReserved(): Promise<boolean> {
	const net = await import("node:net");
	return new Promise((resolve) => {
		const srv = net.createServer();
		srv.once("error", () => resolve(false));
		srv.listen(0, "127.0.0.1", () => {
			const c = net.connect({ host: "127.0.0.1", port: (srv.address() as import("node:net").AddressInfo).port, localPort: 1000 + Math.floor(Math.random() * 23) });
			c.once("connect", () => (c.destroy(), srv.close(), resolve(true)));
			c.once("error", (e: NodeJS.ErrnoException) => (srv.close(), resolve(e.code === "EADDRINUSE")));
		});
	});
}

test("NFS: connects from a reserved port, as servers expect", async (t) => {
	const { work, srv, share } = await setup(t, undefined, true);
	if (!(await canBindReserved())) {
		// Without the capability: an ordinary port, refused, with a hint.
		const r = await testShare(share, work);
		assert.equal(r.ok, false);
		assert.match(r.message, /not permitted.*CAP_NET_BIND_SERVICE/);
		return;
	}
	const r = await testShare(share, work);
	assert.equal(r.ok, true, r.message);
	assert.doesNotMatch(r.message, /ordinary port/);
	assert.ok(srv.ports.length > 0 && srv.ports.every((p) => p >= 665 && p <= 1023), String(srv.ports));
});

test("NFS: without a reserved port", async (t) => {
	const { work, srv, share } = await setup(t, undefined, true);
	process.env.LEDGER_NFS_RESERVED_PORT = "0";
	let r = await testShare(share, work);
	assert.equal(r.ok, false);
	assert.match(r.message, /not permitted.*allow non-root mounts on the NAS/);
	assert.ok(srv.ports.every((p) => p >= 1024));
	// A server that allows non-root mounts takes it, and the test says so.
	const other = await setup(t);
	process.env.LEDGER_NFS_RESERVED_PORT = "0";
	r = await testShare(other.share, other.work);
	assert.equal(r.ok, true, r.message);
	assert.match(r.message, /ordinary port.*non-root mounts/);
});
