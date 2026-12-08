import assert from "node:assert/strict";
import test from "node:test";
import { localPath, parseImagePaths, type PathContext } from "../../lib/image-paste/paths.ts";

const posix: PathContext = { cwd: "/work", home: "/home/pi", windows: false };
const windows: PathContext = { cwd: "C:\\work", home: "C:\\Users\\pi", windows: true };

const accepted = [
	[posix, "/tmp/Picture.PNG", ["/tmp/Picture.PNG"]],
	[posix, "~/picture.jpg", ["/home/pi/picture.jpg"]],
	[posix, "./a/../picture.jpeg", ["/work/picture.jpeg"]],
	[posix, `'a b.webp' "c d.gif"`, ["/work/a b.webp", "/work/c d.gif"]],
	[posix, String.raw`a\ b.bmp a\(2\).png`, ["/work/a b.bmp", "/work/a(2).png"]],
	[posix, String.raw`'/tmp/pi'\''s screenshot.png' `, ["/tmp/pi's screenshot.png"]],
	[posix, "/tmp/a.png\n\nb.jpeg\r\n", ["/tmp/a.png", "/work/b.jpeg"]],
	[posix, "file:///tmp/a%20b.png\nfile://LOCALHOST/tmp/c.jpg", ["/tmp/a b.png", "/tmp/c.jpg"]],
	[windows, String.raw`C:\work\picture.PNG`, [String.raw`C:\work\picture.PNG`]],
	[windows, String.raw`C:\Users\pi\My Pictures\a b.jpg`, [String.raw`C:\Users\pi\My Pictures\a b.jpg`]],
	[windows, String.raw`~\picture.jpeg`, [String.raw`C:\Users\pi\picture.jpeg`]],
	[windows, "~/picture.gif", [String.raw`C:\Users\pi\picture.gif`]],
	[windows, String.raw`assets\picture.webp`, [String.raw`C:\work\assets\picture.webp`]],
	[windows, String.raw`"C:\a b.png" 'D:\c d.bmp'`, [String.raw`C:\a b.png`, String.raw`D:\c d.bmp`]],
	[windows, "file:///C:/a%20b.png\r\nfile://localhost/D:/c.jpg", [String.raw`C:\a b.png`, String.raw`D:\c.jpg`]],
] as const;
for (const [context, text, expected] of accepted) {
	test(`${context.windows ? "Windows" : "POSIX"} accepts ${JSON.stringify(text)}`, () => {
		assert.deepEqual(parseImagePaths(text, context), expected);
	});
}

for (const text of [
	String.raw`\\host\share\x.png`, String.raw`"\\host\share\x.png"`, "//host/share/x.png", "file:////host/share/x.png",
	"file://host/share/x.png", "file://127.0.0.1/share/x.png", "file://me@localhost/share/x.png",
	"file://localhost:80/a.png", "file:///tmp%2Fa.png", "file:///tmp/a%00.png", "https://example.com/a.png",
	"*.png", "files/{a,b}.png", "files/[ab].png", "test?.png", "$DIR/a.png", "${HOME}/a.png",
	"please look at /tmp/a.png", "a.png b.png", "a.png\nhello.txt", "folder", "a.txt", "'open.png",
	"a\x00b.png", "one\ttwo.png", "a\rb.png", "a\x1b[27~.png", "a\x85b.png", "x".repeat(32_769) + ".png",
	Array.from({ length: 9 }, (_, i) => `${i}.png`).join("\n"),
]) {
	test(`refuses ${JSON.stringify(text.slice(0, 48))} without producing a path`, () => {
		assert.equal(parseImagePaths(text, posix), undefined);
		assert.equal(parseImagePaths(text, windows), undefined);
	});
}

test("Windows refuses devices, alternate streams, drive-relative paths and network bases", () => {
	for (const text of [String.raw`\\?\C:\a.png`, String.raw`\\.\C:\a.png`, String.raw`C:\a:alternate.png`,
		String.raw`%HOME%\a.png`, "C:a.png", String.raw`C:\NUL.png`, String.raw`C:\CON .png`,
		String.raw`C:\COM¹.png`, String.raw`C:\dir.\a.png`, "file:///C:/%5c%5chost/a.png",
		String.raw`C:\a.png D:\b.png`]) assert.equal(parseImagePaths(text, windows), undefined, text);
	assert.equal(parseImagePaths("a.png", { ...windows, cwd: String.raw`\\host\share` }), undefined);
	assert.equal(parseImagePaths("~/a.png", { ...windows, home: String.raw`\\host\share` }), undefined);
});

test("non-image local file references can be normalized for clipboard path text", () => {
	assert.equal(localPath("file://localhost/tmp/text%20file.txt", posix), "/tmp/text file.txt");
	assert.equal(localPath("file://host/tmp/text.txt", posix), undefined);
});

test("parseImagePaths rejects 32 KiB adversarial paste suffixes and line interiors in under 5 ms", () => {
	const inputs = ["x" + " ".repeat(32_767), "x" + " ".repeat(32_760) + "y\nz.png"];
	for (const input of inputs) {
		assert.equal(input.length, 32_768);
		const start = performance.now();
		assert.equal(parseImagePaths(input, posix), undefined);
		const ms = performance.now() - start;
		assert.ok(ms < 5, `32 KiB paste classification took ${ms.toFixed(2)} ms`);
	}
});

test("localPath does not normalize an overlong clipboard URI-list entry", () => {
	assert.equal(localPath(`file:///tmp/${"x".repeat(32_768)}.png`, posix), undefined);
});
