# `pi-rc`: starting pi sessions from the phone

This file is the contract for the daemon. The hub's and the browser's side of the same feature is
`DESIGN.md` §§13, 20, 21, 23 and 24 in the Pi Remote add-on (`homelab/ha-addons/pi_remote`). If code and this file disagree,
fix one of them in the same change. Facts about pi 1.7.0 that it rests on, with file and line
references, are in `~/projects/pi-remote-dev/research/daemon.md`.

## 1. What it is

Today a session exists in Pi Remote only if the owner started pi in a terminal and attached it (`/rc`).
`DESIGN.md` §1 lists "starting a brand-new pi process from the UI" as a non-goal because it needs a
process on the machine that is there before any session is. This is that process: `pi-rc`, modelled on
Claude Code's `claude remote-control`. Installed as a service on a machine, it stays connected to the
hub and, on request from the Pi panel, starts a headless pi session in one of the configured roots or,
with takeover on, in a folder found from session history inside a root. The session then attaches to
the hub by itself, exactly as a terminal session does, and is driven with everything the panel already has.

Goals
- From the phone: pick a machine and a folder, start a session, talk to it. Later, pick it up again.
- One deliberate install per machine (`pi-rc install`), with the roots named there, on the machine.
- Survives logout and reboot (a systemd user service with lingering). Linux only in v1.
- Nothing new on the session path: transcript, prompts, models, subagents, notifications all work as
  they do for an attached terminal session, through the existing `remote-control` extension.

Non-goals (v1)
- Rendering custom terminal screens on the phone. The four standard dialogs are supported (§5).
- A literal `pi rc` subcommand: pi's command list is fixed and extensions cannot add to it. The command
  is `pi-rc`; the README gives a three-line shell function for anyone who wants to type `pi rc`.
- Confining a session to its folder. Pi has no such boundary (§8).
- macOS and Windows services.

## 2. Parts

| Part | Lives in | Role |
|---|---|---|
| `pi-rc` | `pi-setup` (`bin/pi-rc`, `lib/remote-daemon/`) | The per-machine daemon and its installer |
| Hub | add-on | A second kind of connection (`/daemon`), routing of start and stop, the device's daemon state |
| Web UI | add-on | New session on a device, resume, end session |

The daemon is not a pi extension and does not embed pi. Each hosted session is its own
`pi --mode rpc` child process: its own working directory, globals and exit status, so a bad extension or
a crash takes down one session and not the daemon or its siblings.

## 3. The command

| Command | Does |
|---|---|
| `pi-rc install <folder>…` | Needs the machine to be paired already (`/rc pair` with pinned HTTPS or plain HTTP). Writes the config, installs and starts the user service, turns lingering on for this user (and prints the one `sudo` command if the system refuses). Prints what it did and what the panel can now do. |
| `pi-rc folders add\|remove\|list` | Edits or lists the configured roots; the running daemon picks up changes. |
| `pi-rc takeover on\|off` | Allow or disallow discovery and reopening of saved sessions inside the roots and moving sessions to and from the daemon (§12). Off by default. |
| `pi-rc status` | Service state, live hub connection state, configured hub transport (TLS with an abbreviated pin, or plain HTTP), roots, hosted sessions, close-when-idle setting, the running versus installed version, takeover setting, and count of this user's pi processes older than the installed extension. |
| `pi-rc restart` / `pi-rc uninstall` | Restart after an update; or stop, disable and remove the service and config (hosted sessions end; their files stay). |
| `pi-rc serve` | The foreground daemon. What the service runs; also the way to try it without installing. |

- Config: `<agentDir>/remote-daemon.json`, mode `0600`: `{"version":1,"folders":["/abs/path",…],"capacity":16,"idleCloseMinutes":10}`.
  New installs write capacity 16; reinstalling preserves the configured capacity (older files with no
  capacity key keep the legacy default of 4). `idleCloseMinutes` is an integer from 0 to 1440, defaults
  to 10 and is re-read while the daemon runs, like `capacity`; 0 turns idle closing off.
  `"takeover":true` opts in to §12. The `folders` key configures the roots. These settings are changed
  only on this machine. Changing takeover reconnects to the hub with updated capabilities, without
  restarting hosted sessions.
