#!/bin/bash
# Rehearse a local HQ archive with a private throwaway PostgreSQL cluster.
set -euo pipefail
umask 077
db=${1:?Expected active HQ database name}
[[ $db =~ ^edicius_(stage|test)_[0-9a-f]{12}$ ]]
base="$HOME/.local/share/edicius-hq"
export LD_LIBRARY_PATH="$base/pgsql/usr/lib/aarch64-linux-gnu"
export PATH="$base/pgsql/usr/lib/postgresql/18/bin:/usr/bin:/bin"
unset PGSERVICE PGOPTIONS PGHOSTADDR PGDATABASE PGUSER PGPASSWORD
cd "$base/backups/$db"
exec 9<.lock
flock -sn 9
slot=$(ls -t -- [1-7].dump | head -n1)
[[ $slot =~ ^[1-7]\.dump$ ]]
[[ $(cat "${slot%.dump}.sha256") == "$(sha256sum "$slot")" ]]
echo "Validated $slot from $(date -r "$slot" -Is)"
(( $(df -Pk "$base" | awk 'END {print $4}') > 2097152 )) || { echo 'Insufficient free space on Pi disk'; exit 1; }
tmp=$(mktemp -d "$base"/hq-restore.XXXXXXXX)
export PGHOST="$tmp" PGPORT=55439
cleanup() {
  if [[ -f $tmp/data/postmaster.pid ]]; then
    pg_ctl -D "$tmp/data" -m fast -w stop || return 1
  fi
  [[ $tmp =~ ^"$base"/hq-restore\.[[:alnum:]]{8}$ ]] && rm -rf -- "$tmp"
}
trap cleanup EXIT
# Read only role names referenced by policies. Neither passwords nor grants
# are imported. This exercises the schema and data, not production logins.
PGHOST="$base/run" PGPORT=5433 PGOPTIONS='-c default_transaction_read_only=on' \
  psql -XAtw -v ON_ERROR_STOP=1 -d "$db" -c \
  "SELECT format('CREATE ROLE %I NOLOGIN;',rolname) FROM pg_roles
   WHERE rolname !~ '^pg_' AND rolname <> current_user" > "$tmp/roles.sql"
initdb -D "$tmp/data" --no-locale --encoding=UTF8 --auth-local=peer --auth-host=reject > /dev/null
pg_ctl -D "$tmp/data" -l "$tmp/server.log" -o "-k $tmp -p $PGPORT -c listen_addresses='' -c shared_buffers=32MB" -w start
[[ $(psql -XAtw -d postgres -c "show data_directory") == "$tmp/data" ]]
psql -Xqw -v ON_ERROR_STOP=1 -d postgres -f "$tmp/roles.sql"
nice -n 15 pg_restore -w --no-owner --no-privileges --exit-on-error -d postgres "$slot"
psql -XAtw -v ON_ERROR_STOP=1 -d postgres <<'SQL'
BEGIN READ ONLY;
SELECT 'tables', count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema');
SELECT 'seace',kind,count(*) FROM public.seace_records GROUP BY kind ORDER BY kind;
SELECT 'invalid indexes', count(*) FROM pg_index WHERE NOT indisvalid;
ROLLBACK;
SQL
echo 'Archive restored and queried in isolation.'
