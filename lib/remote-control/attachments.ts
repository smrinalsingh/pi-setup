// §30: the session inbox, upload transaction and native message references. No Pi imports.
import { createHash, randomBytes } from "node:crypto";
import { constants as C } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { extname, isAbsolute, join, resolve } from "node:path";
import { detectFileType, FILE_TYPE_SAMPLE, READ_MAX, readExactly, STORE_AGE, STORE_MAX, validFileChunk } from "./files.ts";

export const ATTACHMENT_CAP = "attachment_upload";
export const ATTACHMENT_MAX = 25 * 1024 * 1024;
export const ATTACHMENT_COUNT = 8;
export const ATTACHMENT_ROWS = 160;
export const ATTACHMENT_SEND_MAX = 7 * 1024 * 1024;
const STORED_FILES_MAX = 2048;
const MAX_UPLOAD_STARTS = 4096;
const IDLE_MS = 60_000;
const UPLOAD_MS = 15 * 60_000;
const STALE_MS = 20 * 60_000;
const NAME_BYTES = 160;
const ATTACHMENT_NAME_SOURCE = /[\p{L}\p{M}\p{N} ._()-]/u;
const BAD_PATH = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
const UPLOAD = /^u[0-9a-f]{32}$/;
const PARTIAL = /^\.u[0-9a-f]{32}\.partial$/;
const INBOX = "remote-control-inbox";
const OLD_AGENT = "Update pi-setup on this machine to attach other files.";
const SLASH = "Send attachments with a message, not a slash command.";
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

function bytePrefix(text: string, max: number) {
	let result = "", bytes = 0;
	for (const ch of text) {
		bytes += Buffer.byteLength(ch);
		if (bytes > max) break;
		result += ch;
	}
	return result;
}

export function attachmentName(raw: string, used = new Set<string>()): string {
	const trim = (s: string) => s.replace(/^[. ]+|[. ]+$/g, "");
	let clean = trim([...raw.normalize("NFC")].map(ch => ATTACHMENT_NAME_SOURCE.test(ch) ? ch : "_").join("")) || "file";
	if (RESERVED.test(clean)) clean = `_${clean}`;
	const extension = extname(clean);
	const ext = Buffer.byteLength(extension) <= 24 ? extension : "";
	const stem = ext ? clean.slice(0, -ext.length) : clean;
	for (let n = 1;; n++) {
		const tail = (n === 1 ? "" : ` (${n})`) + ext;
		let name = (trim(bytePrefix(stem, NAME_BYTES - Buffer.byteLength(tail))) || "file") + tail;
		if (RESERVED.test(name)) name = `_${trim(bytePrefix(name, NAME_BYTES - 1))}`;
		const key = name.toLowerCase();
		if (!used.has(key)) { used.add(key); return name; }
	}
}

export type AttachmentHeader = { id: string; name: string; type: string; size: number };
type Reference = { header: AttachmentHeader; path: string; scope: string; upload: string };
const LINE = /^Attached file: (\/[^\n]+\/remote-control-inbox\/([0-9a-f]{32})\/(u[0-9a-f]{32})\/([^/]+)) \(([a-z]+\/[a-z0-9+.-]+), (0|[1-9]\d{0,7}) bytes\)$/u;

export function projectAttachments(text: string, limit = ATTACHMENT_ROWS): { text: string; files: Reference[] } {
	const files = new Map<string, Reference>();
	const plain = text.split("\n").filter(line => {
		if (!line.startsWith("Attached file: ")) return true;
		const match = LINE.exec(line);
		if (!match) return true;
		const [, path, scope, upload, name, type, count] = match;
		const size = Number(count);
		if (size > ATTACHMENT_MAX || BAD_PATH.test(path) || attachmentName(name) !== name || resolve(path) !== path) return true;
		const id = `a${digest(path)}`;
		if (files.has(id)) return false;
		if (files.size === limit) return true;
		files.set(id, { header: { id, name, type, size }, path, scope, upload });
		return false;
	});
	return { text: files.size ? plain.join("\n").trimEnd() : text, files: [...files.values()] };
}

// This state belongs to the live Pi session, not its reconnecting hub socket.
export class AttachmentPins {
	private readonly dispatched = new Set<string>();
	private readonly running = new Set<string>();

