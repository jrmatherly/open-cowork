#!/bin/sh
# OpenCode v2 adopts a v1 opencode.db one way. Before the first v2 start, keep a complete copy:
# made once, never overwritten, never made for a volume that began on v2. Any failure stops the start.
set -eu
D=/data/.local/share/opencode
mkdir -p "$D"
if [ -e "$D/.v2-started" ]; then exit 0; fi
if [ -e "$D/opencode.db" ] && [ ! -e "$D/opencode.v1-backup.db" ]; then
  # Left by an attempt that failed: partial copies, or a -wal/-shm from another database.
  rm -f "$D"/opencode.v1-backup.db*.tmp "$D/opencode.v1-backup.db-wal" "$D/opencode.v1-backup.db-shm"
  need=0
  for f in "$D/opencode.db" "$D/opencode.db-wal" "$D/opencode.db-shm"; do
    if [ -e "$f" ]; then need=$((need + $(stat -c %s "$f"))); fi
  done
  free=$(($(df -Pk "$D" | awk 'NR == 2 { print $4 }') * 1024))
  if [ "$free" -lt "$need" ]; then
    echo "v2-backup: $need bytes needed to back up opencode.db, $free free; not starting" >&2
    exit 1
  fi
  for s in -wal -shm ""; do
    if [ -e "$D/opencode.db$s" ]; then cp "$D/opencode.db$s" "$D/opencode.v1-backup.db$s.tmp"; fi
  done
  sync
  # The .db last: its presence marks a complete backup.
  for s in -wal -shm ""; do
    if [ -e "$D/opencode.v1-backup.db$s.tmp" ]; then mv "$D/opencode.v1-backup.db$s.tmp" "$D/opencode.v1-backup.db$s"; fi
  done
fi
touch "$D/.v2-started"
