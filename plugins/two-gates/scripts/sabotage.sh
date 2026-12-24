#!/usr/bin/env bash
# sabotage.sh: backup and restore ONE file, outside the repository.
# Used by the skill /two-gates:sabotage.
#
#   sabotage.sh backup  <file>   keep a copy; refuses if there is one already
#   sabotage.sh restore <file>   copy it back, compare, then delete the copy;
#                                fails, and keeps it, if they differ. What it
#                                replaces is saved first, and it says where
#
# It refuses the files that make up the gate (see file-guard.mjs).
set -euo pipefail

command=${1:-}
file=${2:-}
if [ -z "$command" ] || [ -z "$file" ]; then
  echo "usage: sabotage.sh backup|restore <file>" >&2
  exit 64
fi

root=${CLAUDE_PROJECT_DIR:-$PWD}
store=${TMPDIR:-/tmp}/two-gates-sabotage
case "$file" in
  /*) path=$file ;;
  *) path=$root/$file ;;
esac

# In a Bash call the variables of Claude Code may be missing, and the current
# folder can be any subfolder: so the root of the repository counts too.
export CLAUDE_PLUGIN_ROOT=${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}
for project in "$root" "$(git rev-parse --show-toplevel 2>/dev/null || pwd)"; do
  if ! CLAUDE_PROJECT_DIR=$project node "$(dirname "$0")/file-guard.mjs" --check "$path" >/dev/null; then
    echo "refused: $file. To sabotage a file of the gate, work on a copy outside the repository." >&2
    exit 65
  fi
done

# One name for each file. If ./a and a had a copy each, a second backup would
# not see the first, and a restore could bring back the wrong one.
folder=$(cd "$(dirname "$path")" 2>/dev/null && pwd -P) && path=$folder/$(basename "$path")

# Where the copy of this path is recorded. git hash-object needs no repository
# and exists on every system that has git.
key=$(printf '%s' "$path" | git hash-object --stdin)
copy=$store/$key

case "$command" in
  backup)
    [ -f "$path" ] || { echo "backup: $file does not exist" >&2; exit 66; }
    mkdir -p "$store"
    chmod 700 "$store"
    if [ -e "$copy" ]; then
      # The copy keeps the date of the file. When it was made is in its ctime.
      made=$(node -p 'String(fs.statSync(process.argv[1]).ctime)' "$copy")
      echo "backup: refused, $file has a copy that was not restored: $copy, made on $made. Restore it, or delete it if it is not needed." >&2
      exit 73
    fi
    # It gets its name only when it is complete: half a copy must not be restored.
    cp -pf "$path" "$copy.new"
    mv "$copy.new" "$copy"
    echo "backup: $file -> $copy"
    ;;
  restore)
    [ -f "$copy" ] || { echo "restore: no backup of $file in $store: never made, already restored, or made with another TMPDIR" >&2; exit 67; }
    # It can be later work, and not the sabotage.
    if [ -e "$path" ] && ! cmp -s "$copy" "$path"; then
      mkdir -p "$store-replaced"
      chmod 700 "$store-replaced"
      saved=$(mktemp "$store-replaced/$(basename "$path").XXXXXX")
      cp -p "$path" "$saved"
      echo "restore: $file differed from the backup. What it held is in $saved"
    fi
    cp -p "$copy" "$path"
    if ! cmp -s "$copy" "$path"; then
      echo "restore: $file DIFFERS from the backup" >&2
      exit 1
    fi
    # With its old date, make would keep what it built from the sabotage.
    touch "$path"
    # A copy left behind would bring this version back over later work.
    rm -f "$copy"
    echo "restore: $file is identical to the backup"
    ;;
  *)
    echo "unknown command: $command (backup or restore)" >&2
    exit 64
    ;;
esac