- Credentials: the device's existing pairing (`remote-control.json`). Unpairing the device, from either
  side, also cuts the daemon off (`4403`).
- The service is a systemd user unit (`pi-rc.service`): foreground `pi-rc serve`, `Restart=on-failure`,
  `KillMode=control-group`, `UMask=0077`, an explicit `PATH`. It finds node and pi the way pi's own
  launcher does and never has a version number in its path, so `pi update` keeps working. Stopping the
  service ends its sessions (they can be resumed, §6).
- It is installed as `~/.local/bin/pi-rc` by the package's bootstrap. `pi update --extensions` updates the
  code; a running daemon keeps the old code until `pi-rc restart`, and `pi-rc status` and `/rc status`
  say when the two differ.

## 4. Daemon ⇄ hub (agent listener, `GET /daemon`)

Uses the same paired hub address as `/agent` (TLS on 8378 or plain HTTP on 8377 by default), the same
close codes (§6.2), and the same reconnect and ping rules (§8.4).

First frame, within 5 s:

```jsonc
{"t":"auth","v":1,"role":"daemon","deviceId":"d_…","token":"…",
 "host":{"piVersion":"1.7.0","daemon":"0.6.0","platform":"linux"},
 "caps":["refresh"],
 "folders":[{"id":"f1","name":"pi-setup","path":"~/projects/pi-setup"}],   // at most 32
 "capacity":4,
 "hosted":[{"sessionId":"0199…","folder":"f1","startedAt":0}]}
```

Hub answers `{"t":"ready","hub":{…}}`. One daemon per device; a newer one replaces the older (`4409`).
Daemon → hub afterwards: `{"t":"state","folders":[…],"capacity":n,"hosted":[…]}` whenever one changes,
`reply`, `ping`. Hub → daemon: `{"t":"cmd","reqId":"…","cmd":{…}}`, each answered by one `reply`.

| `cmd` | Daemon behaviour | `reply.data` |
|---|---|---|
| `{"t":"start","folder":"f1"}` | Start a new session in that folder (§5) | `{"sessionId":"…"}` once pi is up |
| `{"t":"start","folder":"f1","resume":"<sessionId>"}` | Reopen one of its own earlier sessions (§6) | `{"sessionId":"…"}` |
| `{"t":"stop","sessionId":"…"}` | End a session it is hosting (§5) | `{}` |
| `{"t":"sessions","folder":"f1"}` | Its own earlier sessions in that folder that are not running, newest first, at most 20 | `{"sessions":[{"sessionId","name","startedAt","lastUsedAt"}]}` |
| `{"t":"refresh","sessionId":"…"}` | Ask a session it is hosting which session it runs now (below) | `{"sessionId":"<current id>"}` |

After a fork from the panel (`DESIGN.md` §16.3) a hosted pi runs a session with a new id in the same
process, and the hub sends `refresh` with the id the daemon listed. Only an id it is hosting is accepted.
The daemon asks that child `get_state` again (10 s) and checks the answer as at start; the hub's frame
only picks the child. Same id: it replies with it and changes nothing. New id (not one it hosts or has
in its record): the hosted entry keeps its folder and `startedAt`, the new id is added to the resume record
and the old one is kept there (its file is complete and nothing has it open, so it can be resumed), `state`
is sent, and from then on `stop`, the 12 h rule and resume apply to the new id. No answer in time or a bad
answer changes nothing and is refused. A record write that fails does not undo the change: the hosted id
follows the child at once, the failure is logged once and the record is written again at the next check. The
daemon also asks by itself, by the same rules: 2 s after a change, after every reconnect to the hub and
every 60 s, so a missed hint heals. A second question while one is asking waits for the
same answer. The daemon advertises this with `"caps":["refresh"]` in `auth`.

