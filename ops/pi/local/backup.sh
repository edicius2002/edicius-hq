#!/bin/bash
set -euo pipefail
umask 077
base="$HOME/.local/share/edicius-hq"
cd "$base"
db=${1:?Expected database name}
[[ $db =~ ^edicius_(stage|test)_[0-9a-f]{12}$ ]]
export LD_LIBRARY_PATH="$base/pgsql/usr/lib/aarch64-linux-gnu"
export PATH="$base/pgsql/usr/lib/postgresql/18/bin:$PATH"
export PGHOST="$base/run" PGPORT=5433
mkdir -p "backups/$db"
cd "backups/$db"
exec 9>.lock
flock -n 9
# Only rotate the seven private slots after a successful, readable archive.
slot=$(date -u +%u)
pg_dump -Fc -d "$db" -f "$slot.partial"
pg_restore --file=/dev/null "$slot.partial"
mv "$slot.partial" "$slot.dump"
sha256sum "$slot.dump" > "$slot.sha256"
sha256sum -c "$slot.sha256"
