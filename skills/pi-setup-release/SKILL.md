---
name: "pi-setup-release"
description: "Change, release, or install Mrinal's pi setup (public repos smrinalsingh/pi-setup and pi-droid-ui) so every device gets pi's \"Package Updates Available\" banner. Triggers: \"change my pi extension\", \"update cliproxy/websearch extension\", \"push pi setup\", \"set up pi on a new machine\", \"pi-setup out of sync\", \"bootstrap pi\", \"add a package/skill to my pi setup\"."
version: 1
created: "2026-11-28"
updated: "2026-11-28"
---
## When to Use
Use when editing anything that belongs to the shared pi setup (cliproxyapi.ts, websearch.ts, setup-check.ts, skills, model metadata, config/setup.json, or the droid UI), when installing it on another machine, or when setup-check warns about drift. Not for machine-local secrets (cliproxy.json) or memory DBs; those stay per device.

## Procedure
1. Work in a dev clone: ~/projects/pi-setup (or ~/projects/pi-droid-ui). On a machine without one, run `gh repo clone smrinalsingh/pi-setup ~/projects/pi-setup`.
2. Edit the files. Model metadata goes in data/cliproxy-model-meta.json. New packages, hermes settings, or seeded settings go in config/setup.json. Bootstrap command orchestration lives in bootstrap.mjs; it shares lib/setup.mjs with setup-check.ts.
3. Test setup with `node --test test/setup/` using disposable agent directories, not your real config.
4. Bump `version` in package.json and add a `## [x.y.z] - date` entry to CHANGELOG.md. Pi only shows the changelog when the version increases.
5. Both repos are public: never commit LAN addresses, host names, keys or employer details. Before committing, scan for secrets and employer details (grep for the cliproxy key, sk-, gho_, C:\Users, OneDrive). Then commit as Mrinal Singh <s.mrinalsingh@gmail.com> and push to main.
6. On every machine, including the one you pushed from, run `pi update --extensions` (or wait for the banner on next start), then restart pi.
7. If config/setup.json changed, re-run `node <agent dir>/git/github.com/smrinalsingh/pi-setup/bootstrap.mjs`. setup-check prints the command for the current platform.
8. New machine: `gh auth login`, `gh auth setup-git`, then `pi install git:github.com/smrinalsingh/pi-setup`. If PowerShell's policy blocks `pi.ps1`, `pi.cmd install git:github.com/smrinalsingh/pi-setup` does the same. Run the installed `bootstrap.mjs` with Node (Bash and PowerShell commands in README's New machine section). Add `--proxy` only for a machine that uses CLIProxy.

## Pitfalls
- Never edit ~/.pi/agent/git/... checkouts. `pi update` resets them to the remote and drops local changes.
- Don't install the dev clone as a local-path package or run `pi -e ~/projects/pi-setup` with your real config. Its identity differs from the git source, so tools register twice, and local paths never get update checks.
- Don't copy extensions into ~/.pi/agent/extensions. They would load twice alongside the package.
- Pi only checks for updates in interactive mode (not `pi -p`), and never for pinned refs (@tag/@commit). Keep the sources unpinned.
- Pi rewrites defaultModel and theme when you switch them, so bootstrap only seeds those when missing. Use --force-settings to reset.
- Setup looks only at the agent directory in use, while a pi started with another agent directory on a machine that has the default file still gets the provider if the agent directory in use has no key. A key-only file there needs its own `baseUrl`.

## Verification
1. `node ~/.pi/agent/git/github.com/smrinalsingh/pi-setup/lib/setup.mjs check` prints `✓ pi-setup in sync`, and /pi-setup in pi reports in sync.
2. `pi list` shows git:github.com/smrinalsingh/pi-setup, git:github.com/smrinalsingh/pi-droid-ui, npm:pi-hermes-memory and npm:pi-subagents, with no local paths.
3. On another machine, pi start shows Package Updates Available after a push. After `pi update --extensions` and a restart, the CHANGELOG entry is shown.