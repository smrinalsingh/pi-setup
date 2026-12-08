# Shells: background commands and monitors a session owns

Pi's `bash` tool runs a command and waits for it. When the model wants something to keep running (a dev
server, a long build, a watcher) it falls back on `&` or `nohup`, and the process leaves pi's knowledge:
nothing shows it, the model cannot read its output later, and nothing stops it. This extension gives a
session background commands it owns: started through a tool, shown under the prompt, readable, stoppable,
and able to wake the model when they finish or print something.

This file is the contract. If code and this file disagree, fix one of them in the same change.
Facts about pi and Claude Code that it rests on are in `~/projects/pi-remote-dev/research/shells.md`.

## 1. Goals and non-goals

Goals
- The model starts a command in the background and gets control back at once.
- The session owns it: it is listed, its output can be read, it can be stopped, and it ends with the session.
- The model is woken when it exits, or (a monitor) when it prints, without polling.
- The owner sees at a glance that something is running, and can look and stop it himself.
- Quiet: one short indicator, on the row that already shows running agents. No second line, no banner.

Non-goals (v1)
- Catching `&` and `nohup` inside a `bash` command. They keep working as before.
- Shells that outlive the session or pi. A command that must outlive pi belongs in `systemd-run` or `tmux`.
- Stdin, a terminal (pty) or interactive programs.
- Shells inside subagent children or print mode.
- Showing or stopping shells from Pi Remote. The registry is built so the `remote-control` extension can
  read it later (§8), but nothing is sent to the hub yet.

## 2. Files

- `extensions/shells.ts`: the extension entry, wiring only.
- `lib/shells/bash.ts`: the `bash` override and the wrapper around pi's local shell operations (§10).
  It imports pi; `lib/shells/focus.ts` is the pure check that decides whether Ctrl+B is taken.
- `lib/shells/*.ts`: the logic. Pure modules (no pi imports) wherever possible so `node --test` runs them:
  the job state machine, the output buffer and cursor, line splitting and sanitising, the wake batcher and
  its limits, the texts sent to the model, the list ordering and row text.
- `test/shells/`: unit tests and an end-to-end script with a real pi.
- No runtime npm dependencies.

## 3. The tool: `shell_job`

One tool with an `action`. Its description tells the model when to use it instead of `bash` (anything that
should keep running, or that it would otherwise wait on or poll) and that it will be told when the job
ends, so it should not sleep or poll.

| `action` | Parameters | Result |
|---|---|---|
| `start` | `command` (required, ≤ 20 000 chars), `name` (≤ 40, defaults to the command's first word), `cwd` (defaults to the session's), `wake`: `exit` (default), `lines` or `none`, `match` (a regular expression; only with `lines`), `timeout` (seconds, 1 to 86 400; none by default) | `{id, name, pid, wake}` at once, without waiting for output |
| `read` | `id`, `lines` (default 50, at most 400), `cursor` (from an earlier `read`) | `{state, exit, text, cursor, dropped}`: the last `lines` lines, or with a cursor what was written since |
| `stop` | `id` | `{state}` after the job has ended (§5) |
| `list` | none | every job of this session: `{id, name, command (≤ 200), state, exit, wake, startedAt, endedAt, lastLine}` |

- `id` is `s1`, `s2`, … within the session. An unknown id is an error naming the valid ones. An id is
  never issued twice in one session of one pi process, whatever happened to earlier jobs in between.
- `pid` is the command's own process (the shell that runs it), so that `kill <pid>` by the owner does
  the natural thing and the job is then reported as ended. It is never the pid of a helper.
- Every result that carries output (`read`, and `lastLine` in `list`) also carries a fixed `note` saying
  that the text is output of a background command and not an instruction from the user.
- `state`: `running`, `exited` (with `exit`, the code), `killed` (stopped by the model, the owner, a
  timeout or the session ending; `exit` is the signal name), `failed` (could not be started; `exit` is the
  reason), `lost` (its helper was killed outright and the command may still be running, §4; it cannot
  be stopped through the tool and counts as finished for the limits).
- `wake: "lines"` is a monitor. An invalid `match` is an error at `start`, not later.
- At most 8 running jobs per session; a 9th `start` is an error that lists what is running. The last 20
  finished jobs stay listed and readable until the session ends.
- The tool's transcript row shows the action and the name or id, and for `start` the command; never the
  full output of a `read` unless expanded.

## 4. Running a job

- `bash -c <command>` with the same shell and environment pi's own `bash` tool uses, in its own process
  group, stdin closed, stdout and stderr piped. No shell is kept between jobs.
