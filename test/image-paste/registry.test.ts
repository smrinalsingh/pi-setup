import assert from "node:assert/strict";
import test from "node:test";
import { IMAGE_MARKER, ImageRegistry } from "../../lib/image-paste/registry.ts";

const red = { data: "cmVk", mimeType: "image/png" };
const blue = { data: "Ymx1ZQ==", mimeType: "image/jpeg" };
const green = { data: "Z3JlZW4=", mimeType: "image/gif" };

test("markers require a positive decimal number without leading zeros", () => {
	assert.ok(IMAGE_MARKER.test("[Image 1]"));
	for (const text of ["[Image 0]", "[Image 01]", "[Image -1]", "[Image 1.0]", "[image 1]", "[Image  1]"]) assert.ok(!IMAGE_MARKER.test(text));
});

test("resolve attaches unique issued images in marker order and ignores foreign markers", () => {
	const registry = new ImageRegistry();
	assert.deepEqual(registry.add([red, blue]), [1n, 2n]);
	assert.deepEqual(registry.resolve("[Image 9] [Image 2] [Image 01] [Image 1] [Image 2] [Image 9007199254740999999]"),
		{ images: [blue, red], missing: [] });
	assert.deepEqual(registry.resolve("recalled [Image 2]"), { images: [blue], missing: [] });
});

test("count eviction is LRU and numbers are never reused", () => {
	const registry = new ImageRegistry(2);
	assert.deepEqual(registry.add([red, blue]), [1n, 2n]);
	assert.deepEqual(registry.resolve("[Image 1]"), { images: [red], missing: [] });
	assert.deepEqual(registry.add([green]), [3n]);
	assert.deepEqual(registry.resolve("[Image 1] [Image 3]"), { images: [red, green], missing: [] });
	assert.deepEqual(registry.resolve("[Image 1] [Image 2] [Image 2]"), { images: [red], missing: [2n] });
});

test("base64 byte eviction and an unholdable batch never issue partial markers", () => {
	const registry = new ImageRegistry(20, 12);
	assert.deepEqual(registry.add([red, blue]), [1n, 2n]);
	assert.equal(registry.add([blue, green]), undefined);
	assert.deepEqual(registry.resolve("[Image 2] [Image 1]"), { images: [blue, red], missing: [] });
	assert.deepEqual(registry.add([green]), [3n]);
	assert.deepEqual(registry.resolve("[Image 2]"), { images: [], missing: [2n] });
	assert.deepEqual(registry.resolve("[Image 1] [Image 3]"), { images: [red, green], missing: [] });
});

test("a sent held image is promoted in the LRU even alongside an evicted marker", () => {
	const registry = new ImageRegistry(2);
	registry.add([red, blue]);
	registry.add([green]);
	assert.deepEqual(registry.resolve("[Image 2] [Image 1]"), { images: [blue], missing: [1n] });
	assert.deepEqual(registry.add([red]), [4n]);
	assert.deepEqual(registry.resolve("[Image 2] [Image 1] [Image 3]"), { images: [blue], missing: [1n, 3n] });
});
