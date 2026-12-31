#!/bin/sh
# Unpacks a commit into ~/.local/share/soma/releases/<sha> and points `current` at it.
# Refuses, before and again just before moving `current`, when the commit `current` points at is not an ancestor of
# (or the same as) the one being released, or cannot be resolved to a commit, because another session may have
# released something newer. --rollback allows it, and releasing an already unpacked commit then only moves `current`,
# except across a db change an older release cannot run: a rollback past cde5668 (schema 3) needs the db backup taken
# before the first start on it, and one past ed79b41 (schema 3 still, pi.tool tasks version 5) needs it too unless the
# db holds no unfinished pi.tool task. A rollback past f9aa41e first needs prod's mcp.json back on read-only permissions,
# as older releases run MCP writes unapproved (ARCHITECTURE.md, "Release"). A first install, with no `current`, is not
# checked.
#   scripts/release.sh [--rollback] [ref=HEAD]
set -eu

rollback=0
ref=HEAD
for arg in "$@"; do
	case "$arg" in
	--rollback) rollback=1 ;;
	*) ref=$arg ;;
	esac
done

repo=$(cd "$(dirname "$0")/.." && pwd)
sha=$(git -C "$repo" rev-parse --short "$ref^{commit}")
releases="$HOME/.local/share/soma/releases"
target="$releases/$sha"

check_current() {
	[ "$rollback" = 1 ] && return 0
	[ -e "$releases/current" ] || [ -L "$releases/current" ] || return 0
	cur=$(readlink "$releases/current" || true)
	cur=${cur##*/}
	if [ -n "$cur" ] && full=$(git -C "$repo" rev-parse --verify --quiet "$cur^{commit}"); then
		git -C "$repo" merge-base --is-ancestor "$full" "$sha" && return 0
		echo "refusing: current ($cur) is not an ancestor of $sha, so this would roll back; pass --rollback to do that" >&2
	else
		echo "refusing: cannot resolve current (${cur:-not a symlink}) to a commit in $repo; pass --rollback to replace it with $sha" >&2
	fi
	exit 1
}

check_current

if [ ! -d "$target" ]; then
	staging="$releases/.staging-$sha"
	rm -rf "$staging"
	mkdir -p "$staging"
	git -C "$repo" archive "$sha" | tar -x -C "$staging"
	(cd "$staging" && npm ci --omit=dev --ignore-scripts)
	# Renamed only once complete, so a half-built release is never one `current` can point at.
	mv "$staging" "$target"
fi

# Another session may have moved `current` ahead while this one unpacked; an unpacked $target is left behind then.
check_current
ln -sfn "$sha" "$releases/current"
echo "current -> $sha"
echo "restart prod to run it: launchctl kickstart -k gui/$(id -u)/dev.musingfox.soma"