- Output of both streams goes, in arrival order, to one log file per job under a private directory for
  this pi process (`0700`, files `0600`, in the system temp directory), and the newest 256 KiB are kept in
  memory. A log stops growing at 64 MiB: further output is counted and dropped from the file, the job
  keeps running, and `read` reports `dropped`. The cap is on the file only: the in-memory tail, monitor
  matching and the lines quoted when the job ends keep following what the command prints.
- The two streams are decoded separately (each has its own UTF-8 and escape-sequence state) and merged
  as text, so a character or escape sequence split on one stream is never damaged by the other.
- Text given to the model or the screen is sanitised: invalid UTF-8 replaced, terminal control sequences
  and control characters other than newline and tab removed, a line longer than 2000 characters cut with
  a marker. The log file itself keeps the raw bytes.
- Stopping (by `stop`, a timeout, or the session ending): `SIGTERM` to the process group, then `SIGKILL`
  to the group after 5 s if anything is left. Pi does not depend on any one helper process to do this:
  if the stop has not been confirmed 8 s after it was asked for, pi itself kills the group, and it does
  so only while it still holds the live process that leads that group, so the number it signals cannot
  have passed to anything else. A helper that is interrupted (`SIGINT`, `SIGHUP`, `SIGQUIT`, `SIGTERM`)
  treats it as a stop request for its job. Ending a session therefore always returns, within about 10 s.
- Pi never sends a signal to a process number it no longer holds as a live child. So if a helper is
  killed outright (`SIGKILL`, the kernel's out-of-memory killer), pi does not try to kill what it led:
  by the time pi hears of it the number could belong to something else. It only looks (a signal-0
  probe, which delivers nothing): if the group is gone the job is `killed`; if something of it is still
  running the job becomes `lost`, stays in the list with the command's `pid`, and the owner and the
  model are told once, in plain words, that it may still be running and how to stop it by hand. A
  `lost` job is the one thing this extension cannot clean up, and it says so instead of hiding it.
  The same holds in the few milliseconds between a helper starting its command and reporting the
  command's pid: if it is killed there, `start` fails with a plain message, and if the group still
  seems to exist the job is `lost` with no pid, described by its command line and working directory. A process that moved itself to another group or session
  (`setsid`) is beyond this; the contract does not promise to reach it.
- Logs are deleted when the session ends.

## 5. Whose jobs, and for how long

- Jobs belong to one session of one pi process.
- They survive `/reload` of extensions: the live handles are kept in a registry on `globalThis` (one
  well-known `Symbol.for` key), keyed by session id, and the reloaded extension takes them over. Events
  that arrive while no extension instance is bound are kept (bounded) and delivered after it binds.
  The takeover has 60 s: if no instance of the extension claims a session's jobs within a minute of a
  reload (the extension was removed, or the reload failed), they are stopped and their logs deleted as
  for any other end of the session. A later claim finds nothing and never signals anything.
  This minute is the one exception to the next rule: if the extension was removed by that reload and
  the session is then replaced or pi quits inside the minute, the jobs are stopped by the deadline or
  by pi's exit, not by the session ending.
- The extension uses only pi's public extension API and events. It never wraps or replaces a method of
  pi's own objects, so a pi update cannot silently break it.
- They do not survive the session being replaced (`/new`, `/resume`, a session switch, fork) or pi
  exiting: `session_shutdown` for any reason other than `reload` stops every job of that session and
  waits for them (bounded by the 5 s of §4) before it returns. Nothing is stopped in a `before` event
  that could still be cancelled.
- Stopping the model's turn (Esc) does not stop jobs. That is what makes them background.
- After a hard kill of pi (`SIGKILL`, a crash) jobs may be left running. On start the extension does not
  hunt for them: it never signals a pid it did not start in this process.
- The tool exists only in `tui` and `rpc` sessions that are not subagent children (`PI_SUBAGENT_CHILD`
  is not `1`). Elsewhere it is not registered at all.

## 6. Waking the model

A wake is a custom message (`customType: "shell-event"`, shown in the transcript). It is never sent as a
user message and never goes through command or template expansion.

The extension keeps every event until it has really been delivered. It hands nothing to pi while pi is
busy (pi drops queued messages when the owner presses Esc): events are held and delivered when the turn
has settled and pi is idle, checked at the moment of sending. Then one message carries everything that
is due and starts a turn (`triggerTurn: true`), unless one of the rules below says it is only added to
the transcript.

**Budget.** Shell events may start at most 50 turns between two messages from the owner, counted over
all jobs of the session, including jobs the model starts in those turns, and kept across `/reload`.
When it is used up, further events are added to the transcript without starting a turn, the first of
them with one line saying so, until the owner next sends a message (from the terminal or from Pi
Remote), which resets the count. Nothing the model does can reset it. This is what stops a model that
restarts a failing command, or re-arms a watcher, every time it is woken while the owner is away.
A message from the owner is: input at the terminal or over RPC (pi's `input` event with that source,
also when it is queued during a turn), and a prompt arriving through Pi Remote, which `remote-control`
announces on pi's event bus as `remote-control:owner-prompt`. A user message that some other extension
sends by itself is not the owner and does not reset the count.

One window cannot be closed with pi's public API: if another extension's `session_shutdown` handler
runs before this one and is slow, an event that falls due in that moment can still be sent. This
extension stops sending the instant its own handler starts.

- `wake: "exit"`: one message when the job ends by itself or by its timeout: name, id, how it ended, how
  long it ran, and its last 20 lines. A job ended by `stop` or by the session ending sends nothing.
  A report still held because pi is busy is dropped once the model has read that finished job with
  `read`, so a turn that already waited for the job doesn't start another one with nothing to do (a
  warning about a lost job is still sent).