The daemon accepts only the fixed commands above and, with takeover on, the fixed commands in §12.
The hub never sends a path, a command line, arguments, environment, flags, a file or a pid. The only
free text to the daemon is a takeover search query. Prompts still go to the session's own socket.

## 5. Hosting a session

- Start: check capacity; resolve the folder id to its path, which must still be an existing directory
  and still resolve to the same place (a folder that has become a link elsewhere is refused); spawn
  `pi --mode rpc` there with a fixed argument list, the daemon's environment plus `PI_RC=1`, and
  `PI_SUBAGENT_*` removed. No terminal. Ask pi for its state to learn the session id; reply.
  Start to reply is bounded at 30 s; a child that is not up by then is stopped and the start fails.
- The session attaches to the hub by itself (§8.3 rule 6). The daemon does not mirror its transcript
  and sends no prompt of its own.
- While it runs the daemon keeps the child's input open and reads its output and errors continuously
  (bounded buffers; nothing from them is logged except start, stop and failure lines).
- Dialogs: the daemon forwards pi's `select`, `confirm`, `input`, and `editor` requests to the
  session's `remote-control` extension on the inherited IPC pipe. The extension offers them through
  its `/agent` connection and the daemon writes the first accepted answer as `extension_ui_response`.
  Without an acknowledgement in 2 seconds (or before the session id is known), the daemon cancels
  instead. Out-of-limit requests also cancel, with a note when the extension is available. Custom
  screens and `/rc` dialogs are not offered. Reloading or ending the extension session cancels its pending offers.
  Known limits:
  - Pi gives no receipt: an answer can be reported accepted after pi already dropped the dialog, for example after a caller abort with no RPC close record.
  - Dialogs opened during startup or reload may not be offered (hosted: may be cancelled; terminal: may not be wrapped).
- Project trust: the daemon never passes an approval flag. In a folder whose project settings pi has not
  been told to trust, pi runs without them, as it does for any headless run.
- **Stop & send** in the composer stops the reply, not the process. After pi settles, the extension
  asks its parent over the inherited IPC pipe to read and clear pi's waiting texts (`clear_queue`).
  The replay is one regular user message, with the texts separated by blank lines. It reattaches
  retained images in queue order only for modes whose native count matches the extension's count.
  Omissions appear in a separate **Images not resent** note. If no content remains, the model's
  declared per-message image limit is exceeded, or the replay run fails, the session shows a
  **Waiting messages not sent** note.
  Known limits:
  - The replay can be rejected or intercepted before its run starts; pi's `sendUserMessage` is fire-and-forget.
  - A `clear_queue` reply over the daemon's 8 MiB line cap falls back to the extension's own text record in the failure note.
  - New terminal input submitted while the stopped run settles can reach the model before the replay.
  - When an expanded template matches a literal message, the wrong waiting bubble can briefly disappear; this is display-only and corrects itself.
  - The terminal exposes only joined text, so if any waiting message was expanded, image alignment relies on the tracker's per-mode order and counts without independent verification.
- End session: close the child's input (pi shuts down cleanly), `SIGTERM` after 10 s, `SIGKILL` after
  5 more. Only for a session this daemon is hosting.
- **Close when idle:** A session started, resumed or moved into the daemon closes after `idleCloseMinutes`
  continuously idle, regardless of whether a browser has it open. Terminal sessions are never closed by
  this rule. Idle means pi is not streaming or compacting, nothing is queued or pending, no dialog is
  open, no shell job is running or lost with an unconfirmed process-group exit, no foreground or async
  subagent is running or waiting to report back, idle compaction is neither armed nor running, and no
  take, move, release or End is in progress. An armed idle compaction holds the session until it is
  abandoned, passes its dispatch deadline, or runs and finishes. Pi activity, panel prompts or
  commands, and a hold clearing all restart the monotonic idle clock. An accepted prompt holds until
  pi reports a disposition or starts the run. If pi stays idle with no pending messages for 120 seconds
  without a disposition, the prompt hold clears and the idle clock restarts.
