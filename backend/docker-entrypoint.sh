#!/bin/sh
set -e

# Ensure persistent volume (/data) and upload subdirectories exist and are
# writable by the non-root `node` user before dropping privileges.
UPLOAD_TARGET="${UPLOAD_DIR:-/data/uploads}"
mkdir -p "$UPLOAD_TARGET" "$UPLOAD_TARGET/narration"

# Only chown when running as root AND `node` cannot write to /data or upload dirs.
# This avoids an expensive recursive `chown -R` on every startup once the volume
# contains many PDFs and narration audio files.
if [ "$(id -u)" = "0" ]; then
  if ! gosu node test -w /data -a -w "$UPLOAD_TARGET" -a -w "$UPLOAD_TARGET/narration"; then
    chown -R node:node /data "$UPLOAD_TARGET"
  fi
  exec gosu node "$@"
fi

exec "$@"