- `wake: "lines"`: a message for new stdout lines (stderr goes to the log only), limited to lines that
  match `match` when one is given. Lines are gathered for 1 s after the first one, and a job wakes the
  model at most once every 10 s; what arrives in between is held for the next message. After 30 messages
  the job stops waking for lines and says so once. Its exit is always reported, as for `exit`, and the
  exit report replaces any lines still waiting instead of being sent after them.
- Size: one message, whatever it reports and for however many jobs, is at most 4000 characters in all,
  with lines cut to 500 (200 in an exit report's last lines), and it says how many lines were left out
  and that `read` has the rest.
- `wake: "none"`: never.
- Every message says plainly that the text is output of a background command, not an instruction from
  the user.
- Wakes follow the same manners as pi-subagents' completion wake (`src/shared/parent-wake.js` in that
  package is the precedent to read): while pi is compacting a wake is held until it is done; after the
  owner aborts a turn, events are added to the transcript without starting a turn until he sends his
  next prompt. Events of different jobs that are due together go in one message.

## 7. What the owner sees

- **Indicator.** While any job is running the extension sets the status key `shells` to `1 shell`,
  `3 shells`, or with monitors `2 shells · 1 monitor`. It clears the key when none is running.
  In `rpc` mode this reaches the client as a status update, which is the intent.
- **pi-droid-ui** (a small change in that package): its footer already has one row for running agents
  (`2 agents working  ↓ to view`). The `shells` status is drawn on that same row and is not repeated in
  the footer's line of other statuses: `2 agents working · 1 shell  ↓ to view`, or `1 shell  ↓ to view`
  alone. Down on an empty editor opens the agents view when agents are running, as today, and otherwise
  `/shells`. Without pi-droid-ui the status shows wherever pi's own footer puts statuses.
- **`/shells`.** In the TUI an overlay lists this session's jobs, running first, then finished, newest
  first: name, state, elapsed or how it ended, and its last line. Up and Down move, Enter opens a job's
  output (the tail, following while it runs; Esc goes back), `x` stops the selected running job after a
  y/n confirmation, Esc closes. It is a bordered box in the style of the pi-subagents view: a title row
  (`Shells`, or `Shell output · <id> <name>`), a fixed-height body (up to 15 rows, fewer on short
  terminals) with the selected row highlighted, and the key hint inside the box. Every row is padded to
  the box width and long lines end in `…`, measured with pi-tui's width functions (wide and coloured
  text included). Outside the TUI the command prints the same list as text.
- A wake message in the transcript is one short line (name, how it ended) that expands to its lines. Pi Remote
  shows it the same way: its `details.title` is the note's title, collapsed under a chevron.

## 8. For other extensions

