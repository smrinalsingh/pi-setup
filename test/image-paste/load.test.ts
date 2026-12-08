import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadImageBytes, loadImageFile, MAX_IMAGE_BYTES } from "../../lib/image-paste/load.ts";
import { solidBmp, solidPng } from "./fixtures.ts";

// Small generated two-by-two rasters in three encodings, embedded to avoid a test codec dependency.
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCNAHFcf//Z", "base64");
const gif = Buffer.from("R0lGODdhAgACAIEAAN8RCQAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7", "base64");
const webp = Buffer.from("UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ql//KVeCxu5n/8ZU+MqfGVP+PIAAAA=", "base64");

for (const [mimeType, bytes] of [["image/png", solidPng()], ["image/jpeg", jpeg], ["image/gif", gif], ["image/webp", webp]] as const) {
	test(`loadImageBytes and loadImageFile sniff ${mimeType} from bytes, not file suffix`, async t => {
		const root = await mkdtemp(join(tmpdir(), "image-paste-load-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const file = join(root, "mismatched.bmp");
		await writeFile(file, bytes);
		const expected = { kind: "image", image: { mimeType, data: bytes.toString("base64") } };
		assert.deepEqual(await loadImageFile(file), expected);
		assert.deepEqual(await loadImageBytes(bytes), expected);
	});
}

test("loadImageBytes and loadImageFile convert a real BMP into PNG in memory", async t => {
	const root = await mkdtemp(join(tmpdir(), "image-paste-load-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const file = join(root, "real.bmp"), bytes = solidBmp();
	await writeFile(file, bytes);
	const result = await loadImageBytes(bytes);
	assert.deepEqual(await loadImageFile(file), result);
	assert.equal(result.kind, "image");
	if (result.kind !== "image") assert.fail();
	assert.equal(result.image.mimeType, "image/png");
	assert.equal(Buffer.from(result.image.data, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});

test("loadImageFile refuses a fake image, a directory, a missing file, and an oversized regular file", async t => {
	const root = await mkdtemp(join(tmpdir(), "image-paste-load-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const file = join(root, "fake.png");
	await writeFile(file, "a text file with an image suffix");
	assert.deepEqual(await loadImageFile(file), { kind: "invalid" });
	assert.deepEqual(await loadImageFile(root), { kind: "invalid" });
	assert.deepEqual(await loadImageFile(join(root, "missing.png")), { kind: "invalid" });
	await truncate(file, MAX_IMAGE_BYTES + 1);
	assert.deepEqual(await loadImageFile(file), { kind: "too-large" });
});

test("loadImageFile does not follow a final symlink", { skip: process.platform === "win32" }, async t => {
	const root = await mkdtemp(join(tmpdir(), "image-paste-load-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const file = join(root, "real.png"), link = join(root, "link.png");
	await writeFile(file, solidPng());
	await symlink(file, link);
	assert.deepEqual(await loadImageFile(link), { kind: "invalid" });
});

test("loadImageFile treats a local directory link as local but still checks the leaf", { skip: process.platform === "win32" }, async t => {
	const root = await mkdtemp(join(tmpdir(), "image-paste-load-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const dir = join(root, "local"), link = join(root, "link");
	await mkdir(dir);
	const bytes = solidPng();
	await writeFile(join(dir, "red.png"), bytes);
	await symlink(dir, link);
	assert.deepEqual(await loadImageFile(join(link, "red.png")),
		{ kind: "image", image: { data: bytes.toString("base64"), mimeType: "image/png" } });
});

test("loadImageBytes caps raw bytes and refuses fake PNG and BMP headers", async () => {
	assert.deepEqual(await loadImageBytes(new Uint8Array(MAX_IMAGE_BYTES + 1)), { kind: "too-large" });
	assert.deepEqual(await loadImageBytes(solidPng().subarray(0, 24)), { kind: "incomplete" });
	assert.deepEqual(await loadImageBytes(Buffer.from("BMthis is text not a bitmap file")), { kind: "invalid" });
});

test("loadImageBytes rejects PNG with a missing or partial IEND chunk", async () => {
	const png = solidPng();
	for (const removed of [1, 4, 12, png.length - 41]) {
		assert.deepEqual(await loadImageBytes(png.subarray(0, -removed)), { kind: "incomplete" });
	}
});

test("loadImageBytes rejects oversized and zero dimensions in image headers before decoding", async () => {
	const png = solidPng(), bmp = solidBmp();
	png.writeUInt32BE(0, 16);
	bmp.writeInt32LE(10_000, 18);
	bmp.writeInt32LE(-5_001, 22);
	assert.deepEqual(await loadImageBytes(png), { kind: "too-many-pixels" });
	assert.deepEqual(await loadImageBytes(bmp), { kind: "too-many-pixels" });
});

test("loadImageBytes bounds JPEG frame, GIF screen and frame, and WebP bitstream dimensions", async () => {
	const jpegLarge = Buffer.from(jpeg), gifLarge = Buffer.from(gif), gifLargeFrame = Buffer.from(gif), webpLarge = Buffer.from(webp);
	const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
	jpegLarge.writeUInt16BE(10_000, sof + 5);
	jpegLarge.writeUInt16BE(10_000, sof + 7);
	gifLarge.writeUInt16LE(0, 6);
	const frame = gif.indexOf(0x2c, 13);
	gifLargeFrame.writeUInt16LE(10_000, frame + 5);
	gifLargeFrame.writeUInt16LE(10_000, frame + 7);
	webpLarge.writeUInt16LE(10_000, 26);
	webpLarge.writeUInt16LE(10_000, 28);
	for (const bytes of [jpegLarge, gifLarge, gifLargeFrame, webpLarge]) {
		assert.deepEqual(await loadImageBytes(bytes), { kind: "too-many-pixels" });
	}
});