	dispatching(text: string) { for (const ref of projectAttachments(text, Infinity).files) this.dispatched.add(ref.path); }
	refused(text: string) { for (const ref of projectAttachments(text, Infinity).files) this.dispatched.delete(ref.path); }
	queued(text: string) { this.refused(text); } // the native waiting message now supplies the pin
	delivered(text: string) {
		for (const ref of projectAttachments(text, Infinity).files) {
			this.dispatched.delete(ref.path);
			this.running.add(ref.path);
		}
	}
	settled() { this.running.clear(); }
	paths(waiting: string[]) {
		const pins = new Set([...this.dispatched, ...this.running]);
		for (const text of waiting) for (const ref of projectAttachments(text, Infinity).files) pins.add(ref.path);
		return pins;
	}
}

export function supportsAttachments(agentDir: string, platform = process.platform): boolean {
	return platform !== "win32" && !!C.O_DIRECTORY && !!C.O_NOFOLLOW && !!C.O_NONBLOCK &&
		isAbsolute(agentDir) && !BAD_PATH.test(agentDir);
}

const pinned = (fd: FileHandle) => join(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd", String(fd.fd));
async function privateDir(path: string, create = false) {
	if (create) await mkdir(path, { mode: 0o700 }).catch(err => { if (err.code !== "EEXIST") throw err; });
	const fd = await open(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
	try {
		if ((await fd.stat()).uid !== process.geteuid?.()) throw Object.assign(new Error("Foreign inbox directory"), { code: "EACCES" });
		if (create) await fd.chmod(0o700);
		return fd;
	} catch (error) { await fd.close(); throw error; }
}

function invalid(): never { throw new Error("bad_request"); }
function safeError(error: unknown): never {
	if (error instanceof Error && "code" in error) throw new Error("Could not save files in this session's inbox.");
	throw error;
}

type Admission = "pending" | "admitted" | "not_admitted";
const RELOADING_RECEIPTS = Symbol.for("pi-setup.remote-control.attachment-receipts.v1");
const reloadState = globalThis as typeof globalThis & { [RELOADING_RECEIPTS]?: { sessionId: string; receipts: AttachmentReceipts } };

/** Receipts belong to a Pi session, not its reconnecting socket or its disk retention. */
export class AttachmentReceipts {
	readonly epoch = randomBytes(16).toString("hex");
	private readonly admissions = new Map<string, Admission>();
	private readonly digests = new Map<string, string>();

	static forSession(sessionId: string, reloaded: boolean) {
		const carry = reloadState[RELOADING_RECEIPTS];
		delete reloadState[RELOADING_RECEIPTS];
		return reloaded && carry?.sessionId === sessionId ? carry.receipts : new AttachmentReceipts();
	}

	preserveForReload(sessionId: string) {
		reloadState[RELOADING_RECEIPTS] = { sessionId, receipts: this };
	}

	status(id: unknown, epoch: unknown) {
		return typeof id === "string" && epoch === this.epoch ? this.admissions.get(id) ?? "unavailable" : "unavailable";
	}

	answer(id: unknown, epoch: unknown) {
		const state = this.status(id, epoch);
		const digest = state === "admitted" && this.digests.get(id as string);
		return { state, ...(digest && { digest }) };
	}

	begin(id: string, epoch: unknown) {
		if (epoch !== undefined) {
			const state = this.status(id, epoch);
			if (state === "admitted") return false;
			if (state !== "not_admitted") invalid();
		} else {
			if (this.admissions.has(id)) invalid();
			if (this.admissions.size >= MAX_UPLOAD_STARTS) throw new Error("This Pi session has reached its attachment upload limit. Open a new session to attach more files.");
		}
		this.admissions.set(id, "pending");
		return true;
	}

	finish(id: string, admitted: boolean, digest?: string) {
		if (this.admissions.get(id) !== "pending") return;
		this.admissions.set(id, admitted ? "admitted" : "not_admitted");
		if (admitted && digest) this.digests.set(id, digest);
	}
}

type Incoming = { name: string; size: number; type: string };
type Batch = {
	id: string; temporary: string; files: Incoming[]; index: number; offset: number;
	session: FileHandle; directory: FileHandle; started: number; timer?: ReturnType<typeof setTimeout>;
	busy: boolean; cancelled: boolean; published: boolean;
};

export class AttachmentInbox {
	private active?: Batch;
	private starting?: { id: string; cancelled: boolean };
	private closed = false;
	private readonly scope: string;
	private readonly location: string;

	private readonly agentDir: string;
	private readonly now: () => number;

	private readonly pins: () => ReadonlySet<string>;
	private readonly receipts: AttachmentReceipts;

	constructor(agentDir: string, sessionId: string, now: () => number = Date.now, pins: AttachmentInbox["pins"] = () => new Set(), receipts = new AttachmentReceipts()) {
		this.agentDir = agentDir;
		this.now = now;
		this.pins = pins;
		this.receipts = receipts;
		this.scope = digest(sessionId);
		this.location = join(resolve(agentDir), INBOX, this.scope);
	}

	close() {
		this.closed = true;
		if (this.active) void this.cancel(this.active.id).catch(() => {});
	}

	async begin(id: unknown, manifest: unknown, epoch?: unknown) {
		if (!supportsAttachments(this.agentDir) || this.closed) throw new Error(OLD_AGENT);
		if (typeof id !== "string" || !UPLOAD.test(id)) invalid();
		if (epoch === undefined && this.receipts.status(id, this.receipts.epoch) !== "unavailable") {
			await this.cancel(id);
			return invalid();
		}
		if (this.active || this.starting) throw new Error("An attachment upload is already in progress.");
		if (!Array.isArray(manifest) || !manifest.length) invalid();
		if (manifest.length > ATTACHMENT_COUNT) throw new Error("Attach at most 8 files per message.");
		const names = new Set<string>();
		const files: Incoming[] = manifest.map(f => {
			if (!f || typeof f.name !== "string" || !f.name || f.name.length > 4096 ||
				!Number.isSafeInteger(f.size) || f.size < 0) return invalid();
			if (f.size > ATTACHMENT_MAX) throw new Error("Each attachment must be at most 25 MiB.");
			return { name: attachmentName(f.name, names), size: f.size, type: "text/plain" };
		});
		if (!this.receipts.begin(id, epoch)) {
			const { digest } = this.receipts.answer(id, epoch);
			return { receipt: this.receipts.epoch, admitted: true, ...(digest && { digest }) };
		}
		const starting = this.starting = { id, cancelled: false };
		const temporary = `.${id}.partial`;
		let session: FileHandle | undefined, directory: FileHandle | undefined, made = false;
		try {
			session = await this.openSession(true);
			const root = pinned(session);
			await this.sweepPartial(root);
			if (await lstat(join(root, id)).catch(err => { if (err.code !== "ENOENT") throw err; })) invalid();
			await mkdir(join(root, temporary), { mode: 0o700 });
			made = true;
			directory = await privateDir(join(root, temporary));
			for (const file of files) {
				const fd = await open(join(pinned(directory), file.name), "wx", 0o600);
				try { await fd.chmod(0o600); } finally { await fd.close(); }
			}
			if (this.closed || starting.cancelled) throw new Error("Attachment upload cancelled.");
			const batch: Batch = { id, temporary, files, index: 0, offset: 0, session, directory,
				started: this.now(), busy: false, cancelled: false, published: false };
			this.skipEmpty(batch);
			this.active = batch;
			this.refresh(batch);
			return { receipt: this.receipts.epoch };
		} catch (error) {
			try {
				await directory?.close();
				if (made && session) await rm(join(pinned(session), temporary), { recursive: true, force: true });
			} finally {
				try { await session?.close(); } finally { this.receipts.finish(id, false); }
			}
			safeError(error);
		} finally { this.starting = undefined; }
	}

	async chunk(id: unknown, index: unknown, offset: unknown, encoded: unknown) {
		return this.step(id, async batch => {
			const file = batch.files[batch.index];
			if (!file || index !== batch.index || offset !== batch.offset || typeof encoded !== "string" ||
				!encoded || encoded.length > 4 * Math.ceil(READ_MAX / 3)) return invalid();
			const data = Buffer.from(encoded, "base64");
			if (!data.length || data.length > READ_MAX || data.length > file.size - batch.offset || data.toString("base64") !== encoded) return invalid();
			const fd = await open(join(pinned(batch.directory), file.name), C.O_WRONLY | C.O_APPEND | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY);
			try {
				const s = await fd.stat();
				if (!s.isFile() || s.nlink !== 1 || s.size !== batch.offset) invalid();
				await fd.writeFile(data);
			} finally { await fd.close(); }
			batch.offset += data.length;
			if (batch.offset === file.size) { batch.index++; batch.offset = 0; this.skipEmpty(batch); }
		});
	}

	async send(id: unknown, cmd: any, dispatch: (text: string, check: () => void) => Promise<unknown>) {
		return this.step(id, async batch => {
			if (batch.index !== batch.files.length || typeof cmd.text !== "string" || cmd.text.length > 100_000 || !Array.isArray(cmd.images) ||
				Buffer.byteLength(JSON.stringify(cmd)) > ATTACHMENT_SEND_MAX ||
				(cmd.digest !== undefined && (typeof cmd.digest !== "string" || !/^[0-9a-f]{64}$/.test(cmd.digest))) ||
				(cmd.mode !== undefined && cmd.mode !== "steer" && cmd.mode !== "followUp")) return invalid();
			if (cmd.text.trimStart().startsWith("/")) throw new Error(SLASH);
			for (const file of batch.files) {
				const fd = await open(join(pinned(batch.directory), file.name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY);
				try {
					const stat = await fd.stat();
					if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.size) return invalid();
					const sample = Buffer.alloc(Math.min(file.size, FILE_TYPE_SAMPLE + 3));
					await readExactly(fd, sample, 0);
					const brand = sample.toString("ascii", 8, 12);
					// §15 treats other ISO base media as video; the stock viewer cannot play these still-image brands.
					file.type = sample.toString("ascii", 4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|mif1|msf1|avif|avis)$/.test(brand)
						? "application/octet-stream" : detectFileType(sample, file.name, file.size);
				} finally { await fd.close(); }
			}
			const text = [cmd.text, ...batch.files.map(f =>
				`Attached file: ${join(this.location, batch.id, f.name)} (${f.type}, ${f.size} bytes)`)].filter(Boolean).join("\n");
			await this.makeRoom(pinned(batch.session), batch.files);
			this.check(batch);
			await rename(join(pinned(batch.session), batch.temporary), join(pinned(batch.session), batch.id));
			batch.published = true;
			await dispatch(text, () => this.check(batch));
			this.receipts.finish(batch.id, true, cmd.digest);
		}, true);
	}

	async cancel(id: unknown) {
		if (this.starting?.id === id && this.starting) this.starting.cancelled = true;
		const batch = this.active;
		if (batch?.id !== id || !batch) return;
		batch.cancelled = true;
		if (!batch.busy) await this.finish(batch, false);
	}

	private async step(id: unknown, work: (batch: Batch) => Promise<void>, send = false) {
		const batch = this.active;
		if (!batch || batch.id !== id) return invalid();
		if (batch.busy) { batch.cancelled = true; return invalid(); }
		batch.busy = true;
		try {
			this.check(batch);
			await work(batch);
			// Once dispatch committed, a descriptor-close error must not report a refusal.
			if (send) await this.finish(batch, true).catch(() => {});
			else { this.check(batch); this.refresh(batch); }
		} catch (error) {
			if (this.active === batch) await this.finish(batch, false);
			safeError(error);
		} finally { batch.busy = false; }
	}

	private check(batch: Batch) {
		if (batch.cancelled || this.closed || this.now() - batch.started >= UPLOAD_MS) throw new Error("Attachment upload expired. Try again.");
	}

	private refresh(batch: Batch) {
		clearTimeout(batch.timer);
		batch.timer = setTimeout(() => void this.cancel(batch.id).catch(() => {}), Math.min(IDLE_MS, UPLOAD_MS - (this.now() - batch.started)));
		batch.timer.unref();
	}

	private async finish(batch: Batch, keep: boolean) {
		clearTimeout(batch.timer);
		batch.busy = true;
		try {
			await batch.directory.close();
			if (!keep) await rm(join(pinned(batch.session), batch.published ? batch.id : batch.temporary), { recursive: true, force: true });
		} finally {
			try { await batch.session.close(); } finally {
				this.receipts.finish(batch.id, keep);
				if (this.active === batch) this.active = undefined;
			 }
		}
	}

	private skipEmpty(batch: Batch) { while (batch.files[batch.index]?.size === 0) batch.index++; }

	private async openSession(create: boolean) {
		const store = await privateDir(join(this.agentDir, INBOX), create);
		try { return await privateDir(join(pinned(store), this.scope), create); } finally { await store.close(); }
	}

	private async sweepPartial(root: string) {
		for (const name of await readdir(root)) {
			if (!PARTIAL.test(name)) continue;
			const path = join(root, name), stat = await lstat(path).catch(() => undefined);
			if (stat?.isDirectory() && this.now() - stat.mtimeMs > STALE_MS) await rm(path, { recursive: true, force: true });
		}
	}

	private async makeRoom(root: string, incoming: Incoming[]) {
		const copies: { dir: string; name: string; size: number; used: number }[] = [];
		for (const dir of await readdir(root)) {
			if (!UPLOAD.test(dir)) continue;
			const fd = await privateDir(join(root, dir)).catch(() => {
				throw new Error("Pi cannot inspect a saved attachment batch. Repair its ownership or remove the batch on this machine before sending more files.");
			});
			try {
				for (const name of await readdir(pinned(fd))) {
					const stat = await lstat(join(pinned(fd), name));
					if (stat.isFile()) copies.push({ dir, name, size: stat.size, used: stat.mtimeMs });
				}
			} finally { await fd.close(); }
		}
		const incomingBytes = incoming.reduce((sum, file) => sum + file.size, 0);
		let bytes = incomingBytes + copies.reduce((sum, copy) => sum + copy.size, 0);
		let count = incoming.length + copies.length;
		const pathOf = (copy: typeof copies[number]) => join(this.location, copy.dir, copy.name);
		const pins = this.pins();
		const held = copies.filter(copy => pins.has(pathOf(copy)));
		const full = () => new Error("The session inbox is full of files still in use. Wait for Pi to finish before sending more attachments.");
		if (held.length + incoming.length > STORED_FILES_MAX || held.reduce((sum, c) => sum + c.size, incomingBytes) > STORE_MAX) throw full();
		copies.sort((a, b) => a.used - b.used);
		for (const copy of copies) {
			if (pins.has(pathOf(copy)) || (copy.used >= this.now() - STORE_AGE && bytes <= STORE_MAX && count <= STORED_FILES_MAX)) continue;
			const path = join(root, copy.dir), fd = await privateDir(path);
			try {
				if (this.pins().has(pathOf(copy))) continue;
				await unlink(join(pinned(fd), copy.name));
			} finally { await fd.close(); }
			await rmdir(path).catch(() => {});
			bytes -= copy.size;
			count--;
		}
		if (bytes > STORE_MAX || count > STORED_FILES_MAX) throw full();
	}

	async read(ref: Reference, offset: unknown, length: unknown): Promise<{ b64: string }> {
		const { header, upload, scope, path } = ref;
		if (!(header.size === 0 && offset === 0 && length === 0) &&
			(!validFileChunk(offset, length) || Number(offset) > header.size - Number(length))) return invalid();
		if (this.closed || scope !== this.scope || path !== join(this.location, upload, header.name)) throw new Error("gone");
		try {
			const session = await this.openSession(false);
			try {
				const dir = await privateDir(join(pinned(session), upload));
				try {
					const file = join(pinned(dir), header.name);
					if (!(await lstat(file)).isFile()) throw new Error("gone");
					const fd = await open(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY);
					try {
						const s = await fd.stat();
						if (!s.isFile() || s.nlink !== 1 || s.size !== header.size) throw new Error("gone");
						const bytes = Buffer.alloc(Number(length));
						await readExactly(fd, bytes, Number(offset));
						if ((await fd.stat()).size !== header.size || this.closed) throw new Error("gone");
						await fd.utimes(new Date(), new Date());
						return { b64: bytes.toString("base64") };
					} finally { await fd.close(); }
				} finally { await dir.close(); }
			} finally { await session.close(); }
		} catch { throw new Error("gone"); }
	}
}

/** As for §17, project only retained user items and serve only ids still present on the branch. */
export class MessageAttachments {
	private announced = new Map<string, { entry: string; ref: Reference }>();
	private readonly inbox: AttachmentInbox;
	private readonly branch: () => any[];

	constructor(inbox: AttachmentInbox, branch: () => any[]) {
		this.inbox = inbox;
		this.branch = branch;
	}

	project(item: { id: string; k: string; text?: any; attachments?: AttachmentHeader[]; attachmentTextFallback?: true }) {
		if (item.k !== "user" || typeof item.text !== "string") return [];
		const { text, files } = projectAttachments(item.text);
		if (files.length) {
			item.text = text;
			item.attachments = files.map(f => f.header);
			if (!text) {
				item.text = `Attached ${files.length} ${files.length === 1 ? "file" : "files"}`;
				item.attachmentTextFallback = true;
			}
		}
		return files;
	}

	announce(entry: string, files: Reference[]) {
		for (const ref of files) this.announced.set(ref.header.id, { entry, ref });
	}

	clear() { this.announced.clear(); }

	async read(cmd: any) {
		const binding = this.announced.get(cmd.file);
		const onBranch = () => binding && this.branch().some(e => e.id === binding.entry && e.message?.role === "user");
		if (!binding || !onBranch()) throw new Error("gone");
		const data = await this.inbox.read(binding.ref, cmd.offset, cmd.length);
		if (!onBranch()) throw new Error("gone");
		return data;
	}
}