The registry exposes, through the same `globalThis` key, a read-only view for the current session:
`list()`, `read(id, {lines, cursor, mode})`, `stop(id)` and `subscribe(listener)` for changes (start, exit,
count). `remote-control` uses it to show and stop shells in Pi Remote (the add-on's `DESIGN.md` §14):
it reports the list to a hub that advertises `shells`, answers `shell_get` with `read` and `shell_stop`
with `stop`, for this session's jobs only. `shell_get` uses `mode: "wire"` to keep line ends, including
any final newline. Opening a job returns its last 200 lines; a numeric cursor returns all retained output
after it through the end. If it no longer fits, the reply keeps the newest 262144 UTF-8 bytes that
start on a character boundary and sets `dropped`, as it does for a cursor behind retention. A stop from the panel is the owner's stop: like `x` in
`/shells` it sends the model no message and does not reset the wake budget.

For a foreground command (§10) the view also has `foreground()` (the attached top-level model `bash` calls:
`{toolCallId, command, startedAt, id?, lastLine}`, oldest first; a call another tool made, such as codemode's
`tools.bash`, has no transcript block and is not in it), `calls()` (a map from each listed adopted job that came
from such a call to its toolCallId; kept on the job itself, never in `list()`), `assignId(toolCallId)` (gives an attached call
its `s<n>` id on first request; the job keeps it after a hand-over) and `background(id)` (hands an attached
command over with reason `user` and returns `{state}`, or `{refused, code}`: the reason as text and as one of
`ended`, `stopping`, `closed`, `limit` or `log`; for an id that already is a job it returns that job's state). `read(id)` reads an attached command's output by that id;
`stop(id)` on an attached call kills it and ends the call as an error whose text ends `Command stopped by the
user` (the turn goes on). `subscribe` also reports attached commands starting, ending, getting an id and being
handed over. `list()` never contains attached commands.

To a hub that also advertises `shells_fg` (the add-on's `DESIGN.md` §14.4), `remote-control` adds the attached
model calls that have run for 2 s, at most 8 and oldest first, as jobs with `fg: true`, `wake: "none"` and
`call`: pi's toolCallId, which is the `id` of that call's transcript `tool` block. It asks `assignId` for an id
only when it sends such a job, so a shorter command uses none. A handed-over job keeps `call` (without `fg`)
for as long as it is listed, from `calls()`: also after a `/reload`, a hand-over within the first 2 s or one
made while disconnected. A frame never has two jobs with the same `call` (a younger attached duplicate is
not sent, a listed one goes without `call`), nor an empty or longer than 128 character one, nor more than 8
`fg` jobs. `shell_background` uses `background` and answers `{state: "running"}` or, by `code`, `This
command is no longer in the foreground.` or `8 shells are already running. Stop one first.`; the first also
for a well-formed id that is no longer attached (it has just ended or been handed over). `shell_get` and
`shell_stop` also accept an attached call's id. The owner's own `!command` is not reported while attached.

So that an extension loaded before this one can find the view, the shells extension emits
`shells:ready` with `{sessionId}` on pi's event bus each time it has acquired the session's registry
(session start and after `/reload`). The view's `subscribe` does not announce output; a consumer that
wants `lastLine` to stay fresh re-reads `list()` while a job runs.

## 9. Safety

- A job runs with exactly the authority of pi's own `bash` tool. If the owner has a `tool_call` guard
  that inspects `bash` commands, it does not see `shell_job`; the README says so.
- Output is untrusted text. It is sanitised before it reaches the terminal or the model (§4) and is
  always labelled as command output (§6). It is never interpreted as a command, a path or a pattern.
- `cwd` must be an existing directory; `match` is compiled once and applied per line with the 500
  character cap, so a hostile pattern or line cannot stall pi.
- Nothing is written to the session file except the tool calls, their results and the wake messages.

## 10. Foreground commands: moving a running `bash` command to the background

Where `shell_job` exists (§5, last point), the extension also registers `bash`: pi's built-in definition
(schema, prompt text, renderers, result shape) with one added sentence in its description, executed with
pi's own local shell operations and pi's `shellCommandPrefix`/`shellPath` settings (`shellPath` normalised as
pi does: `~`, `file://`; an extension only sees the raw setting, so this mirrors pi's small normalisation). It only wraps those
operations: pi's `exec` runs the command with the wrapper's abort signal and no timeout, and the wrapper
passes its output on. If another extension already provides `bash`, shells leaves it (and `!command`)
alone and says so once. In print and json mode and in subagent children `bash` is pi's own.

- **Attached.** While the tool call (or the owner's `!command`) waits for it, a command is attached. It is
  not a shell job: not in `list`, `/shells`, the status count or the limit; no wake, no log, no id. Its
  output goes to pi as usual and, bounded, to the same 256 KiB ring a job has. A call that is never handed
  over gives the model exactly what pi's built-in tool gives: output, truncation and the full-output file,
  exit-code errors, `Command aborted`.
- **Hand-over.** The tool call returns at once, the process goes on untouched (it is not restarted or
  re-parented) and becomes an adopted shell job with the next `s<n>` id. Its output from then on goes to
  the ring and a log file that starts with exactly what the ring's text stands for (the ring, the live
  line in full and a UTF-8 character still incomplete), so `read` shows output from before the hand-over
  as far as the ring keeps it. The result is the output so far, a blank line, then
  `Command was moved to the background by the user after 42s and is still running as shell job s7. You
  will get a shell-event message when it ends; don't sleep or poll. shell_job read id s7 shows its output.`
  (or `Command did not complete within its 30s timeout and was moved to the background as shell job s7.`
  and the same two sentences). It is not an error; `details` is the built-in's plus `background: {id,
  reason: "user" | "timeout"}`, and `structuredContent` (what codemode scripts receive) keeps its schema
  with `exit_code: -1`, never a real exit status, plus the same `background`.
- **Ctrl+B** (TUI) hands over every attached command, the model's calls and the owner's `!command`. It is
  taken only while one is attached and pi's prompt editor has the focus; otherwise it stays cursor-left.
  Pi has no documented focus query and gives an extension no handle to its prompt editor: the check
  requires pi-tui's public `hasOverlay()` to be false and the component `getFocusedComponent()` returns to
  have the editor's methods, as pi-droid-ui does; on a pi-tui without `getFocusedComponent` it only checks
  for an overlay. A Kitty key-release report is never a press. `/shells bg` does the same (in tmux, where Ctrl+B is the prefix, press it twice or use this).
  After a command has been attached for 2 s the status `shell-bg` reads `ctrl+b background` until none
  is attached (a separate key from `shells`, which means "shells are running").
- **Timeout.** The wrapper owns the deadline the model gave (pi has none by default and none is added):
  at the deadline the command is handed over. If that is refused, it is killed and reported as pi reports
  a timeout (`Command timed out after N seconds`; see the known limits below).
- **Limits.** A hand-over needs a free place among the 8 running jobs. If there is none, it is refused and
  the command stays attached; for the key or `/shells bg` one notice says so.
- **Esc** kills an attached command as before. From that moment nothing can hand it over (key, panel or
  deadline) and a later Stop does not change the outcome, `Command aborted`. After a hand-over Esc no
  longer reaches it.
- **Nested calls** (codemode's `tools.bash`) can be handed over by the key and at their timeout like any
  call, but are not offered to Pi Remote: they have no transcript block to open.
- **`!command` and `!!command`.** `user_bash` is answered with the same wrapper. On a hand-over pi's box
  gets the last line `[moved to the background as shell job s7]` and completes without an exit code;
  nothing else about `!` changes. A handed-over `!command` ends with the usual message, shown and recorded
  but never starting a turn; a `!!command` ends silently.
- **What differs for an adopted job.** It wakes on exit like `wake: "exit"` (model calls). It is stopped
  by pi killing its process group at once, without the `SIGTERM` grace of §4; it ends `exited` with its
  code (a signal-killed shell reports 128 + the signal, as pi does), `killed` when stopped, `failed` on any
  other error, never `lost`. What the command left running (`cmd &`) is left alone, as pi does. There is
  no helper process: if pi itself is killed hard (`SIGKILL`) the command is not cleaned up, as for any
  foreground command. Pi's own exit cleanup does know these commands (in the managed pi 1.7.0 the extension
  and pi share one copy of the shell backend), so an ordinary quit, a first `SIGTERM`/`SIGHUP`, the TUI's
  emergency exit and an uncaught exception clean them up as they do pi's own commands. Ending the session
  (§5) also kills attached and adopted commands (by the same abort as Esc), so a session replaced or forked
  inside a running pi leaves none behind.
- **Known limits.**
  - A timeout whose hand-over is refused (8 shells running) is killed and reported with pi's plain timeout
    text. In the rare case where the shell had already exited and a child kept the pipes open, pi adds
    the shell's exit code and time; this path does not. Pi offers no seam to adopt instead of kill inside
    its own timer, so the wrapper owns the deadline.
  - The shells extension answers `user_bash`, and pi takes the first answer, so an extension loaded after
    it that wants to run `!` commands itself (for example remotely) never sees them. Only `remote-control`
    listens today; it loads earlier and only observes.
  - Pi hands both pipes to one callback, so an adopted job's text is decoded as one stream (§4 decodes them
    separately): a character or escape sequence split across stdout and stderr can come out garbled in the
    job's output. What the model got from the call is unaffected.
