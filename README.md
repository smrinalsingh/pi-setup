# pi-setup

My personal [pi](https://pi.dev) setup, packaged so each machine gets the same extensions and update notices.
Public repo; provider and pairing settings stay local.

## What's in it

| Path | What |
|---|---|
| `extensions/cliproxyapi.ts` | Optional `cliproxy` provider. Discovers models live from the proxy host. `/cliproxy-refresh` |
| `extensions/websearch.ts` | `web_search` / `web_fetch` tools via CLIProxyAPI (Claude and Codex backends) |
| `extensions/setup-check.ts` | Warns at startup if this machine drifted from `config/setup.json`. `/pi-setup` |
| `extensions/remote-control.ts` | Pi Remote agent: `/rc` attaches a session to the Home Assistant hub so it can be watched and driven from a browser. See below |
| `extensions/idle-compact.ts` | Compacts large idle sessions using the still-warm prompt cache. [`/idle-compact`](docs/idle-compact.md) |
| `extensions/image-paste.ts` | Turns pasted image files or clipboard pixels into `[Image N]` markers and real prompt attachments. [Image paste](docs/image-paste.md) |
| `skills/` | `cliproxy-add-provider-models`, `pi-setup-release` |
| `data/cliproxy-model-meta.json` | Per-model metadata (context, thinking levels, cost) for proxy models |
| `config/setup.json` | Packages to install, settings to seed, hermes-memory config |
| `bootstrap.mjs` | Installs or re-syncs a machine. `bootstrap.sh` is a Bash wrapper |

Bootstrap also installs `npm:pi-hermes-memory` (memory), `git:github.com/smrinalsingh/pi-droid-ui`
(theme/UI) and `npm:pi-subagents` (delegation).

**Not synced:** the CLIProxy key (`~/.pi/agent/cliproxy.json`), `auth.json`, memory and session
databases, caches. Each machine has its own.

## New machine

Needs `pi`, `git`, `gh` and `node` on PATH. Both repos are public.

Bash:

```bash
gh auth login && gh auth setup-git && pi install git:github.com/smrinalsingh/pi-setup &&
  node "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/git/github.com/smrinalsingh/pi-setup/bootstrap.mjs"
```

PowerShell:

```powershell
gh auth login
gh auth setup-git
pi install git:github.com/smrinalsingh/pi-setup
$agentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME '.pi\agent' }
node (Join-Path $agentDir 'git\github.com\smrinalsingh\pi-setup\bootstrap.mjs')
```

If PowerShell's policy blocks `pi.ps1`, `pi.cmd install git:github.com/smrinalsingh/pi-setup` does the same.

If you set `PI_CODING_AGENT_DIR`, use an absolute path in these examples. Add `--proxy` to the Node command
only on a machine that uses CLIProxy. It asks for the URL and key (without echoing the key) if the machine
is not already configured. Both `baseUrl` and `apiKey` must be in the machine's `cliproxy.json`; on that
machine `CLIPROXY_BASE_URL` and `CLIPROXY_API_KEY` can override them at runtime.
Setup looks only at the agent directory in use, while a pi started
with another agent directory on a machine that has the default file still gets the provider if the
agent directory in use has no key. A key-only file there needs its own `baseUrl`.

### Windows

Use native pi, Git for Windows and Windows Terminal. Setup with your own providers, Droid UI, idle
compaction and attaching a terminal session to Pi Remote are available. The Linux `pi-rc` service,
background shells, sending files to Pi Remote and the remote subagent view are not available on Windows.
Pi's stock Bash and `!` still work with Git for Windows. On Windows, `cliproxy.json` is protected only
by the profile folder's permissions.

## Making changes (from any machine)

All machines load the package from pi's git checkout (`~/.pi/agent/git/github.com/smrinalsingh/…`).
Don't edit that checkout: `pi update` resets it to the remote. Work in a normal clone instead:

```bash
gh repo clone smrinalsingh/pi-setup ~/projects/pi-setup   # once
cd ~/projects/pi-setup
# edit…, then bump "version" in package.json and add a CHANGELOG.md entry
git commit -am "…" && git push
pi update --extensions                                    # this machine too
```

On every other machine, the next pi start shows **Package Updates Available** → run
`pi update --extensions`, then restart pi. The changelog is shown on the restart after the
version bump.

The same applies to `pi-droid-ui` (dev clone `~/projects/pi-droid-ui`).

If a change touches `config/setup.json` (new package, hermes config, …), the `setup-check` warning
after updating tells you to re-run:

```bash
bash ~/.pi/agent/git/github.com/smrinalsingh/pi-setup/bootstrap.sh
```

Theme and image settings are only seeded when missing, as are the default provider and model on proxy
machines. Use `--force-settings` to reset the applicable settings to the repo values.

## Remote control (Pi Remote)

`extensions/remote-control.ts` is the agent half of Pi Remote. The hub is a Home Assistant add-on
on the LAN; the browser UI is the **Pi** panel in Home Assistant. `/rc` attaches the current pi session
to the hub so it shows up there as device → project folder → session, with the live transcript,
tool output and a context breakdown, and you can send prompts, steer, abort, compact, rename and switch
model or thinking level from the browser. The agent always dials out; nothing listens on this machine.
To also **start** sessions from the panel when no one is at the machine, see [pi-rc](#pi-rc).

- **Pair once per device:** in Home Assistant open Pi → Devices → Add device and copy the TLS
  command into pi. It looks like `/rc pair https://hub.example:8378#sha256/PIN CODE`. Keep the whole
  `#sha256/…` part: pi requires it for HTTPS and checks the hub's key before sending a pairing code,
  device token or session data. The pin, not the hostname or a certificate authority, identifies the
  hub, so you can change the host and port to a forward or tunnel without changing the pin.
  `/rc pair CODE` reuses the saved hub address and pin; pairing also attaches the current session.
  To switch a plain pairing to TLS, create a new code and use the full TLS command. You can delete the
  old device entry in Devices. If you reset the hub's TLS key, copy a fresh TLS pairing command.
- **From anywhere:** if Add device offers this command, copy it instead (for example,
  `/rc pair wss://pi.example.com#sha256/PIN XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX`). The tunnel needs
  that command's 26-character pairing ticket, not the 8-character LAN code. Direct HTTP or HTTPS
  accepts either form. No extra client or open router port is needed. The public WebSocket uses
  normal HTTPS certificate checks and admits clients with a short-lived proof derived from the
  pairing ticket or device token. Inside it, pi still checks the hub's pinned key. The ticket, token
  and session data stay inside TLS.
- `/rc` attaches this session (or shows the status line when attached). `/rc off` detaches it,
  `/rc on` attaches it again. The choice is remembered in the session, so resume and `/reload` keep it.
- `/rc status` shows connection, hub, device, session, viewers and the last error, including whether the
  pairing uses direct TLS, TLS via a tunnel (both with an abbreviated pin), or plain HTTP.
- `/rc auto on` attaches every new interactive session automatically (`/rc auto off` to stop).
- `/rc settings` opens a small panel with both switches. `/rc unpair` forgets the device.
- `pi --rc` or `PI_RC=1` attaches a session at start; `PI_RC=0` never attaches at start. `pi -p` and
  JSON mode never connect. Subagent children run in RPC mode, and a forked child inherits its parent's
  session (including the `/rc` choice); pi-subagents sets `PI_SUBAGENT_CHILD=1` for them, and that
  keeps them out of the hub.
- The footer shows `rc ●` (connected, plus the viewer count), `rc ○` (connecting) or `rc ✗`
  (rejected: pair again). A hub that is down only changes the footer; pi keeps working.
- Credentials (device id and token) live in `~/.pi/agent/remote-control.json`, mode 0600, per machine.
  They are never printed and are not synced by this repo.
- Extension slash commands run from the browser even while pi is working; skills and prompt templates
  are expanded and queued when pi is busy. The panel opens its own controls for built-ins such as
  `/model`, `/name`, `/tree`, and `/clone`; `/new` and `/resume` require a device daemon. `/rc`, `/settings`,
  and other terminal-only commands cannot be sent from the hub.
- With Pi Remote add-on 0.12.0 or later, the panel shows waiting steers and follow-ups (up to 20, with
  the full count). **Stop & send** stops the current reply and sends the waiting texts in order as one
  regular user message with the retained images that line up with the queue. **Images not resent** is
  a separate note, not part of the message. In the terminal, Esc does the same even when detached,
  without changing your draft; Alt+Up instead takes the messages back for editing. Messages held
  during compaction still use pi's usual behavior, and an input handled by another extension can
  briefly appear in the waiting list.
- A browser prompt or subagent answer sent to pi counts as an owner message for the [Shells](#shells) turn
  budget. A refused prompt, `/compact` or `/name` does not reset it.
- The panel can answer standard extension dialogs (select, confirm, input, editor) in `pi-rc` hosted
  sessions. In a pi **1.8.0** terminal session, the first answer from the panel or the terminal wins;
  multiline editors are read-only in the panel. Custom terminal screens and `/rc` dialogs are not
  offered.
- Compaction from the browser answers as soon as it has started; the session shows "compacting" until it
  finishes (also for automatic compaction), and a failure appears in the transcript as "Compaction failed".
- `/rc on` and `/rc` attach only interactive (TUI) and RPC sessions.
- **Terminal presence:** while connected to a hub that advertises `presence`, typing or pasting in the
  TUI sends just `{"t":"seen"}`: immediately on the first input, then at most once every 20 seconds.
  The hub treats the session as present for 120 seconds after receipt, so it can suppress notifications.
  No key data is sent. Remote prompts, terminal reports (including focus and mouse) and RPC sessions never count.
- **Shells:** on a hub that supports them, the panel lists this session's background commands and monitors.
  You can read their recent output or stop a job. Stopping sends nothing to the model and does not reset its wake budget.
- **Subagents** (with [pi-subagents](https://github.com/nicobailon/pi-subagents) installed, and a hub that
  supports it): the session's page lists the runs this session delegated (background runs, workflows and
  their children, and foreground runs while they run) with their state, the step's model, open tool,
  turns, tokens and attention, plus the children's supervisor questions. From the browser you can read a
  child's transcript, steer it, pause, resume or stop a run, and answer a question: the answer is sent to
  this session as a message that asks the model to pass it on with `subagent_supervisor`, since
  pi-subagents has no other way to reply. A run must be listed by pi-subagents' session RPC, launched for
  this session, or recorded in this session's persisted journal **and** name this session in its own status.
  Foreground progress alone is display only. Ownership and the paths needed by an action are checked again
  before the agent acts or serves a transcript. A workflow
  can group those runs but cannot grant access to another child. Requests copied into a fork do not grant
  access to the original session's runs. A dead runner still marked running shows as `lost`, with no controls.
  Steer and Stop require the device's `steerRun` or `stopRun` policy to be `auto` both at extension load and
  at use (the default); `confirm` and `forbid` cannot be overridden by the browser. A steer is reported as
  delivered only on a delivery receipt. `/rc status` adds a line like `Agents: 2 running, 1 needs attention`.
  Run files are never scanned: reads are async, bounded and reject symlinks and non-regular files. Detached
  sessions don't poll runs or report them.
- **Plain HTTP is for a trusted LAN or VPN only.** If the hub still offers it, the plain command is
  `/rc pair http://hub.example:8377 CODE`. Pairing codes, device tokens and session content are all
  readable on that connection; use pinned TLS on untrusted networks. The hub refuses browser-style
  requests on the agent port; this extension sends no `Origin` header and follows no redirects. Text
  the hub sends that is shown in the terminal (hub name, errors) has control characters removed.
  `/rc status` shows the attached connection's transport. Other attached sessions detach from their
  old pairing when they detect a re-pair and try to reconnect with the newly saved pairing.

Tests: `node --test test/remote-control/` (unit tests and loopback TLS tests) and
`node --test test/remote-control/tls-proof.mjs` (real pi pairing against loopback, no model turns).
The TLS tests generate a self-signed P-256 certificate with OpenSSL when available.
`node test/remote-control/e2e.mjs` runs real pi against a local fake hub, via RPC and a Python 3 POSIX
pseudo-terminal for the terminal-presence check, and makes a few tiny model calls.
Its subagent steps load pi-subagents from `~/.pi/agent/npm/node_modules/pi-subagents` (or
`PI_SUBAGENTS_PACKAGE`) into a throwaway agent dir with its own `PI_SUBAGENTS_TEMP_ROOT`, so they never see
or touch real runs; `--skip-subagents` / `--only-subagents` run one part. Live process cleanup uses Linux
`/proc` and Python 3’s pidfd support so a recycled numeric PID cannot receive a test signal. Runner
scenarios skip with a reason if safe cleanup is unavailable; the extension itself does not use Python.

### Files in the panel

On a paired device, `send_file` lets the agent share a screenshot, chart, report or other file (up to
32 MiB) in the session transcript. Sending makes a private copy, not an upload: the bytes stay on the
machine until the panel requests a thumbnail or you tap to open the file. Download is a separate button.
Images, PDFs, text, Markdown (formatted) and HTML open in the panel. HTML is shown as a still page: inline
CSS, inline SVG and `data:` images work; scripts, links and outside resources do nothing.
Copies live in `<agentDir>/remote-control-files/` (normally `~/.pi/agent/remote-control-files/`). Each
send prunes copies unused for 30 days, then the least recently used copies to stay within 512 MiB.
Deleting that directory is safe: old cards can no longer open their files, but originals are untouched.

With the Pi Remote add-on 0.8.0 or later, the panel also shows images from your own messages, including
ones pasted into the terminal. These come from the current session branch as pi saved them, not from a
private copy, so they also work on Windows. The panel can open the first 12 images of each message.

With the Pi Remote add-on 0.10.0 or later, **Files** in the session menu lists files touched by pi's
built-in `read`, `write`, and `edit` tools, and `send_file` copies, on the current branch. Image reads
open the image saved with that tool result; other file links open the entire file as it is now, without
making a copy. Successful edits also show pi's patch in the tool row.

### Going back and branching from the panel

With the Pi Remote add-on 0.7.0 or later, your own messages in the panel offer what `/tree` and `/fork` do
in the terminal. Only while pi is idle (not working, not compacting, nothing queued):

- **Edit from here** goes back to just before that message and puts its text and images (up to 6 MiB) in
  the panel's composer. Sending makes a new version; the old one stays in the session file. Going back writes
  nothing: if pi restarts before you send, the session is back where it was.
- **Versions**: a message with other versions shows how many; you can list them (the one shown and the newest others, 20 in all) and switch to
  one, which shows that version as it ended. No branch summary is ever made.
- **Branch** makes a new session that ends just before that message, with the message in its composer. pi
  continues in the new session; the old one stays in the list and can be resumed. Like a terminal `/fork`,
  it closes the old session, so its [shell jobs](#shells) are stopped. The new session tells the hub which
  session and message it came from (for a session forked before this, only the session).
- Files on disk are never undone by any of these.
- One at a time: while one of these is still running, another one (or a prompt from the panel) is refused
  with "pi is still working on the last request.", also after "pi did not answer in time".
- A branch made from the panel stays attached to the hub even if the session was attached only by a later
  `/rc on`. If pi cannot write the new session file (a full disk), pi in the terminal exits; the session on
  disk is intact and can be resumed.
- Internally the agent reaches pi's tree and fork functions through a hidden `/rc-tree` command guarded by a
  random token (under whatever name pi gives it if another extension uses the same one); typing it does
  nothing, it never becomes a prompt, and the panel can neither list nor send it.

## pi-rc

`/rc` shares a session you have already opened. `pi-rc` is optional: it runs a Linux **user service**
that lets the panel start pi without an open terminal. Install it separately on each machine you want to host sessions.

1. Pair the machine first: in Home Assistant go to **Pi → Devices → Add device**, then enter `/rc pair <url> <code>` in pi.
2. Run the [new-machine bootstrap](#new-machine) (on an existing machine: `pi update --extensions`, then
   `bash ~/.pi/agent/git/github.com/smrinalsingh/pi-setup/bootstrap.sh`). It links `~/.local/bin/pi-rc` to
   the git-installed package; if needed, run `export PATH="$PATH:$HOME/.local/bin"` in your shell. It does not replace `pi` or edit your shell profile.
3. From your normal login, **not sudo**, name the existing folders where the panel may start sessions:
   ```sh
   pi-rc install ~/projects/app ~/notes
   ```
   Read the notice, then type `INSTALL` (`--yes` skips the question for scripts). This enables and starts
   `pi-rc.service` and enables lingering so it can run after logout and boot. If policy refuses lingering,
   run the `sudo loginctl enable-linger …` command it prints. Lingering does not wake a sleeping laptop
   or unlock an encrypted home. The service gets its own PATH and reads your pi config; shell-only provider
   keys, SSH agents and interactive secret helpers may not be available to it.
4. In the Pi panel choose the machine and folder to start a session. You can return to a session the daemon
   started if pi saved a transcript. By default, the daemon closes hosted sessions after 10 continuously idle
   minutes, even if the panel is open. Waiting dialogs, running shells or subagents, and armed idle compaction
   keep a session open. Change `idleCloseMinutes` in `remote-daemon.json` (0 turns closing off); check it with
   `pi-rc status`. Terminal sessions are not closed by this rule. Don't resume the same session in a terminal
   and on the panel at the same time.

**What you are allowing:** Any Home Assistant admin (anyone who can open the Pi panel) can start pi on this
machine **as you**, at any time, with no one at it. Without the service they can only drive sessions you chose
to attach. The folder list is where sessions **start**, not a fence: a prompt can run commands and read or
change files anywhere your account can. Real containment needs a separate account, container or VM. A compromised
hub has the same power as an admin. Notification replies and MQTT cannot start sessions. The connection carries
the device token over plain `ws://`: someone who can read or redirect that traffic could drive attached sessions
and, with this service, start sessions too. Use a trusted LAN or VPN, **not an untrusted network**.
Removing or changing the pairing, or having it refused by the hub, ends hosted sessions. The daemon waits
for a valid pairing and reconnects without a service restart.

```sh
pi-rc status                      # service, connection, folders, sessions, versions, lingering
pi-rc folders list
pi-rc folders add ~/projects/new
pi-rc folders remove ~/notes      # picked up live; keep at least one folder
pi-rc restart                     # ends hosted sessions; their files stay
pi-rc uninstall                   # stop, disable, remove config/unit; keep the record for resume
pi-rc uninstall --purge           # also forget daemon bookkeeping, never pairing or transcripts
```

Both uninstall forms keep `remote-control.json` in the agent directory and all session files in their original
locations. With no generated unit, plain uninstall removes nothing; `--purge` removes the daemon’s config,
resume record, status and PID files even then. Neither turns off lingering, which other services may need.
Re-running install replaces the folder list without restarting. A changed unit or an older running daemon
requires a restart and ends hosted sessions. `pi-rc serve` runs it in the foreground with the same config;
only one daemon can run per agent directory. For logs: `journalctl --user -u pi-rc.service`.

`pi-rc` tries pi’s managed node (`${XDG_DATA_HOME:-$HOME/.local/share}/pi-node/current/bin/node`), then `node`
on PATH. Use a standard Node 22.19+ that can strip TypeScript, not a distribution build without that feature.
The service uses stable launcher paths, never a numbered release. `pi update --extensions` replaces the package
code, not a running daemon. Finish your hosted work and run **`pi-rc restart`** to load the update; `pi-rc status`,
`/rc status` and the startup check tell you when the versions differ.

If you prefer to type `pi rc` in an interactive shell, add this function yourself (other arguments still go to pi):

```sh
pi() {
  if [ "${1-}" = rc ]; then shift; command pi-rc "$@"; else command pi "$@"; fi
}
```

## Shells

Use `shell_job` instead of `bash` for a command that should keep running while pi does other work.
Run the foreground command itself, **without** `&` or `nohup`. Start returns `{id, name, pid, wake}`
without waiting for output. The default is one completion wake; don't sleep or poll.

| Example | `shell_job` arguments |
|---|---|
| Background build; report the result | `{"action":"start","name":"build","command":"npm run build"}` |
| Quiet dev server | `{"action":"start","name":"dev","command":"npm run dev","wake":"none"}` |
| Monitor matching stdout, for up to an hour | `{"action":"start","name":"watch","command":"npm run watch","wake":"lines","match":"ERROR","timeout":3600}` |

`{"action":"list"}` shows running jobs and the last 20 finished ones. `{"action":"read","id":"s1"}`
reads the last 50 lines; pass `lines` (1–400) or the returned `cursor` to read new output in pages.
`dropped: true` means output was lost to a storage limit, or the cursor predates the retained tail.
`{"action":"stop","id":"s1"}` waits for the group to end. `/shells` gives the owner the same list:
Enter follows the selected tail; `x`, then `y`, stops it. With pi-droid-ui 0.1.2 the count shares the
agents row; Down on an empty prompt opens agents first, otherwise shells.

- Up to eight commands run per parent TUI or RPC session on POSIX. Commands use pi's configured local
  bash shell, prefix and environment, with no stdin or terminal. **A `tool_call` guard matching `bash`
  does not guard `shell_job`.** Inspect `shell_job` starts too if commands require approval.
- stdout and stderr share a private raw log (64 MiB per job); reads show a sanitised 256 KiB tail.
  A monitor wakes only for stdout, gathered for one second, at most once per ten seconds. Its 30th
  line notice is the last; its exit report replaces any lines still waiting. A wake is at most 4000
  characters across all jobs, with monitor lines cut to 500 characters and the last 20 exit lines to
  200 each. Use `read` for the retained output. Regexes see at most 500 characters per line;
  a matcher exceeding its execution budget stops that monitor, not pi.
- All jobs together can start **50 automatic turns between owner prompts**, including jobs the model
  starts in those turns. `/reload` keeps the count. Once it is spent, notices still reach the transcript;
  the first says why no turn started. Terminal and RPC owner input (even a queued steer) reset the count;
  so do owner prompts delivered by Pi Remote. Other extensions' unattributed user messages and custom wakes do not.
- Wakes label output as data and wait for the turn to settle and pi to be idle. After Esc aborts a
  turn, they append without starting another until the next owner prompt. Esc during retry back-off
  or compaction cancels that operation; a held event may be delivered afterwards. If manual
  compaction interrupts an active turn, shells append after compaction without restarting the model.
  Delivery stops as soon as shells receives `session_shutdown`; pi exposes no earlier shutdown flag
  while another extension's preceding shutdown handler runs.
- Esc doesn't kill jobs. `/reload` rebinds them; if the extension is removed or the reload fails, jobs
  can run unseen for 60 seconds before the old owner stops them and deletes their logs. New/switch/resume, fork and normal quit stop the old session's
  jobs and remove its logs. Nothing is restored from disk. The returned `pid` is the process-group
  leader; a stop sends TERM, then KILL after at most five seconds of grace. A shell that exits leaving
  descendants in its group is cleaned up too. Processes that deliberately leave the group (e.g. with
  `setsid`) and hard crashes aren't a containment guarantee. Use tmux or systemd for work meant to
  outlive pi. After a hard kill of pi, a job's private log file may be left in the temp directory.
  After a package update, restart pi (not just `/reload`) to use the new job runner.
  There is no shell tool in print/JSON mode or subagent children.
- Other extensions can get the current view with
  `globalThis[Symbol.for("pi-setup.shells.v1")]?.get(ctx.sessionManager)`:
  `list()`, `read(id, {lines, cursor})`, `stop(id)`, and `subscribe(listener)` (returns unsubscribe).

Tests: `node --test test/shells/` and `node test/shells/e2e.mjs`. The latter runs sandboxed real pi via
RPC and a Python 3 POSIX pseudo-terminal on Linux, loads the sibling `pi-droid-ui` checkout for the
footer test, and makes one tiny conversation through the configured CLIProxy Haiku model. Pass
`--offline-only` for the deterministic cases without that conversation. [Full contract](docs/shells.md).

## Testing a change before pushing

Don't run `pi -e ~/projects/pi-setup` with your normal config: the git-installed copy also
loads (different package identity), so every tool would register twice. Use a throwaway agent dir:

```bash
PI_CODING_AGENT_DIR=$(mktemp -d) pi -e ~/projects/pi-setup --model cliproxy/claude-sonnet-5-5
```

The extensions still read `~/.pi/agent/cliproxy.json` for the key, so the provider works there.
