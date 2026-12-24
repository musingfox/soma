# soma

## Where things are

- Design, decisions and milestones: `ARCHITECTURE.md`. Task cards: the Obsidian vault and project named in `.obsidian.yaml`, under `pm/soma/tasks/`.
- `mac/jobs-window/`: a native macOS window, a LoomView fed by the web WebSocket, listing the jobs live; Swift, built with `swift build` there, outside `npm test` (its README).
- Everything is written in English: code, comments, commit messages, docs and task cards. The older cards are still in Traditional Chinese until they are translated; write new or changed text in English.

## prod runs from a release

- The launchd agent `dev.musingfox.soma` runs `~/.local/share/soma/releases/current/bin/soma`. `scripts/release.sh [ref]` unpacks a commit there and moves `current`; releasing an already unpacked commit is a rollback, except that a rollback past cde5668 (db schema 3) also needs the db backup taken before the first start on it (ARCHITECTURE.md, "Release"). Edits in this repo reach prod only through a release and a restart.
- Do not run `release.sh`, restart or unload prod (`launchctl kickstart` / `bootout`), or open prod's db `~/.local/share/soma/soma.sqlite` without asking. prod's log is `~/Library/Logs/soma.log`; its config sets `repo` to this checkout.
- Before proposing a release, check the ref contains what prod runs: `git merge-base --is-ancestor "$(readlink ~/.local/share/soma/releases/current)" <ref>` must exit 0, or the release is a rollback. Other sessions release too, so `current` can be ahead of the commit you merged.
- Installing or reloading the LaunchAgent (`launchctl bootstrap`) is blocked by auto mode; ask the human to run it in their own terminal.

## Running dev

```sh
SOMA_CONFIG=~/.config/soma/dev.json PATH=~/.local/share/fnm/node-versions/v24.13.0/installation/bin:$PATH node src/main.ts
```

Without `SOMA_CONFIG`, soma reads prod's config; while prod is up that run fails on the db lock. That holds only once prod runs a release with chord 1.9.0 (cde5668 or later): chord 1.5.0's lock and 1.9.0's do not see each other, so until then such a run takes its own lock, opens prod's db beside prod and migrates it to schema 3 under the running process, and it must never be started. `dev.json` has its own db, no Telegram (one bot cannot be polled by two processes) and `reflection: false` (a dev db would open noise cards).

## Tests

- Smoke scripts (`npm run smoke:*`) talk to a real rex or run a real claude over ACP. prod's hangar is the rex session `soma-hangar` (`rex.sessionId` in prod's config); never point a smoke at it. The rex smokes make their own `soma-smoke-<random>` session.
- `.githooks/pre-commit` runs `npm run lint` and `npm test` (`npm test` takes about 107 s on an idle machine, of which `test/defer-handoff.test.ts` is about 13 s: its hand-offs are due 50 ms ahead, not "PT1S"); `.githooks/commit-msg` enforces Conventional Commits.
- Dispatch muster workers on this repo with `--unfenced`: the OS sandbox refuses `listen()` on TCP and unix sockets, so the fake Bot API, defer-socket and rex tests fail or hang and the pre-commit hook cannot pass (seen 2026-12-13).