- The hosted child reports holds on its private IPC pipe, independent of the hub. Before closing, the
  daemon uses the release gate (§12) to ask the child to recheck idle and close admission in the same
  turn. A busy answer starts a new grace period; before sending EOF the daemon rechecks the current
  policy and clock. An idle close uses the same shutdown and slot cleanup as End, sends agent `bye`
  with reason `idle`, and logs `pi-rc: session closed when idle` with no session contents. The session
  file is left intact and remains resumable as after End. If Pi never saved a file, the agent sends
  `bye` with reason `off` instead so the hub doesn't offer Resume.
- If pi-subagents is installed but its liveness provider is unavailable, the daemon logs a warning
  once and keeps affected sessions open. **Known limit:** pi-subagents 0.90 does not expose a
  session-scoped hold before its own timers launch a scheduled run. The provider is the last check
  in the child gate, but a launch not yet visible to the provider or the async-start event can be in
  progress between that check and EOF.
  Known limits:
  - A shell view retained across `/reload` from before 0.20 needs a hosted-session restart; activating this release restarts `pi-rc`.
  - An empty session closed while disconnected from the hub can show a Resume action that fails.
- If the daemon stops or crashes, its sessions end with it (the service's control group); they are
  resumable after it is back. If the hub or the network goes away, sessions keep running and the
  daemon and each session reconnect by themselves.

## 6. Resuming

Pi itself does not lock session files. The extension marks them as open (§12). Without takeover, the
legacy record-based commands still limit resume to sessions the daemon started:

- It keeps its own record of the sessions it started (`<agentDir>/remote-daemon-sessions.json`, `0600`:
  session id, file, folder, name, times; at most 200, oldest dropped).
- `sessions` lists only what can be reopened: a record whose file does not exist (pi writes the file
  only once a conversation has something in it) is left out, and does not use one of the 20 places.
- `start` with `resume` works only for a session in that record that it is not hosting now, whose file
  still exists and whose recorded folder is still the one asked for. Anything else is refused.
- To list or open other saved sessions inside the configured roots, use takeover (§12).

## 7. Hub and browser

- Tree (§7.2): a device gains `"daemon":{"online":true,"folders":[…],"capacity":4,"hosted":2}` (absent
  when it never had one; `online:false` with the last folders when it is away). A device is `online`
  when its daemon is online or it has an online session. A session the daemon is hosting has
  `"hosted":true`.
- Browser → hub `{"t":"daemon","device":"d_…","reqId":"…","cmd":{…§4…}}`; the hub answers `offline`,
  `timeout` (35 s for `start`, 30 s otherwise) or passes on the daemon's reply. After a successful
  `start` the browser opens the session when it appears in the tree.
- The hub refuses a `start` for a device whose daemon is not connected, and never invents a folder.
- UI (to be written into `UI.md`): a `+` on a device row whose daemon is online opens "New session":
  the folders, each with its resumable sessions under it; Start opens the session with the composer
  focused. A hosted session's `⋯` menu has End session (confirm). The Devices sheet shows
  "Can start sessions · 3 folders" for such a device. Quiet when no daemon exists: nothing new appears.

## 8. Security

- Installing `pi-rc` on a machine means: any Home Assistant admin (the same people who can open the Pi
  panel) can start a pi session on that machine, as this user, at any time, without anyone at it.
  Starts are in the configured roots or, with takeover on, in folders found inside them. Without the
  daemon admins can only drive sessions the owner chose to attach.
- The roots limit where a session starts, not what it can reach. Pi does not gate tool calls and
  has no folder jail: a prompt can run commands and touch files anywhere this user can. Real
  containment needs a separate account, container or VM; that is out of scope and the README says so.
- The daemon runs no command of its own choosing and takes none from the hub (§4). A hub that is
  compromised gains what a Home Assistant admin has, no more.
- Use the TLS pairing command from Add device (`https://host:8378#sha256/…`) on untrusted networks.
  The daemon shares the agent's saved `hubPin` and verifies the leaf certificate's public key on every
  connection before sending the WebSocket upgrade or the device token. A key mismatch is logged and
  backed off like an unreachable hub. If the hub key was reset, pair again with a new code and the full
  command. Plain HTTP is still available on a trusted LAN or VPN; anyone who can read or redirect that
  traffic can obtain the device token and drive or start sessions.
- Notification replies (§12.5), MQTT and anything else that is not a browser behind Home Assistant's
  admin login can never cause a `start`.
- Capacity (default 4, at most 16), the 32 root and 200 record limits, the bounded takeover scan and
  the bounded buffers keep one machine from being exhausted by the panel.

## 9. Order of work

1. Daemon in `pi-setup` (pi-setup 0.6.0) with a fake hub, end-to-end with a real pi.
2. Hub: the `/daemon` connection, routing, tree (add-on 0.4.0).
3. Web UI: New session, resume, End session.
4. One independent review of the three together, one fix pass, then a real install on one machine.

## 10. Settled while building

- **Which node.** The daemon is plain JavaScript that imports this package's TypeScript modules, so it
  needs a node that can run TypeScript directly. The launcher tries pi's own node
  (`${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin/node`) and then `node` on `PATH`, checks
  each for that ability (not for a version number), and uses the first that has it. A distribution build
  without it (Ubuntu's `/usr/bin/node` 22 is one) is skipped. If none qualifies, `pi-rc` exits with one
  plain message saying what it tried and what fixes it. `pi-rc install` makes the same check and refuses
  at install time, so the service never fails at boot for this reason.
- **Hosted sessions are marked.** The daemon sets `PI_RC_HOSTED=1` (with `PI_RC=1`) on its children. The
  `remote-control` extension uses it to enable the hosted dialog bridge on the inherited IPC pipe (§5).
- **One daemon per pi setup.** `pi-rc serve` takes a kernel lock on the agent directory; a second one
  for the same directory refuses to start and names the first. The pid file beside it is information
  only and is never used to signal anything.
- **The wire, exactly** (`DESIGN.md` §13.1 has the hub's side): `auth` carries `v: 1`, `role: "daemon"`
  and `host.daemon`; `ready` carries only `hub`; request ids are 1 to 128 characters of
  `[A-Za-z0-9_.:-]`; a malformed or oversized frame closes the socket with `4400`, a bad command with a
  usable request id gets a refusing reply; `4401`, `4403`, `4409` and `4426` stop reconnecting.
- **What the hub may resume.** For `start` with `resume`, the hub forwards only a session id this daemon
  returned in its latest `sessions` answer for that folder; the daemon checks its own record again.
  The independent takeover `resume` command follows §12.

## 11. Settled after the review

- **Resume trusts this user's own files.** The daemon checks the recorded file (a regular file at the
  recorded path, with the recorded id and folder in its header) and then gives pi the path; pi opens it
  again. Something already running as this user that swaps the file in between could make the session
  open a different transcript and work in that transcript's folder. Pi takes a path and nothing else,
  so this cannot be closed from outside pi. It is not a way in: whatever can swap the file can already
  run commands as this user, and a hub message cannot choose the file. The daemon narrows it by
  requiring pi's reported session id and file to match before the start is acknowledged, and stops
  the child if they do not. (Pi 1.7.0 does not report its working directory, so that is not checked.)
- **A dialog during start-up fails the start.** Pi does not read answers until its extensions have
  finished starting, so a dialog an extension raises while starting cannot be cancelled in time. The
  start then fails at its deadline with the reason "an extension asked a question while starting",
  not a bare timeout. The extensions in this package ask nothing at start-up in a hosted session.
- **Pairing changes.** `pi-rc serve` never exits because the pairing is missing, changed, was removed
  or was refused by the hub (`4401`, `4403`); started without one, it waits for one. It stops using the old pairing at once, ends the sessions it is
  hosting (they stay resumable), accepts no work, and waits; when a valid pairing that differs from the
  refused one appears it connects with that. It never retries a refused token.
- **Large output from pi.** The daemon needs only a few small fields from what a session prints. A
  line longer than its buffer is skipped up to its end without being kept, and the session goes on.
- **Time limits are by the clock on the wall.** The 30 s start limit and the 12 h rule count time the
  machine spent asleep. A start that finishes after its limit is stopped, not announced.
- **A request is done once.** A `start` whose request id the daemon has seen on this connection
  (the last 64) is refused, not run again.
- **Frame size.** The daemon closes with `4400` on a frame from the hub larger than 256 KiB, the same
  figure the hub applies to it. `ready` must carry `hub.name` and `hub.version`.
- **What a forced stop can leave.** Pi starts a command in its own process group and ends it itself
  when the session ends normally. If pi crashes, or has to be killed because it did not stop, a command
  it was running at that moment can go on until it finishes or until the service is stopped or
  restarted (the service's control group ends everything). It is the same as killing pi in a terminal.
  The daemon logs one line when a session had to be killed. Tracking each session in its own control
  group was considered and left out.
- **The installer, after its review.**
  - *Its files.* `remote-daemon.json`, `remote-daemon-sessions.json` and the daemon's pid and status
    files in the agent directory are `pi-rc`'s own names. `install` keeps the capacity and idle policy of a config
    that is already there and says in its notice that the folder list will be replaced; it refuses if
    any of those names, or the unit, is a link or not a regular file. `uninstall` with no generated
    unit present removes nothing and says so; `uninstall --purge` removes those names whether or not a
    unit is present, because that is what the owner asked for. No record of who created what is kept.
  - *The unit that will run.* After `daemon-reload` and before `enable`, `start` or `restart`, the
    installer asks the manager what it loaded: the unit's file must be the generated one and it must
    have no drop-in overrides. Otherwise it stops, names the other file, and has started nothing.
    This also catches a manager that looks in a different config directory than the shell.
  - *Undo is `systemctl --user disable`.* It removes every link to the unit, including one the owner
    made by hand; that is the standard undo and is kept.
  - *Running it again changes nothing.* If the unit, the config and the running version already match,
    `install` restarts nothing and ends no session. It restarts only for a changed unit or an older
    running version, and says before asking that this ends the hosted sessions.
  - *It says what is true.* After starting, it waits up to 10 s and reports the service and the hub
    separately: "The Pi panel can now start sessions" only once the hub has accepted the daemon,
    otherwise the service's state, the hub's state and what to do. After a failed change it reports
    the state it then finds (files, enabled, running), never "restored" unchecked, and says that
    hosted sessions were ended. `status` shows hub and session lines only from the service's own
    process, and names a daemon running in a terminal as that.
  - *A refusal that will not fix itself does not loop.* `serve` exits `78` when it cannot start for a
    lasting reason (no config, config invalid, another daemon holds the lock, no usable node or pi),
    and the unit has `RestartPreventExitStatus=78`. A crash still restarts after 5 s.
  - *Before disturbing a running daemon*, `install` and `restart` run `pi --version` with the
    service's environment (10 s limit) and stop if it fails.
  - *Interrupting it* (Ctrl-C, a closed terminal) runs the same undo as a failure where it can; where
    it cannot, running `install` again finishes the job and `uninstall` removes it, and `status` shows
    the half-way state as it is. No two-person locking of `folders` edits.
  - *Lingering.* The notice says it stays on after uninstall. `loginctl enable-linger` is run without
    asking for a password; if it is refused the service stays installed and the command to run is
    printed.

## 12. Taking sessions over (`DESIGN.md` §§20–21)

`pi-rc takeover on` lets anyone who can use the Pi Remote panel list and reopen this profile's saved
sessions inside configured roots, including sessions never attached to the hub. The lists include the
start of the first user message. Turning takeover off leaves the original start and resume-by-record
commands in place. Restart or `/reload` old pi processes before using takeover. The count in `status`
is an age-based warning, not a lock or proof that every writer loaded the extension.

### Open and interrupted sessions

Whenever pi has a saved session file, `remote-control` listens on `$XDG_RUNTIME_DIR/pi-rc/live/<h>.sock`,
where `<h>` is the first 24 hex digits of SHA-256 of the session id. Without `XDG_RUNTIME_DIR` the
base is `/tmp/pi-rc-<uid>`. The directories are private (`0700`); a responding socket means the session
is open, whether or not it is attached or paired. Dead socket inodes are reclaimed. A terminal warns
on a collision; a hosted child exits rather than being reported ready. The extension marks subagent
children with saved sessions as well; it still does not attach them.

The extension atomically records a private marker (`0600`) in `<agentDir>/remote-control-live/`. Clean
quit and session replacement remove it; SIGHUP, SIGTERM and crashes leave it behind. In Pi 1.8's
interactive, RPC and print modes, the extension records the signal before Pi runs its shutdown hook.
`state.interrupted` lists at most 16 eligible, currently closed sessions with markers no more than
seven days old, newest first, as `{sessionId,name,preview,cwd,at}`. Resume and Dismiss consume the old
marker, not the session file or a new child's marker.

### Roots and found folders

With takeover on, the daemon adds every distinct real session cwd inside the configured roots to the
folder list. Roots need not contain sessions to appear; there is no need to add a folder within a root
by hand. Discovery scans the same session store as Recent, every 60 seconds and after daemon actions.
A configured root keeps its id; other folder ids are `d` plus the first 16 hex digits of SHA-256 of
its real path. The name is the last segment (`~` for home) and the displayed path is home-relative
where possible, with the same 512-character display bound as session rows. `state.folders` lists the
128 most recently used folders as
`{id,name,path,sessions,lastUsedAt,root?}` (`root:true` for a root, `lastUsedAt:0` when empty).
`state.foldersOmitted` is present only when there are more. The smaller `auth` frame still advertises
only configured roots. A `start` may name any folder in the advertised list; the daemon checks the
folder is still a directory at the same real path inside a root before spawning pi.

### Takeover daemon commands

The daemon advertises `"caps":["refresh","takeover"]` in `auth` when enabled. These commands use the
same `cmd` and `reply` envelopes as §4:

| `cmd` | `reply.data` |
|---|---|
| `{"t":"resume","sessionId":"…"}` | `{"sessionId":"…"}` once the same session is hosted |
| `{"t":"recent","cursor":"…"}` (omit cursor on the first page) | `{"sessions":[…],"next":"…"\|null,"partial":bool}` |
| `{"t":"dismiss_interrupted","sessionId":"…"}` | `{}` |
| `{"t":"folder_sessions","folder":"…","limit":n,"cursor":"…"}` (omit cursor on the first page) | `{"sessions":[…],"next":"…"\|null,"total":n}` |
| `{"t":"search","q":"…"}` | `{"sessions":[…],"partial":bool}` |
| `{"t":"move","sessionId":"…"}` | `{}` once the terminal accepts |

The daemon searches one level of cwd folders under its profile's default `<agentDir>/sessions/`, not
custom session directories. It checks the owner, regular non-link file, first-line pi header, unique
id and actual cwd. The cwd must resolve inside a configured root by path segments; the child runs
in that cwd, and its folder id identifies that exact cwd. `resume` can fail with `not_available`,
`in_use` or `busy`. The daemon rechecks the socket before launch and the child marks the file itself.
Takeover children get `PI_RC_TAKEOVER=1` in addition to `PI_RC=1` and `PI_RC_HOSTED=1`; the extension
attaches despite a saved `/rc off`, without changing it.

Recent returns eligible files of any age in descending mtime order. It returns at
most 1000 rows, 64 per page and 128 KiB per reply. The browsing scan is capped at 10,000 files and
5 seconds; if it stops early, the folder list, its counts (including `foldersOmitted`) and the
`folder_sessions` rows and `total` can be incomplete. Recent and Search report `partial` in this case.
The cap does not apply to resolving a specific session id. Cursors are opaque; each is valid on that
connection for 120 seconds from issuance. Rows are `{sessionId,name,preview,cwd,startedAt,lastUsedAt,open,hosted}`. The latest name
comes from the last 64 KiB and the first user message's preview from the first 64 KiB. Names and
previews can be null; cwd is display text, home-relative where possible. No file paths are sent.

`folder_sessions` pages through a single folder, with limit 1–50 and a cursor bound to that folder and
connection. `total` is the folder's eligible count in the snapshot. `search` uses 1–100 characters of
plain, case-insensitive substring matching over cached names, previews, displayed cwds and session
ids. It returns at most 50 rows, newest first, and `partial` when a scan limit was hit. Both commands
use the Recent row plus `folder` (its folder id); `open` and `hosted` are checked at reply time.

### Moving and taking

The daemon's same-user `daemon.sock` is under the same runtime base as `live/`. It takes one JSON
line and returns one line (`{"ok":true,"data":…}` or `{"ok":false,"error":"…"}`), at most 64 KiB
and 30 seconds. Its requests are `adopt {sessionId,file,pid}` (with optional `check:true` for eligibility
only), `release {sessionId}`, `hosted` for the picker, and `move_failed {sessionId,pid,reason}` for a
terminal to report a failed daemon-initiated move. Only local channels carry the file path and predecessor pid.

Daemon `move` works with a live terminal whether or not it is attached. The live socket first sends
its existing identity line (`{v:1,sessionId,pid,mode,file}`). The daemon verifies it and sends one
line `{"v":1,"t":"move"}`; the terminal replies `{"ok":true}` or `{"ok":false,"error":"…"}` and
closes the socket. A client that sends nothing still receives just the identity. The daemon publishes
`state.moves` of up to 16 `{sessionId,state,reason?}` rows: `waiting` after acceptance, `moving` after
adoption, `failed` for 60 seconds on failure, and removed when the session becomes hosted.

A Linux interactive agent advertises `session.caps` including `move`. The hub sends
`{"t":"cmd","reqId":"…","cmd":{"t":"move"}}`; the agent replies
`{"t":"reply","reqId":"…","ok":true,"data":{}}` on acceptance or the usual error reply (`busy`,
`blocked`, `no_daemon`, `not_available`). It then sends ephemeral `{"t":"move_state","state":"waiting"}`
and either `{"t":"move_state","state":"moving"}` or `{"t":"move_state","state":"failed","reason":"…"}`.
It refuses new panel prompts with `busy` while it waits for idle (up to 120 seconds, without aborting),
including prompts that resume from an asynchronous wait just before delivery. Local input or a
reported dialog can cancel the wait. `/rc settings` and dialogs reported by Pi's extension API block
Move and End. Pi's extension API does not expose built-in pickers (such as `/model` or `/resume`),
so Move or End may proceed through an open picker if the editor underneath it is empty and the
owner does not type. After the adoption receipt the agent rechecks idle, removes its marker and
shuts down without reopening prompt admission. The daemon checks both the original `/proc` start
time and the live socket, waits at most 15 seconds for the predecessor, and never signals that
terminal. It reopens the session only if the revalidated file has the same canonical path, device
and inode as the file it adopted.

`/rc take` lists the daemon's hosted sessions in a picker; `/rc take <id-prefix>` selects one directly.
The local terminal must be idle. The daemon asks the child over their private IPC pipe to verify its
session and check idle while closing admission to new work. If work already started or is queued, the
child refuses the take; after it acknowledges, panel prompts get `busy`. Without that acknowledgment
(for instance, from an older extension) the daemon does not send EOF. With it, the daemon sends stdin
EOF and waits for clean exit without signalling the child (15-second handoff limit). The terminal
switches to the returned file. If switching fails, the file remains offline and resumable. Neither
direction transfers unsent text, dialogs, shells or subagents. This is not a core writer lock: old
extensions and other unmanaged writers are invisible, and a manual terminal can open a session despite
the warning.

Run the fake-child daemon suite with `node --test test/remote-daemon/`. The separate takeover E2E uses
real RPC and TUI Pi with a scratch profile, a loopback hub and no model turns:
`node --test test/remote-daemon/takeover-e2e.mjs`. The original real-pi daemon suite remains available as
`node --test test/remote-daemon/e2e.test.mjs`.
