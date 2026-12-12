# Changelog

Pi shows entries newer than the last-seen version after `pi update --extensions`.
Bump `version` in package.json with every change you want announced.

## [0.21.1] - 2026-12-12

- gpt-6.3-astra takes the xhigh and max thinking levels. Pi's built-in catalog does not know this model yet, so it was limited to high.

## [0.21.0] - 2026-12-12

Pi Remote (needs add-on 0.19.0):
- Attach files of up to 25 MiB from the panel. Pi gets their paths in a private session inbox, and the message shows clickable cards. Supported images still go into the message as images.
- A send whose reply was lost is checked with pi before it can be sent again, so a retry cannot deliver it twice.
- Star a model or a thinking level in the panel's model picker to make it the default for new sessions on that machine. The current session is not changed.

## [0.20.0] - 2026-12-11

Pi Remote (needs add-on 0.16.0; run `pi-rc restart` after updating):
- **Hosted sessions close when idle.** A session the daemon runs closes after 10 idle minutes
  (`idleCloseMinutes` in `remote-daemon.json`, 0 = off). It stays open while pi is working, a dialog is open,
  a shell job or subagent run is still going, or idle compaction is pending. Closed sessions stay saved and
  resume from Recent, their folder or search. Terminal sessions are never closed.
- New installs get `capacity: 16`.

## [0.17.0] - 2026-12-09

Pi Remote (needs add-on 0.13.0):
- **Built-in commands open the panel's own screens.** `/model`, `/thinking`, `/tree`, `/fork`, `/name`,
  `/compact`, `/new`, `/resume`, `/quit`, `/session` and `/copy` open the matching panel UI instead of
  "only works in the terminal". `/clone` is new. The rest (`/settings`, `/login`, `/rc` …) stay
  terminal-only.
- **Answer pi's questions from the panel.** When a command or tool asks something (pick from a list,
  yes/no, a line of text, an editor), the panel shows it as a sheet and your answer goes back to pi;
  whichever of the panel and the terminal answers first wins. Works in background sessions and, on pi
  1.8.0, in terminal sessions (a multi-line editor there is shown read-only). Home Assistant notifies
  "Pi needs an answer". `/rc`'s own dialogs never appear in the panel.
