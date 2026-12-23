#!/usr/bin/env bash
# sabotage.sh: backup, restore and compare ONE file, outside the repository.
# Used by the skill /two-gates:sabotage.
#
#   sabotage.sh backup  <file>   keep a copy; refuses if there is one already
#   sabotage.sh restore <file>   copy it back, compare, then delete the copy;
#                                fails, and keeps it, if they differ
#   sabotage.sh compare <file>   fails if the file differs from the copy
#
# It refuses the files that make up the gate (see file-guard.mjs).
set -euo pipefail

command=${1:-}
file=${2:-}
if [ -z "$command" ] || [ -z "$file" ]; then
  echo "usage: sabotage.sh backup|restore|compare <file>" >&2
  exit 64
fi

root=${CLAUDE_PROJECT_DIR:-$PWD}
store=${TMPDIR:-/tmp}/two-gates-sabotage
case "$file" in
  /*) path=$file ;;
  *) path=$root/$file ;;
esac

if ! node "$(dirname "$0")/file-guard.mjs" --check "$path" >/dev/null 2>&1; then
  echo "refused: $file is part of the gate. To sabotage it, work on a copy outside the repository." >&2
  exit 65
fi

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
  restore | compare)
    [ -f "$copy" ] || { echo "$command: no backup of $file: never made, or already restored" >&2; exit 67; }
    if [ "$command" = restore ]; then cp -p "$copy" "$path"; fi
    if ! cmp -s "$copy" "$path"; then
      echo "$command: $file DIFFERS from the backup" >&2
      exit 1
    fi
    # A copy left behind would bring this version back over later work.
    if [ "$command" = restore ]; then rm -f "$copy"; fi
    echo "$command: $file is identical to the backup"
    ;;
  *)
    echo "unknown command: $command (backup, restore or compare)" >&2
    exit 64
    ;;
esac
