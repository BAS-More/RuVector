import { describe, expect, it, beforeEach } from "vitest";
import { Readable, Writable } from "node:stream";
import { RvfGridFSBucket, initRvfStore } from "../rvf";
import { randomUUID } from "crypto";

beforeEach(() => {
	initRvfStore("");
});

function waitFinish(stream: Writable): Promise<void> {
	return new Promise((resolve, reject) => {
		stream.once("finish", () => resolve());
		stream.once("error", reject);
	});
}

function readAll(stream: Readable): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		stream.on("data", (chunk) => chunks.push(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(Buffer.concat(chunks)));
	});
}

describe("RvfGridFSBucket mongo compatibility", () => {
	it("openUploadStream returns a node Writable with an id that emits finish", async () => {
		const bucket = new RvfGridFSBucket();
		const upload = bucket.openUploadStream(`f-${randomUUID()}`);
		expect(upload).toBeInstanceOf(Writable);
		expect(upload.id).toBeDefined();
		const done = waitFinish(upload);
		upload.write(Buffer.from("abc"));
		upload.end();
		await done;
	});

	it("concatenates raw bytes across multiple chunks of mixed types", async () => {
		const bucket = new RvfGridFSBucket();
		const upload = bucket.openUploadStream(`f-${randomUUID()}`);
		const done = waitFinish(upload);
		// "a" alone would base64-encode to "YQ==" — per-chunk base64 joining corrupts this
		upload.write(Buffer.from("a"));
		upload.write(new Uint8Array([0x62]));
		upload.write(new Uint8Array([0x63]).buffer as unknown as Buffer);
		upload.write("d");
		upload.end();
		await done;

		const out = await readAll(bucket.openDownloadStream(upload.id));
		expect(out.toString("utf8")).toBe("abcd");
	});

	it("stores the exact bytes when an ArrayBuffer is written as a Buffer (uploadFile path)", async () => {
		const bucket = new RvfGridFSBucket();
		const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
		const upload = bucket.openUploadStream(`f-${randomUUID()}`, {
			metadata: { conversation: "c1", mime: "application/octet-stream" },
		});
		upload.write(bytes.buffer as unknown as Buffer);
		upload.end();
		await new Promise<void>((resolve, reject) => {
			upload.once("finish", () => resolve());
			upload.once("error", reject);
		});

		const out = await readAll(bucket.openDownloadStream(upload.id));
		expect([...out]).toEqual([...bytes]);
	});

	it("openDownloadStream returns a node Readable that supports on/once/pipe", async () => {
		const bucket = new RvfGridFSBucket();
		const src = bucket.openUploadStream(`f-${randomUUID()}`);
		src.end(Buffer.from("piped content"));
		await waitFinish(src);

		const download = bucket.openDownloadStream(src.id);
		expect(download).toBeInstanceOf(Readable);
		const dest = bucket.openUploadStream(`copy-${randomUUID()}`);
		await new Promise<void>((resolve, reject) => {
			download
				.on("error", reject)
				.pipe(dest)
				.on("error", reject)
				.on("finish", () => resolve());
		});
		const copied = await readAll(bucket.openDownloadStream(dest.id));
		expect(copied.toString()).toBe("piped content");
	});

	it("openDownloadStream emits error for a missing file", async () => {
		const bucket = new RvfGridFSBucket();
		const download = bucket.openDownloadStream("does-not-exist");
		await expect(readAll(download)).rejects.toThrow("File not found");
	});

	it("find() is synchronous and returns a cursor with next/toArray/async iterator", async () => {
		const bucket = new RvfGridFSBucket();
		const prefix = randomUUID();
		for (const n of ["one", "two"]) {
			const up = bucket.openUploadStream(`${prefix}-${n}`, { metadata: { conversation: prefix } });
			up.end(Buffer.from(n));
			await waitFinish(up);
		}

		const cursor = bucket.find({ filename: `${prefix}-one` });
		expect(cursor).not.toBeInstanceOf(Promise);
		const first = await cursor.next();
		expect(first?.filename).toBe(`${prefix}-one`);
		expect(first?.metadata?.conversation).toBe(prefix);
		expect(first).not.toHaveProperty("data");
		expect(await cursor.next()).toBeNull();

		const all = await bucket.find({ filename: { $regex: `^${prefix}-` } }).toArray();
		expect(all.map((f) => f.filename).sort()).toEqual([`${prefix}-one`, `${prefix}-two`]);

		const iterated: string[] = [];
		for await (const f of bucket.find({ filename: { $regex: `^${prefix}-` } })) {
			iterated.push(f.filename);
		}
		expect(iterated.sort()).toEqual([`${prefix}-one`, `${prefix}-two`]);
	});

	it("records byte length of the stored file", async () => {
		const bucket = new RvfGridFSBucket();
		const name = `len-${randomUUID()}`;
		const up = bucket.openUploadStream(name);
		up.end(Buffer.from([1, 2, 3, 4, 5]));
		await waitFinish(up);
		const file = await bucket.find({ filename: name }).next();
		expect(file?.length).toBe(5);
	});
});
