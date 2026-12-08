import { oneLine } from "./output.ts";

export type Wake = "exit" | "lines" | "none";
export type State = "running" | "exited" | "killed" | "failed" | "lost";
export interface JobInfo {
	id: string;
	name: string;
	command: string;
	state: State;
	exit: number | string | null;
	wake: Wake;
	startedAt: number;
	endedAt: number | null;
	lastLine: string;
	pid?: number; // included in the list for a lost job; never used as a signalling handle
}
export interface StartOptions {
	command?: string;
	name?: string;
	cwd?: string;
	wake?: Wake;
	match?: string;
	timeout?: number;
}
export function startInfo(id: string, args: StartOptions, now: number): JobInfo {
	const { command, timeout, wake = "exit", match } = args;
	if (!command?.trim() || command.length > 20000 || command.includes("\0"))
		throw new Error("command must contain 1 to 20000 characters and no NUL");
	if ((args.name?.length ?? 0) > 40) throw new Error("name must be at most 40 characters");
	if (!["exit", "lines", "none"].includes(wake)) throw new Error("wake must be exit, lines or none");
	if (match !== undefined && wake !== "lines") throw new Error("match requires wake: lines");
	if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 1 || timeout > 86400))
		throw new Error("timeout must be 1 to 86400 seconds");
	return jobInfo(id, command, args.name, wake, now);
}
function jobInfo(id: string, command: string, name: string | undefined, wake: Wake, startedAt: number): JobInfo {
	return {
		id,
		name: oneLine(name ?? command.trim().split(/\s+/, 1)[0], 40).trim() || id,
		command: oneLine(command, 200),
		state: "running",
		exit: null,
		wake,
		startedAt,
		endedAt: null,
		lastLine: "",
	};
}
/** A foreground `bash` command handed over to the background: pi already runs it, so nothing is validated. */
export function adoptedInfo(id: string, command: string, wake: Wake, startedAt: number): JobInfo {
	return jobInfo(id, command, undefined, wake, startedAt);
}
export function finish(info: JobInfo, state: Exclude<State, "running">, exit: number | string, now: number) {
	if (info.state !== "running") return false;
	Object.assign(info, { state, exit, endedAt: now });
	return true;
}
export function orderJobs(jobs: JobInfo[]): JobInfo[] {
	return jobs.sort(
		(a, b) =>
			Number(b.state === "running") - Number(a.state === "running") ||
			b.startedAt - a.startedAt ||
			Number(b.id.slice(1)) - Number(a.id.slice(1)),
	);
}
export function statusText(jobs: JobInfo[]) {
	const running = jobs.filter((j) => j.state === "running");
	const n = running.length,
		m = running.filter((j) => j.wake === "lines").length;
	return n ? `${n} shell${n === 1 ? "" : "s"}${m ? ` · ${m} monitor${m === 1 ? "" : "s"}` : ""}` : undefined;
}
export function elapsed(job: JobInfo, now: number) {
	return `${Math.max(0, Math.round(((job.endedAt ?? now) - job.startedAt) / 1000))}s`;
}
export function lostAdvice(job: JobInfo, cwd: string) {
	const identify = job.pid
		? `Verify the command (original pid ${job.pid}) and its descendants in the process table.`
		: `The command's pid was not reported. Verify its command line (${job.command}) and working directory (${oneLine(cwd, 500)}) in the process table.`;
	return `${job.id} may still be running. shell_job cannot stop it. ${identify} Send kill -TERM to verified pids; recheck before using kill -KILL if needed.`;
}
export function outcome(job: JobInfo) {
	return job.exit === null ? job.state : `${job.state} (${job.exit})`;
}
export function rowText(job: JobInfo, now: number) {
	const pid = job.state === "lost" && job.pid ? ` · command pid ${job.pid}` : "";
	return `${job.id} ${job.name} · ${outcome(job)}${pid} · ${elapsed(job, now)}${job.lastLine ? ` · command output: ${job.lastLine}` : ""}`;
}
