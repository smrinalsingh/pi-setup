import assert from "node:assert/strict";
import { test } from "node:test";
import { displayToolPath, resolveToolPath } from "../../lib/remote-control/tool-paths.ts";

test("resolveToolPath matches pi's POSIX lexical write/edit resolution", () => {
	const cwd = "/tmp/work", home = "/home/owner";
	for (const [input, expected] of [
		["a.txt", "/tmp/work/a.txt"], ["@a.txt", "/tmp/work/a.txt"], ["@@a.txt", "/tmp/work/@a.txt"],
		["a/../b", "/tmp/work/b"], ["../outside", "/tmp/outside"], ["/tmp//a/../b", "/tmp/b"],
		["~", home], ["@~/a/../b", `${home}/b`], ["~someone/a", "/tmp/work/~someone/a"],
		["@file:///tmp/name%20with%20spaces", "/tmp/name with spaces"],
		["no\u202fnormal\u00a0space", "/tmp/work/no normal space"],
		[" keep spaces ", "/tmp/work/ keep spaces "], ["screen shot 8 AM.png", "/tmp/work/screen shot 8 AM.png"],
	] as const) assert.equal(resolveToolPath(input, cwd, home, "linux"), expected, input);
	for (const input of [null, "", "a\0b", "file:///a%2fb", "file://another-host/path"]) assert.equal(resolveToolPath(input, cwd, home, "linux"), undefined);
	assert.equal(resolveToolPath("a.txt", "relative-cwd", home, "linux"), undefined, "never fall back to the process cwd");
});

test("resolveToolPath matches pi's Windows shell paths, home rules, file URLs, and drive/UNC spellings", () => {
	const cwd = "C:\\work", home = "C:\\Users\\owner";
	for (const [input, expected] of [
		["a.txt", "C:\\work\\a.txt"], ["@../a.txt", "C:\\a.txt"], ["@~\\a.txt", `${home}\\a.txt`], ["~/a.txt", `${home}\\a.txt`],
		["@/mnt/d/files/a.txt", "D:\\files\\a.txt"], ["/cygdrive/D/files/../a.txt", "D:\\a.txt"], ["/d/a.txt", "D:\\a.txt"],
		["D:/a.txt", "D:\\a.txt"], ["file:///D:/a%20b.txt", "D:\\a b.txt"], ["file://server/share/a.txt", "\\\\server\\share\\a.txt"],
		["//server/share/a/../b.txt", "\\\\server\\share\\b.txt"],
	] as const) assert.equal(resolveToolPath(input, cwd, home, "win32"), expected, input);
});

test("displayToolPath shows a cwd-relative path or shortens a path inside home, with safe bounded text", () => {
	const home = "/home/owner", cwd = `${home}/work`;
	assert.equal(displayToolPath(`${cwd}/deep/a.txt`, cwd, home, "linux"), "deep/a.txt");
	assert.equal(displayToolPath(`${home}/work-other/b.txt`, cwd, home, "linux"), "~/work-other/b.txt");
	assert.equal(displayToolPath(`${home}-other/file`, cwd, home, "linux"), `${home}-other/file`);
	assert.equal(displayToolPath(`${cwd}/a\u200db\u2028c\u2029d\re\u007ff`, cwd, home, "linux"), "abcdef");
	assert.equal(displayToolPath(`${cwd}/${"🌿".repeat(1025)}`, cwd, home, "linux"), "🌿".repeat(1024));
	assert.equal(displayToolPath("C:\\Users\\owner\\file.txt", "D:\\work", "C:\\Users\\owner", "win32"), "~\\file.txt");
});
