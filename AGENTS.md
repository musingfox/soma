# soma

- Design, decisions and milestones: `ARCHITECTURE.md`. Task cards: `pm/soma/tasks/` in the Obsidian vault `.obsidian.yaml` names; that file is untracked, so a worktree or clone does not have it.
- Write code, comments, commit messages, docs and task cards in English. Text soma shows the human stays in Traditional Chinese, as does most prompt text; match the file you edit.

## prod runs from a release

- The launchd agent `dev.musingfox.soma` runs `~/.local/share/soma/releases/current`, not this checkout: an edit reaches prod only through `scripts/release.sh` and a restart. Read that script's header before proposing a release or a rollback; a rollback past cde5668 also needs a db backup put back, and one past ed79b41 does too unless the db holds no unfinished tool call. A rollback past f9aa41e needs prod's `mcp.json` back on read-only permissions first, since older releases run MCP writes unapproved (ARCHITECTURE.md, "Release").
- Do not run `release.sh`, restart or unload prod, or open its db `~/.local/share/soma/soma.sqlite` without asking. Its log is `~/Library/Logs/soma.log`.
- Installing or reloading the LaunchAgent (`launchctl bootstrap`) is an ask rule in `.claude/settings.json`: run it yourself once the prompt is approved.

## Running dev

```sh
SOMA_CONFIG=~/.config/soma/dev.json node src/main.ts
```

- Never run it without `SOMA_CONFIG`: soma then reads prod's config, so it fails on the db lock while prod is up and opens prod's db while prod is down.
- Keep `dev.json` without Telegram (one bot cannot be polled by two processes) and with `reflection: false` (a dev db would open noise cards).

## Tests

- Read a smoke's header before running it: the `rex-*` and `acp-*` ones start a real claude. A smoke that needs rex makes its own `soma-smoke-<random>` session; never point one at `soma-hangar`, prod's hangar.
- The pre-commit hook runs the whole suite, about 2 minutes on an idle machine: give `git commit` a 5-minute timeout, since the Bash tool's default is 2.
- Dispatch muster workers on this repo with `--unfenced`: the OS sandbox blocks unix sockets, which the defer-socket and rex client tests listen on, so the pre-commit hook cannot pass.