- **Encrypted connections with a pinned key.** Pair with the TLS command from Add device
  (`/rc pair https://…:8378#sha256/… <code>`): every connection then checks the hub's key before sending
  anything, so pairing codes, tokens and sessions are encrypted end to end and nobody can pose as the hub,
  also through tunnels and port forwards (use the forward's address and keep the `#sha256/…` part).
  `/rc status` and `pi-rc status` show which transport is in use. Plain `http://` still works on your LAN.
- Restart `pi-rc` (`systemctl --user restart pi-rc`) to get dialogs and TLS in background sessions.

## [0.16.0] - 2026-12-08

Pi Remote (with add-on 0.12.0):
- **Waiting messages are visible.** A message sent while pi is busy shows at once as a faded bubble at the
  end of the chat ("Steer · after the current tool" or "Queued · after this run"), including messages typed
  in the terminal. When pi delivers it, the real message takes its place.
- **Stop sends what is waiting.** Stopping a reply while messages wait (the panel's Stop, which now reads
  "Stop & send", or Esc in the terminal, attached to Pi Remote or not) sends them straight away as one
  message, in order, with their images, instead of dropping them into the terminal's input box or leaving
  them stuck in a background session's queue. Your draft in the terminal stays as it was. Restart `pi-rc`
  (`systemctl --user restart pi-rc`) for background sessions to get this.
- **Costs show for proxy models.** `cliproxy` models now carry pi's list prices where pi knows the model
  (Claude, GPT, Gemini …), so the cost under each reply, in the footer and in Pi Remote shows what the
  tokens would cost at API prices, even though the proxy is subscription-backed. Models pi has no price for
  still show $0.00, and replies from before this change keep their $0.00.

## [0.15.1] - 2026-12-05

- **Fewer empty turns after background commands.** When a `shell_job` finishes while pi is busy and the
  model then reads that job itself, its exit report is no longer sent afterwards (it only repeated what the
  model had seen and started a turn with nothing to do). Warnings about lost jobs are still sent.
- **Pi Remote** (with add-on 0.11.2): shell events and other extension notices are one collapsed line
  titled like the terminal's ("suites (s3) exited (0) after 41s"), the text behind a chevron.

## [0.15.0] - 2026-12-05

Pi Remote (needs add-on 0.11.0):
- **Every session in the sidebar, by folder** (`pi-rc takeover on`). The folders you gave pi-rc are now
  roots: every folder inside them that has sessions gets its own sidebar group, newest first, with no age
  limit (the 30-day cutoff is gone). Each group pages through its sessions; search covers them all.
  Tapping a row opens, resumes or (for a session still in a terminal) moves it here.
- **Move for terminals that aren't attached.** A terminal pi that never ran `/rc` can still be moved to
  pi-rc from the panel; it hands over after its current turn and quits with "Moved to Pi Remote".
- **Detach and End** for terminal sessions attached to Pi Remote. Detach disconnects this run (your `/rc`
  setting is unchanged; `/rc on` attaches again). End waits for the current turn and any `!` command,
  never cuts it off, then quits pi with "Ended from Pi Remote." It refuses while a dialog is open or
  you're typing.

## [0.14.0] - 2026-12-05

Pi Remote (needs add-on 0.10.0):
- **Files the tools touched.** A `read` of an image shows that image on its row (served from the session
  file, nothing copied). A `read`, `write` or `edit` of any other file gets a file chip that opens the file
  as it is now on the machine (checked for changes while it streams). An `edit` shows its real diff. A new
  Files sheet (session `⋯` menu) lists every file the session read, wrote, edited or sent, grouped by path.
  See `docs/tool-files.md`.
- **Taking sessions over** (`pi-rc takeover on`, Linux). Every pi session now marks itself as open (a live
  socket under `$XDG_RUNTIME_DIR/pi-rc/live` and a marker in `<agentDir>/remote-control-live`), so the
  daemon never opens a session another pi still has.
  - Resume any session whose folder is inside one of pi-rc's folders, including ones started in a
    terminal, from the panel (offline session menu or banner).
  - Recent: a searchable list of the machine's sessions from the last 30 days.
  - Interrupted: sessions that were open when a terminal closed, pi crashed or the machine went down are
    listed at the top of the panel with one-tap Resume.
  - Move to pi-rc: a terminal session hands itself to the daemon after its current turn; the terminal pi
    quits with "Moved to Pi Remote".
  - `/rc take`: pull a hosted session back into this terminal.
  - pi processes started before this version mark nothing until they are restarted or `/reload`ed;
    `pi-rc status` warns about them.

## [0.13.0] - 2026-12-04

- Pi Remote shows the images in your own messages (needs add-on 0.8.0). A message with images (pasted in
  the terminal, attached in the panel, or sent any other way) carries one entry per image; the panel draws
  thumbnails and opens them in its file viewer. The bytes are read from the session file when the panel
  asks, only for images of messages on the current branch; nothing is copied to disk, and it works where
  `send_file` is switched off (Windows). Older messages of a session show their images too.

## [0.12.0] - 2026-12-04

- New extension `image-paste`: an image pasted into the terminal prompt becomes `[Image N]` at the cursor
  and a real image attached to the message (pi alone only types a temp file's path). Works for a copied
  image file, copied image data (a screenshot, a selection in an image editor) and a pasted or dragged
  path, on Linux (`wl-paste` / `xclip`) and on Windows and macOS (pi's own clipboard reader).
  - Keys: pi's paste-image key (Ctrl+V; Alt+V on Windows) reads the clipboard; a terminal paste that is
    entirely image paths is taken too; on Windows Terminal, Ctrl+V with image data works when the terminal
    sends an empty paste. The paste-image key needs pi-droid-ui 0.1.6.
  - A number names one image for the whole pi run and never collides with markers already in the
    session's history. Deleting a marker leaves its image out. Ordinary text paste is unchanged, and a
    path typed by hand is never read.
  - Limits: 20 MiB and 50 megapixels per image, 8 files per paste, 20 images held. UNC paths, device
    paths and remote file URLs are never opened. Over SSH the clipboard and the files are the remote
    machine's. See `docs/image-paste.md`.

## [0.11.0] - 2026-12-04

- The setup installs on any machine, native Windows included, and no longer carries addresses or machine
  names from one network.
  - New `bootstrap.mjs` (Node, no bash): `pi install git:github.com/smrinalsingh/pi-setup`, then
    `node <agent dir>/git/github.com/smrinalsingh/pi-setup/bootstrap.mjs`. `bootstrap.sh` still works and
    runs it. `npm:pi-subagents` is now in the package list.
  - The model proxy is a per-machine choice. A machine uses it only when its own `cliproxy.json` has a key
    and a URL (`bootstrap.mjs --proxy` asks for them). Without it there is no `cliproxy` provider, no
    `web_search` / `web_fetch`, no warning, and setup leaves the provider, model and memory-model settings
    alone. There is no built-in proxy or hub address any more: the first `/rc pair` on a machine needs the
    hub URL.
  - On Windows the features that depend on POSIX are switched off instead of half-working: background
    shells (`shell_job`, Ctrl+B; pi's own `bash` and `!` are untouched), `send_file`, the subagent view in
    Pi Remote, and `pi-rc`. The Droid UI, idle compaction and attaching a session to Pi Remote work as
    elsewhere. See "Windows" in the README.
  - Machines already set up need no new bootstrap and no new pairing: an existing `cliproxy.json` and hub
    pairing keep working. Restart `pi-rc` when no hosted session is open, as after any update.
- The proxy key can no longer appear in a notice or a web tool result: it is replaced with `[key]` in any
  error text, a key or URL with control characters is refused, and `cliproxy.json` is written as a private
  file and then renamed into place.

## [0.10.2] - 2026-12-04

- `/idle-compact` suggests what can come next: `on`, `off` and `min <tokens>` with a line each, and common
  sizes after `min `.

## [0.10.1] - 2026-12-04

- `idle-compact`, two things a trial on a real session showed:
  - Typing no longer throws the timer away. A key press or a slash command (including `/idle-compact`
    itself, which used to report "no timer") stops a summary or a compaction that is in progress, but the
    timer stays; when it comes due within 60 seconds of your last key press it waits until 60 seconds after
    it, never past the latest time. A real prompt, `!command`, a model or thinking change still cancel it.
  - No summary request is sent when pi would have nothing to compact (a conversation smaller than the part
    pi keeps). Before, the request was paid for and the terminal then showed
    `Error: Compaction failed: Nothing to compact (session too small)`.

## [0.10.0] - 2026-12-03

- New extension `idle-compact`: a large session left idle is compacted shortly before its one-hour prompt
  cache expires, so coming back later does not start with a full-price read of the whole conversation.
  54 minutes after the last model request was sent, the extension repeats that request exactly, with one
  summarising instruction added, so the provider reads it from the still-warm cache; the summary is then
  saved through pi's own compaction (pi keeps the recent part as always; the full history stays in the
  session file). On by default in terminal and hosted sessions, from 200,000 tokens of context or half the
  model's window if that is smaller. Claude models through the Anthropic request format only.
  - It never costs a full-price summary twice: a summary request that did not read at least 80% from the
    cache is thrown away and turns the feature off for that session; so do two attempts in a row that did
    not end in a compaction. Nothing is sent later than 58 minutes after the request, or when the cache
    writes seen were not one-hour writes.
  - Your input wins: typing, a prompt from the terminal or from Pi Remote, a wake or a session change cancels
    the summary request or the compaction in progress and leaves the session as it was.
  - Quiet in Pi Remote: no `compacting` status and no notification; the panel gets the new transcript and
    one note ("Compacted while idle, before the prompt cache expired (312k → 24k tokens). …").
  - `/idle-compact` shows whether a timer is set, when it is due and why the last attempt did not arm or
    commit; `/idle-compact on|off`, `/idle-compact min <tokens>`. See `docs/idle-compact.md` for the limits:
    other extensions' compaction hooks (the memory flush) still run, a turn starting in the same instant can
    race the save, and the one-hour lifetime is what the proxy reports.

## [0.9.1] - 2026-12-03

- Remote control: a message's versions are found in real sessions. pi writes a system-prompt entry before a
  user message whenever the prompt changed since the last turn, so two versions of a message rarely share a
  parent entry; 0.9.0 grouped by parent and showed no "2 versions" marker. They are now grouped by the
  nearest conversation message above them.

## [0.9.0] - 2026-12-03

- Remote control: from Pi Remote (add-on 0.7.0) you can go back to before one of your messages and send it
  again differently ("Edit from here"), branch a new session from that point, list a message's other
  versions and switch between them. These are pi's `/tree` and `/fork`, driven from the panel. A branch tells
  the hub where it came from, so the panel can show "from <session>" and a marker on the source message;
  this is also recorded for `/fork` and `/clone` in the terminal.
  Files on disk are never undone. A go-back is not saved until you send a message. A branch closes the
  session it was made from (its shell jobs are stopped) and pi continues in the new one. Only one such
  operation runs at a time, and none while pi is working.
- Remote control: a message you send now reaches the panel with pi's own entry id.
- `pi-rc`: follows a hosted session that was branched (the hub hints, and the daemon also checks its children
  by itself); the session from before the branch stays resumable. Restart `pi-rc` to load this.

## [0.8.0] - 2026-12-03

- Shells: a running foreground command can be moved to the background, as in Claude Code. **Ctrl+B** (or
  `/shells bg`, for tmux) hands every running `bash` call and your own `!command` over to the shells
  registry: the call returns at once, the command keeps running as a shell job, and the model is told and
  woken when it ends. A call that reaches the `timeout` the model asked for is handed over instead of being
  killed. A command that is never handed over runs exactly as before (pi's own execution, wrapped).
  After 2 s a `ctrl+b background` hint shows; Ctrl+B stays cursor-left when nothing is running.
  A handed-over `!command` reports its end without starting a turn. See `docs/shells.md` §10 for the limits.
- Remote control: to a hub with `shells_fg` (Pi Remote add-on 0.6.0) a session reports commands still
  running in the foreground, so the panel can open one, move it to the background or stop it
  (`shell_background`). Restart pi to get all of this.

## [0.7.2] - 2026-12-03

- Shells: `/shells` now opens as a proper panel: a bordered box with a title, a highlighted row and the key hints inside it, instead of bare lines that ran into the conversation. Keys are unchanged. Restart pi to get it.

## [0.7.1] - 2026-12-03

- Pi Remote files: with add-on 0.5.1 the panel shows an HTML file as a page and a Markdown file formatted. The `send_file` tool now tells the model so, and that a page is shown still: inline CSS, inline SVG and `data:` images work; scripts, links and outside resources do nothing. `.markdown` files are sent as Markdown too.

## [0.7.0] - 2026-12-03

- Pi Remote: files. On a paired device the agent has a new tool, `send_file` (a path and an optional caption), to show you a screenshot, chart, report or log in the panel. Sending makes a private copy on this machine (`~/.pi/agent/remote-control-files/`, up to 32 MiB per file, 512 MiB and 30 days in all, oldest removed at the next send); nothing is uploaded. The panel fetches a file only to show a small image thumbnail or when you open it, and saves it to the phone only when you tap Download. A file opens while its session is online. See [Files in the panel](README.md#files-in-the-panel).
- Pi Remote: shells. A session's background commands and monitors (`shell_job`) show in the panel: a count in the header, the list, a job's recent output, and Stop. A stop from the panel is your stop: the model is not told and the wake limit is not reset. Nothing can be started or typed into from the phone.
- Both need Pi Remote add-on 0.5.0 or newer; with an older hub nothing changes, and a file sent meanwhile shows once the hub is updated. Restart pi after updating (not only `/reload`), and run `pi-rc restart` when no hosted session is in use so sessions started from the panel get both.

## [0.6.0] - 2026-12-01

- Pi Remote: opt in per Linux machine with `pi-rc install <folder>…`. Home Assistant admins can then start pi **as you** from the panel, including after logout. Folders choose the starting directory; they do not confine pi. Pair first with `/rc pair`.
- `pi-rc status`, `folders add|remove|list`, `restart` and `uninstall` manage the user service. Uninstall keeps pairing and transcripts; `--purge` also forgets the daemon's resume record. See [pi-rc](README.md#pi-rc).
- After `pi update --extensions`, re-run the pi-setup bootstrap to put `pi-rc` on PATH. Updating does not restart a running daemon: finish any hosted sessions and run `pi-rc restart`. Both status commands and pi's startup check flag a version mismatch.
- Needs Pi Remote add-on 0.4.0 or newer. A hosted session has no terminal: a dialog is cancelled, never approved, and the session shows a note. A session with no activity for 12 hours is stopped and stays resumable. Design and limits: [docs/daemon.md](docs/daemon.md).

## [0.5.0] - 2026-11-30

- Shells (`extensions/shells.ts`): background commands a session owns. The model starts, reads, lists and stops them with one tool, `shell_job`, and no longer has to use `&` or `nohup`. A job wakes the model when it exits, or, as a monitor, when it prints lines (optionally only matching ones). `/shells` lists this session's jobs, shows their output and stops them; a count shows in the footer while any is running (with pi-droid-ui 0.1.2, on the agents row).
- Shells: jobs survive Esc and `/reload` and are stopped when the session is replaced or pi quits. Up to 8 running per session. The `pid` shown is the command's own. Stopping never depends on one helper process, ending a session is bounded at about 10 s, and pi never signals a process it no longer holds: a job whose helper was killed outright is reported as `lost` instead.
- Shells: wakes are limited so a model cannot spend without you. At most 50 turns started by shell events between two messages from you, over all jobs; after that events are still shown but start no turn until you send something. A monitor wakes at most once every 10 s and 30 times. Notices are held until pi is idle (so Esc cannot lose one), are at most 4000 characters, and output is always labelled as command output. Contract: `docs/shells.md`.
- Pi Remote: a prompt that arrives from the hub is announced on pi's event bus (`remote-control:owner-prompt`) so it counts as a message from you for the shells limit. Sessions hosted by the coming `pi-rc` daemon show a note when a dialog is cancelled because there is no terminal.
- After updating, restart pi (not only `/reload`).

## [0.4.0] - 2026-11-30

- Pi Remote: a connected interactive session tells a hub that advertises `presence` (add-on 0.3.0 and newer) when you use its terminal, so the hub can hold back phone notifications while you are there. Only `{"t":"seen"}` is sent, never key or paste content, at most once every 20 s. Only recognised key presses and pasted text count; focus changes, mouse reports, terminal replies and a lone Escape do not. RPC sessions, remote prompts and older hubs are unaffected.

## [0.3.0] - 2026-11-28

- Pi Remote: subagents. With pi-subagents installed and a hub that lists the `subagents` feature, the agent reports the runs this session delegated (background and foreground runs, workflows and their children, supervisor requests) and the browser can read a child's transcript, steer, pause, resume and stop runs, and answer a child's supervisor question through the parent model. Only independently session-owned runs and their requests are exposed; a workflow file cannot grant access. Stop and steer respect the device policy, capabilities are per step, and only an explicit receipt confirms steer delivery. Reads reject symlinks and non-regular files and have per-refresh and per-transcript budgets. Runs whose process is gone show as `lost`. At most one update per second, live details only while someone is watching, nothing while detached.
- Pi Remote: pi-subagents' chat notices show as agent notes linked to their run, and `subagent` tool calls link to the run they started. `/rc status` gains an `Agents:` line.

## [0.2.0] - 2026-11-28

- Pi Remote agent (`extensions/remote-control.ts`): `/rc` attaches a pi session to the Pi Remote hub in Home Assistant so it can be watched and driven from the browser. `/rc pair CODE`, `/rc on|off`, `/rc status`, `/rc auto on|off`, `/rc settings`, `/rc unpair`, `--rc` and `PI_RC`. Subagent children (`PI_SUBAGENT_CHILD=1`) never attach. Credentials are stored per machine in `~/.pi/agent/remote-control.json`.
- Remote prompts: `/rc` (every subcommand) and pi's interactive built-ins only work in the terminal; extension commands, skills and prompt templates run as in the terminal, also while pi is working. `/compact` from the browser answers once compaction has started, the session shows "compacting" until it ends, and a failure is shown as a "Compaction failed" note.
- `config/setup.json`: `remoteControl.defaultHubUrl`.

## [0.1.1] - 2026-11-28

- Skill: `pi-setup-release`, the procedure for changing, releasing and installing this setup on any machine.

## [0.1.0] - 2026-11-28

- Initial packaging of the pi setup: `cliproxyapi.ts` provider, `websearch.ts` (web_search / web_fetch via CLIProxyAPI), `setup-check.ts` drift check and `/pi-setup` command.
- Skill: `cliproxy-add-provider-models`.
- CLIProxy model metadata now ships in `data/cliproxy-model-meta.json`. `~/.pi/agent/cliproxy-model-meta.json` is optional and adds machine-local overrides on top.
- `bootstrap.sh` installs pi-droid-ui and pi-hermes-memory, seeds settings, writes the hermes-memory config, and prompts for the CLIProxy key.
