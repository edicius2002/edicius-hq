# Pi collector deployment, cutover, and rollback

The Supabase migration commands below document the original cutover and are
historical. Current collector storage is on the Pi and Neon; use
[`airfare-retention.md`](airfare-retention.md) for the current Airfare retention
procedure and verify the deployed `DATABASE_URL` hostname before any schema or
data operation.

Use only angle-bracket placeholders in these commands. An exact pinned commit,
not a branch name or `latest`, is activated. No command accepts a secret or
cookie as an argument or prints either.

Every `sh` block in this runbook runs in Git Bash on the Windows operator PC;
PowerShell is used only for the explicitly fenced cutover/rollback commands.

## The only manual actions

All steps are agent/operator executable except the following two actions.

1. **HUMAN-ONLY — securely install `/etc/edicius-hq/collectors.env`.** Create
   the file directly on the Pi through the approved secret channel, with only
   the names required by `ops/pi/install.sh`, owner `root:root`, and mode
   `0600`. Never paste, print, screenshot, or put its values in command
   history.
2. **HUMAN-ONLY — satisfy X login/MFA.** At the approved local Pi console,
   grant the non-login service identity temporary access to the graphical
   session, run Chromium directly as that identity, complete X login/MFA into
   the imported profile, close Chromium, and revoke the display grant. Never
   export its cookies, tokens, or screenshots:

   ```sh
   xhost +SI:localuser:edicius-collector
   sudo -u edicius-collector env HOME=/var/lib/edicius-hq DISPLAY="$DISPLAY" XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}" chromium --user-data-dir=/var/lib/edicius-hq/x-profile https://x.com/thsottiaux
   xhost -SI:localuser:edicius-collector
   ```

## Checkpoint A: pinned data plane

Keep PC source files, the Windows task, and API watcher unchanged. On the
operator checkout, record and verify the exact commit:

```sh
export COMMIT='<40-hex-pinned-commit>'
test "$COMMIT" = "$(git rev-parse "$COMMIT")"
git status --porcelain
```

A credential-injecting operator environment supplies `SUPABASE_ACCESS_TOKEN`
and `SUPABASE_DB_URL`; neither belongs in a command argument, transcript, or
repository file. Docker supplies the available `psql` client. From that exact checkout, apply and verify schema/RLS and
perform idempotent owner bootstrap:

```sh
cd '<pinned-checkout>'
npx supabase link --project-ref '<supabase-project-ref>'
npx supabase db push --linked
npx supabase migration list --linked
test -n "${SUPABASE_DB_URL:-}"
export EDICIUS_OWNER_BOOTSTRAP_ID='<owner-uuid>'
docker run --rm --env SUPABASE_DB_URL --env EDICIUS_OWNER_BOOTSTRAP_ID postgres:16 sh -ceu "psql \"\$SUPABASE_DB_URL\" -X -v ON_ERROR_STOP=1 -v owner_id=\"\$EDICIUS_OWNER_BOOTSTRAP_ID\" -c \"insert into public.edicius_owners(owner_id) values (:'owner_id'::uuid) on conflict do nothing;\" -c \"select owner_id from public.edicius_owners where owner_id = :'owner_id'::uuid;\""
npx supabase test db supabase/tests/collector_data_plane.sql
```

The linked migration list must equal the pinned checkout and the bootstrap
query must return precisely the owner. RLS tests must pass before deployment.

## Checkpoint B: exact Pi release and disabled units

On Debian 13 ARM64, bootstrap the tools, release-local environment, and
Chromium. Debian 13 may provide Python 3.12 or native Python 3.13; the Pi
installer explicitly accepts either, but no other Python version. Node is not
needed on the Pi.

```sh
ssh '<pi-host>' 'sudo apt-get update && sudo apt-get install --yes git rsync chromium python3 python3-venv python3-pip'
ssh '<pi-host>' 'sudo install -d -o root -g root -m 0755 /opt/edicius-hq/releases'
ssh '<pi-host>' "sudo git clone '<repository-url>' /opt/edicius-hq/releases/$COMMIT && sudo git -C /opt/edicius-hq/releases/$COMMIT checkout --detach '$COMMIT'"
ssh '<pi-host>' "test '$COMMIT' = \"\$(sudo git -C /opt/edicius-hq/releases/$COMMIT rev-parse HEAD)\""
ssh '<pi-host>' "sudo python3 -m venv /opt/edicius-hq/releases/$COMMIT/services/api/.venv && sudo /opt/edicius-hq/releases/$COMMIT/services/api/.venv/bin/python -m pip install --upgrade pip && sudo /opt/edicius-hq/releases/$COMMIT/services/api/.venv/bin/python -m pip install --requirement /opt/edicius-hq/releases/$COMMIT/services/api/requirements.txt"
ssh '<pi-host>' "sudo /opt/edicius-hq/releases/$COMMIT/services/api/.venv/bin/python -c 'import sys; raise SystemExit(sys.version_info[:2] not in ((3, 12), (3, 13)))'"
ssh '<pi-host>' "sudo ln -sfn /opt/edicius-hq/releases/$COMMIT /opt/edicius-hq/current"
```

Perform the first manual action now. Only after it is complete, install the
units (the installer intentionally fails without that protected file):

```sh
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/install.sh'
ssh '<pi-host>' 'sudo systemctl is-enabled edicius-airfare.timer edicius-sentiment.timer edicius-tweets.service edicius-market.service'
ssh '<pi-host>' 'sudo systemctl is-enabled edicius-airfare-requests.service'
```

The installer also downloads the Playwright-pinned Chromium build into the
private shared cache used by the X unit and disabled-unit smoke tests.

Each result must be `disabled`. There is no `git pull` at boot and no command
activates a moving branch.

Both one-shot timers also run `OnBootSec=2min`, retain their calendar schedule,
persistent catch-up, and 30-second jitter. Airfare is bounded with
`TimeoutStartSec=20min`: this permits its 15-minute scheduled pass plus small
startup/teardown overhead, while preventing an unbounded one-shot.

## Airfare near-departure pilot

On the pilot release, the Airfare timer wakes each minute. The first scheduled
tick starts a single 48-hour trial. The gate runs at most one collection per
ten-minute UTC slot, with a next-minute retry when a manual pass holds the
shared lock. Only selected departures zero through fourteen days away get
the ten-minute board cadence. Their most recent failed read gets a 30-minute
cooldown. Other boards initially retain the 60, 240 and 1440 minute intervals
and route calendars remain daily. A reboot does not extend the trial.

The first tick logs the start and end as Unix timestamps in the Airfare
service journal. Use the start timestamp converted to ISO 8601 and the watch
owner ID with `ops/pi/airfare-pilot-report.sql` against the read replica.
Compare the pilot with the preceding 48 hours. The target is at least 95% of
near intervals within 12 minutes. Check route-date coverage, errors and manual
claim delays before expanding the pilot. The report includes the uncovered
window edges and assumes the selected routes and months stayed fixed.

At expiry the Pi evaluates both valid-read gaps and the fraction of scheduled
slots containing a valid read. Each must meet 95%, with a valid read for every
measurable selected route-date and an unchanged watch document during the
window. Departures already eligible for compaction are excluded. All manual
requests must have been claimed in the window and the longest claim delay
must be at most the longest observed in the 48 hours before the pilot.
Both windows need manual observations for this comparison.

Passing the first review keeps near boards at ten minutes and moves selected
15–45 day boards to thirty minutes. After 48 hours on this profile, a second
review checks both bands (gaps up to 12 and 32 minutes respectively) before
moving selected 46–120 day boards to two hours. Farther boards and the
whole-route calendar remain daily. Failed reads use their original cooldown.

A failed first review restores the original schedule. A failed second review
restores the ten-minute near profile with hourly 15–45 day boards. Unavailable
database access uses the same fallback and retries the fixed review window
after fifteen minutes. The decision and reason are logged in the Airfare
service journal and saved in `airfare-scheduler/airfare-cadence-review.json` under `LOCAL_DATA_DIR`.

## Routine Pi release updates

`refs/heads/pi-production` is the only source for unattended updates. The
`edicius-pi-update.timer` checks it daily at 08:11 UTC with up to ten minutes of
delay, including after a missed run during a power outage. It skips an unchanged
commit and accepts only a descendant of the active release. It loads the exact
promoted deployment script through Git and holds the deployment lock throughout
selection and activation. A failed check leaves the active release in place and
is logged by `edicius-pi-update.service`; the next timer run retries.

Promote a reviewed commit by opening a PR **to `pi-production`** and merging it
only after CI passes. The promotion branch must start from the current
`pi-production` tip; merge the candidate branch into it when necessary. This
keeps the promoted commit descended from the active Pi release. Never force-move
the production ref or use a feature branch as the timer target. The first
`pi-production` ref is created at the exact verified Pi commit during rollout.

After deploying and verifying the first release with the updater, enable its
timer once on `bodas`:

```sh
sudo systemctl enable --now edicius-pi-update.timer
systemctl list-timers --all edicius-pi-update.timer
journalctl -u edicius-pi-update.service -n 80 --no-pager
```

To check immediately, run `sudo systemctl start edicius-pi-update.service`.
To pause updates before a manual rollback, run
`sudo systemctl disable --now edicius-pi-update.timer`. Later deployments
preserve that disabled state. Reenable it with `sudo systemctl enable --now
edicius-pi-update.timer` after the production ref is again the desired target.

For a manual exact-SHA deployment or rollback, run the reusable Windows
launcher from the repository root. Without `-Commit`, it resolves the current
`pi-production` commit. It asks for the Pi user's `sudo` password over SSH and
verifies the pinned release and active collector units. Do not start a manual
Airfare fetch during deployment.

```powershell
.\deploy-pi.cmd -WhatIf
.\deploy-pi.cmd
```

Use `-Commit <full-40-character-sha>` to deploy or restore an exact commit, and
`-PiHost bodas` if the Pi is reached by that SSH alias rather than `pi-bodas`.
The launcher prepares dependencies before stopping services, waits for any
scheduled pass, refuses to interrupt a manual Airfare fetch, and attempts to
restore the prior release and restart the collectors if activation fails. It
holds a deployment lock from before it reads the active release until it exits,
so a concurrent deployment cannot switch the active checkout during pruning. It
reuses an already prepared release with the same commit; it never pulls into an
active release. Releases that require Supabase migrations still need their
database steps completed before this Pi code update.

New releases link `services/api/.venv` to a root-owned environment under
`/opt/edicius-hq/venvs`, keyed by the Python major/minor version and the exact
requirements file. A matching environment is checked and reused without a new
`pip install`; changed requirements are installed in a temporary environment
before collectors stop. Existing release-local environments still work for
rollback. Do not move or edit ready shared environments, or delete a shared
environment while any retained release links to it. Old release-local
environments are reclaimed when their releases are safely pruned.

After a verified deployment, release retention runs by default. It keeps the
active release, the previous rollback release, and the four newest releases.
Repeating the already active commit skips pruning because its earlier rollback
release is no longer known to that invocation.
Only older, clean Git checkouts directly under `/opt/edicius-hq/releases` are
removed; any unexpected entry or mounted/modified checkout is preserved for
inspection. A pruning error does not roll back a healthy deployment. This
retention never touches `/var/lib/edicius-hq`, browser profiles, Airfare journals,
or database files. For a manual preview on the Pi, run the pinned script without
`--apply` and pass the previous release path with `--previous`.

## Checkpoint C: durable imports and profile

Every `/var/lib/edicius-hq` destination is created
`0750 edicius-collector:edicius-collector`.
Run the shell blocks below in Git Bash on the Windows operator PC; it provides
`ssh`, `scp`, `sha256sum`, and POSIX shell syntax. They do not require `rsync`
or local `psql`. Each upload first lands in a direct-child `mktemp` directory
owned by the unprivileged SSH account; the Pi helper validates and removes only
that path while installing the fixed private destination. The source PC is
never deleted or overwritten.

Perform app-document import dry-run, apply, then apply again to prove
idempotency; the transient Pi process reads its service-role secret only from
the protected local file. Build a private local staging directory containing
only the allowlisted collector-era documents. Do not copy `.bak` files or the
legacy `finance`/`finance-camera-views` documents: those remain untouched on
the PC and are owned by the earlier Finance migration.

```sh
KV_STAGE="$(mktemp -d)"
for key in prefs watchlist portfolio alert-rules greenlight drawings indicators chart-views airfare-routes greenlight-projector; do
  source_file='<pc-kv-directory>/'"$key.json"
  if test -f "$source_file"; then cp -p "$source_file" "$KV_STAGE/"; fi
done
STAGE="$(ssh '<pi-host>' 'mktemp -d /tmp/edicius-transfer.XXXXXXXX')"
scp -r "$KV_STAGE/." "<pi-host>:$STAGE/"
ssh '<pi-host>' "sudo /opt/edicius-hq/current/ops/pi/install-staged-transfer.sh kv '$STAGE'"
ssh '<pi-host>' "sudo systemd-run --quiet --wait --collect --uid=edicius-collector --property=EnvironmentFile=/etc/edicius-hq/collectors.env --property=WorkingDirectory=/opt/edicius-hq/current /opt/edicius-hq/current/services/api/.venv/bin/python scripts/app-documents-supabase.py --source /var/lib/edicius-hq/migration-input/kv --owner-id '<owner-uuid>'"
ssh '<pi-host>' "sudo systemd-run --quiet --wait --collect --uid=edicius-collector --property=EnvironmentFile=/etc/edicius-hq/collectors.env --property=WorkingDirectory=/opt/edicius-hq/current /opt/edicius-hq/current/services/api/.venv/bin/python scripts/app-documents-supabase.py --source /var/lib/edicius-hq/migration-input/kv --owner-id '<owner-uuid>' --apply"
ssh '<pi-host>' "sudo systemd-run --quiet --wait --collect --uid=edicius-collector --property=EnvironmentFile=/etc/edicius-hq/collectors.env --property=WorkingDirectory=/opt/edicius-hq/current /opt/edicius-hq/current/services/api/.venv/bin/python scripts/app-documents-supabase.py --source /var/lib/edicius-hq/migration-input/kv --owner-id '<owner-uuid>' --apply"
```

The Pi checks the public [Tibo reading archive](https://github.com/PengZoneLab/thsottiaux-Tibo-x-monitor)
every ten minutes. It checks the latest report and two days of records, then
verifies new post IDs with X oEmbed. The archive determines discovery latency
and coverage. A scan older than twelve hours fails the health check. Both posts
and replies use the existing JSONL outbox and cloud replica.

Transfer X JSONL/history and its cursor before X is enabled. The collector
replays this outbox at startup. Compare file counts and
checksums without printing rows, then make the verified copy durable:

```sh
(cd '<pc-local-data>/tweets' && find . -type f -print0 | sort -z | xargs -0 sha256sum) > '<pc-x-manifest>'
STAGE="$(ssh '<pi-host>' 'mktemp -d /tmp/edicius-transfer.XXXXXXXX')"
scp -r '<pc-local-data>/tweets/.' "<pi-host>:$STAGE/"
ssh '<pi-host>' "sudo sh -c 'cd \"$STAGE\" && find . -type f -print0 | sort -z | xargs -0 sha256sum'" > '<pi-x-manifest>'
wc -l '<pc-x-manifest>' '<pi-x-manifest>'
diff -u '<pc-x-manifest>' '<pi-x-manifest>'
ssh '<pi-host>' "sudo /opt/edicius-hq/current/ops/pi/install-staged-transfer.sh tweets '$STAGE' && sudo mv /var/lib/edicius-hq/migration-input/tweets /var/lib/edicius-hq/tweets"
```

Transfer the Airfare archive, sync cursor, and journals together. It refuses an
existing Pi archive, verifies count/checksum equality, and never truncates
Supabase, the Pi journal, or the PC source:

```sh
(cd '<pc-local-data>/fares' && find . -type f -print0 | sort -z | xargs -0 sha256sum) > '<pc-airfare-manifest>'
STAGE="$(ssh '<pi-host>' 'mktemp -d /tmp/edicius-transfer.XXXXXXXX')"
scp -r '<pc-local-data>/fares/.' "<pi-host>:$STAGE/"
ssh '<pi-host>' "sudo sh -c 'cd \"$STAGE\" && find . -type f -print0 | sort -z | xargs -0 sha256sum'" > '<pi-airfare-manifest>'
wc -l '<pc-airfare-manifest>' '<pi-airfare-manifest>'
diff -u '<pc-airfare-manifest>' '<pi-airfare-manifest>'
ssh '<pi-host>' "sudo /opt/edicius-hq/current/ops/pi/install-staged-transfer.sh fares '$STAGE' && sudo mv /var/lib/edicius-hq/migration-input/fares /var/lib/edicius-hq/fares"
```

Transfer a private profile staging directory with the same privileged path,
then invoke its importer. The importer allows the empty target created by
`install.sh`, but a non-empty different target requires an explicit dated
backup/replace decision:

```sh
STAGE="$(ssh '<pi-host>' 'mktemp -d /tmp/edicius-transfer.XXXXXXXX')"
scp -r '<pc-profile-staging-directory>/.' "<pi-host>:$STAGE/"
ssh '<pi-host>' "sudo /opt/edicius-hq/current/ops/pi/install-staged-transfer.sh x-profile '$STAGE'"
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/import-x-profile.sh --dry-run /var/lib/edicius-hq/migration-input/x-profile'
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/import-x-profile.sh /var/lib/edicius-hq/migration-input/x-profile'
```

Perform the second manual action now. Then run disabled-unit verification and
one-shot tests; no unit is enabled here:

```sh
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/verify.sh'
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/verify.sh --live sentiment'
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/verify.sh --live x-posts'
ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/verify.sh --live market'
ssh '<pi-host>' 'sudo systemctl start edicius-airfare.service && sudo systemctl start edicius-sentiment.service'
ssh '<pi-host>' "sudo journalctl -u edicius-airfare.service -u edicius-sentiment.service --since '-15 minutes' --no-pager"
```

Checkpoint C passes when imports are idempotent, source/destination manifests
match, the profile is private, and unit verification/one-shots are healthy.

## Market Broadcast rollout checks

1. Confirm `edicius-market.service` is enabled and active on the Pi.
2. Confirm the deployed commit equals the merged commit.
3. Open Investing and verify the Realtime channel reaches `SUBSCRIBED`.
4. During an active provider move, verify the visible tick arrives within the
   500 ms publication window plus network latency.
5. Query `market_quotes` twice 10 seconds apart and verify `fetched_at` does not
   advance from live ticks; repeat after 60–90 seconds and verify a complete
   snapshot advances.
6. Check Supabase Realtime errors and Disk IO after rollout. Roll back the Pi
   release if private-channel joins fail or snapshot freshness exceeds 90 seconds.

## Scheduled Airfare failures

Apply [the collector run migration](../neon/migrations/20261130_airfare_run_failures.sql)
to Neon before activating this Pi release. Existing runs keep their original
counters and have null failure details.

For a failed scheduled run, read `records_seen`, `records_written`,
`records_failed` and `failure_details` together. The checks list gives the route,
query kind, error code and, for boards, departure date. A calendar refusal
with provider status 13 is recorded as `calendar-status-13`. A board response
without its expected data block is recorded as `missing-board-data`. The Pi
journal also reports the HTTP status, media type and byte count for that response.
To verify recovery, match the route and query kind, and the board date when
present, against a later collection. A successful pass can cover other routes.

The daily retention job waits up to five minutes for the shared Airfare lock.
If it still exits with status 75, check the active collector or sync job before
rerunning retention.

## Manual Airfare request worker activation gate

This branch only prepares the gate. It does not execute these commands against
the Pi or hosted Supabase, and installation leaves
`edicius-airfare-requests.service` disabled. Run this section only after the
pinned schema, release, protected environment, archive import, and disabled-unit
verification above have passed.

First prove the installed unit is disabled, start it without enabling it, and
require a post-start heartbeat. These commands run from the same Git Bash
operator shell used above:

```sh
ssh '<pi-host>' 'test "$(sudo systemctl is-enabled edicius-airfare-requests.service 2>/dev/null || true)" = disabled'
REQUEST_CUTOFF="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ssh '<pi-host>' 'sudo systemctl start edicius-airfare-requests.service'
ssh '<pi-host>' 'sudo systemctl is-active edicius-airfare-requests.service'
ssh '<pi-host>' "sudo /opt/edicius-hq/current/ops/pi/check-collector-run.py airfare-requests --cutoff '$REQUEST_CUTOFF' --wait-seconds 90"
ssh '<pi-host>' "sudo journalctl -u edicius-airfare-requests.service --since '$REQUEST_CUTOFF' --no-pager"
```

For the one manual Airfare canary, open the deployed Airfare page as the owner,
choose a live route/month, and press its circular refresh control once. The
accepted notification must appear, the row must show its spinner/progress, and
the completion notification must appear only after the Pi archive has synced to
Supabase. Record no payload or provider response. In the operator shell, prove
that the owner request completed after sync:

```sh
CANARY_STATE="$(docker run --rm --env SUPABASE_DB_URL --env REQUEST_CUTOFF --env EDICIUS_OWNER_BOOTSTRAP_ID postgres:16 sh -ceu "psql \"\$SUPABASE_DB_URL\" -X -A -t -v ON_ERROR_STOP=1 -v owner_id=\"\$EDICIUS_OWNER_BOOTSTRAP_ID\" -v cutoff=\"\$REQUEST_CUTOFF\" -c \"select status || '|' || (result->>'synced') from public.collector_requests where owner_id = :'owner_id'::uuid and operation = 'airfare-route' and created_at >= :'cutoff'::timestamptz and status = 'complete' and result->>'synced' = 'true' order by created_at desc limit 1;\"")"
test "$CANARY_STATE" = 'complete|true'
```

Before activation, prove stale health removes the control: stop the worker, wait
past the 90-second health window, refresh the Airfare page, and confirm the
circular refresh control is absent while the scheduled-Airfare status remains.
Then explicitly activate only the manual request worker and repeat the heartbeat
check with a new cutoff:

```sh
ssh '<pi-host>' 'sudo systemctl stop edicius-airfare-requests.service'
sleep 91
REQUEST_CUTOFF="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ssh '<pi-host>' 'sudo systemctl enable --now edicius-airfare-requests.service'
ssh '<pi-host>' "sudo /opt/edicius-hq/current/ops/pi/check-collector-run.py airfare-requests --cutoff '$REQUEST_CUTOFF' --wait-seconds 90"
ssh '<pi-host>' 'sudo systemctl is-enabled edicius-airfare-requests.service && sudo systemctl is-active edicius-airfare-requests.service'
```

## USD/PEN collector activation

`edicius-fx.timer` runs `scripts/fx-collect.py` every 60 seconds on UTC calendar
slots, including when the Pi's Europe/London clock changes. The timer allows
2 seconds of random delay and 1 second of accuracy; successful commercial
fetches become eligible again after 55 seconds to tolerate that variation. Each pass
captures the seven commercial houses and, when due (every 4 hours), the BCRP
interbank and SBS references, reconciling the last 14 days of references. Rows
go to a durable `observations` table and a replication outbox in
`/var/lib/edicius-hq/fx/outbox.sqlite` in one SQLite transaction. A remote
acknowledgement deletes only the outbox row. A remote outage delays replication
without discarding the Pi observation. The installer ships the units but never
enables them, and routine releases pause the FX timer only after it has been
enabled.

History for every source starts at 2026-10-01 00:00 America/Lima
(2026-10-01T05:00:00Z). Earlier data is intentionally absent. No upstream historical backfill is attempted. The existing remote observations from that date are imported into SQLite before authority changes. No house
publishes a downloadable archive. SBS is read through the BCRP series, not
from the SBS site, and SUNAT and Cuanto Está el Dólar are not collected.

1. Apply `supabase/migrations/20260929000000_fx_observations.sql` with the
   Checkpoint A commands from the release commit, then run its RLS tests:

   ```sh
   npx supabase db push --linked
   npx supabase test db supabase/tests/fx_observations.sql
   ```

2. Deploy that commit with `.\deploy-pi.cmd -Commit <full-40-character-sha>`.
   The FX timer stays disabled.
3. Run one bounded, writing pass as the service identity, and confirm its run:

   ```sh
   ssh '<pi-host>' 'sudo /opt/edicius-hq/current/ops/pi/verify.sh --live fx'
   ssh '<pi-host>' "sudo /opt/edicius-hq/current/services/api/.venv/bin/python /opt/edicius-hq/current/ops/pi/check-collector-run.py fx --cutoff '<utc-time-before-step-3>' --require-complete"
   ```

   The pass exits non-zero when any single source fails. Read the journal for
   the failing source before activating; one house being down does not stop
   the others from being written.

4. Enable the schedule and watch the first timed passes:

   ```sh
   ssh '<pi-host>' 'sudo systemctl enable --now edicius-fx.timer'
   ssh '<pi-host>' 'systemctl list-timers edicius-fx.timer --no-pager'
   ssh '<pi-host>' "sudo journalctl -u edicius-fx.service --since '-1 hour' --no-pager"
   ```

To roll back, stop the schedule without touching stored observations:

```sh
ssh '<pi-host>' 'sudo systemctl disable --now edicius-fx.timer'
```

`fx_observations` and the Pi outbox are kept; re-enabling the timer replays
any rows still pending. Restoring a release older than the FX units leaves the
timer stopped. Disable it as above before such a rollback, so a reboot does
not start a unit whose script the older release lacks.

### FX durable archive cutover

The following is an operator procedure, not a record that production has
already changed authority. Deploy the archive-capable release with the pinned
deployment script, then run this on the Pi after confirming
that `/opt/edicius-hq/current` resolves to the intended release SHA, the
`EDICIUS_OWNER_ID` in `/etc/edicius-hq/collectors.env` names the intended
owner, `COLLECTOR_DATA_BACKEND=neon`, and `DATABASE_URL` points to the Neon
branch containing the existing remote history from
2026-10-01. Never print the service credential. The archive command does not
fetch providers. It opens only the configured owner and endpoint.

On 2026-11-12, an isolated Neon branch supplied 81,436 FX observations to a
fresh SQLite archive on the operator machine. `PRAGMA integrity_check` returned
`ok`; all nine sources matched Neon by full key, count and content SHA-256. The
SQLite file measured 45,260,800 bytes. This proves the import and comparison
path against real rows, not that the live Pi has been backfilled or cut over.

On the Pi, create the private backup directory and define a command that runs
with the same service identity and environment as the FX unit:

```sh
sudo install -d -m 0700 -o edicius-collector -g edicius-collector /var/lib/edicius-hq/fx/backups
fx_archive() {
  sudo systemd-run --quiet --wait --collect --pipe \
    --uid=edicius-collector --gid=edicius-collector \
    --property=EnvironmentFile=/etc/edicius-hq/collectors.env \
    --property=WorkingDirectory=/opt/edicius-hq/current \
    --setenv=HOME=/var/lib/edicius-hq \
    --setenv=LOCAL_DATA_DIR=/var/lib/edicius-hq \
    /opt/edicius-hq/current/services/api/.venv/bin/python \
    /opt/edicius-hq/current/scripts/fx-archive.py "$@"
}
readlink -f /opt/edicius-hq/current
fx_archive backup --output /var/lib/edicius-hq/fx/backups/before-fx-cutover.sqlite
```

The `backup` command uses SQLite's online backup API, so it includes committed
WAL data. It needs only the local owner ID and SQLite file; remote credentials
are not needed. Preserve this backup and the remote rows throughout cutover.
Check a writing FX pass, then run an initial import while the FX timer remains
active:

```sh
fx_archive import --checkpoint /var/lib/edicius-hq/fx/import-initial.json
```

Each imported page commits before its checkpoint, so rerunning the same command
after a crash is safe. It never updates source health or queues imported rows.
A cursor can miss a remote row inserted behind it while collection is active.
For the final reconciliation, stop the timer, wait until
`edicius-fx.service` is inactive, and use a **new** checkpoint:

```sh
sudo systemctl stop edicius-fx.timer
while systemctl is-active --quiet edicius-fx.service; do sleep 1; done
fx_archive drain
fx_archive import --checkpoint /var/lib/edicius-hq/fx/import-final.json
fx_archive compare
```

Require `pending: 0` from `drain` and `matches: true` with equal counts and
SHA-256 digests for all nine sources from `compare`. Record the release SHA,
owner, cutoff, backup location and comparison output. Only then declare the Pi
the historical FX authority and run `sudo systemctl start edicius-fx.timer`.
The web still reads the existing latest/history RPCs. New successful commercial
captures with unchanged values produce at most one ten-minute heartbeat; a
failed provider produces none. The 1D/7D charts therefore contain fewer new
flat points while the fifteen-minute stale indicator remains meaningful.

After the timer resumes, inspect a healthy and a failing provider pass. Pause
the timer briefly again, wait for service inactivity, run `fx_archive drain`
and `fx_archive compare`, then resume it. Do not compare two datasets while
both are moving and interpret a transient mismatch as a lost row.

If any check fails, **Do not declare Pi authority**. Keep both copies and the
backup, investigate the mismatched source, and repeat the final import with a
fresh checkpoint. Restore collection only with archive-capable code. Do not
truncate remote history or roll back to a writer that does not archive new
observations. A disaster replay uses `fx_archive replay --checkpoint ...` only
against an isolated fixture destination; it performs idempotent upserts and
never deletes rows. The Pi card can still fail before queued observations reach
the remote replica. There is no automatic third copy or off-Pi backup target.

### FX source health and retry

The FX SQLite outbox also tracks each source's last attempt, last successful
fetch, safe error code, consecutive failures and next due time. Read it on the
Pi as the collector identity without starting a fetch or requiring Supabase:

```sh
sudo systemd-run --quiet --wait --pipe --collect \
  --uid=edicius-collector --gid=edicius-collector \
  --property=EnvironmentFile=/etc/edicius-hq/collectors.env \
  --property=Environment=LOCAL_DATA_DIR=/var/lib/edicius-hq \
  --property=WorkingDirectory=/opt/edicius-hq/current \
  -- /opt/edicius-hq/current/services/api/.venv/bin/python \
     /opt/edicius-hq/current/scripts/fx-collect.py --status
```

Use `--sources bcrp,sbs,kambista` to narrow the JSON output. All timestamps are
UTC. `last_success` is the time of a successful fetch, including a valid BCRP
response with no new market-day row. A pass reports failure while a skipped
commercial source is more than 15 minutes old or BCRP/SBS is more than five
hours old. Existing outboxes gain the health table on their first writing pass.

The first malformed Kambista response waits five minutes before retrying;
later failures use the normal 15-minute delay. Explicit HTTP 403 and 429
cooldowns take precedence. BCRP and SBS share one upstream request and can
therefore show the same failure. Journal diagnostics record an error code,
HTTP status, response byte count and processing stage, never the response body.
Relative retry delays start when the failure is handled, not at pass start;
HTTP-date Retry-After values are recalculated against that time. This prevents
a slow response from consuming the retry window before the error is received.

The minute cadence applies to healthy sources only. Existing `next_due` values
are preserved during deployment, including provider cooldowns; a healthy source
may take up to its previous five-minute slot to enter the new cadence. Official
references remain on the four-hour schedule. Unchanged commercial quotes still
produce only one persisted heartbeat per ten minutes, while each changed quote
is persisted immediately.

The service remains a single `oneshot`, and the CLI holds a nonblocking process
lock. A pass that exceeds a minute is not overlapped or replayed as a catch-up
burst; subsequent collection waits for a later available timer slot. Providers
are still fetched sequentially, and replication runs at the end of the pass, so
slow responses or remote outages can delay the minute target. Monitor pass
duration and pending outbox size as well as `last_success`; this is a nominal
cadence, not a one-minute delivery guarantee. To roll back, restore both the
collector scheduling code and timer from the previous pinned release, then
reload systemd and restart the timer. Do not reset source cooldowns or the archive.

## Cutover, observation, and rollback

Capture owner-scoped Supabase baseline counts and health for `collector_runs`,
`tweet_posts`, `sentiment_snapshots`, `market_quotes`, and Airfare replica
health before cutover. Save the result outside the repository without secrets.

```powershell
Set-Location '<pinned-checkout>\ops\pi'
.\cutover.ps1 -PiHost '<pi-dns-name>' -WhatIf
.\cutover.ps1 -PiHost '<pi-dns-name>' -LegacyApiBase 'http://127.0.0.1:8000'
```

If the loopback X watcher was never installed and its endpoint returns HTTP
404, use `-LegacyXAbsent` for both the WhatIf and real cutover. The switch
refuses to proceed unless it verifies that condition. If the exact Windows
Airfare task is also absent, add `-LegacyAirfareAbsent`; that condition is
checked independently at preflight and again immediately before Pi Airfare.

The script confirms full disabled Pi preflight and uses read-only
`GET /api/tweets/thsottiaux/refresh` (required HTTP `200` and expected handle)
to prove the local, loopback-only PC API is reachable before changing either PC
collector. At the X gate it issues the exact
`DELETE /api/tweets/thsottiaux/watch` and accepts only its `stopped` or `idle`
HTTP `202` response before repeating the disabled-unit X smoke and enabling Pi
X, so the two Chromium-owning watchers cannot run together. It repeats and
consumes a disabled-unit live smoke immediately before every enable operation,
and gates Sentiment, X, Market, and Airfare in that order.
Immediately before the final Airfare gate it stops the exact Windows task,
waits with a finite deadline until it is no longer running, disables it, and
rechecks both states before running the disabled Airfare service once and then
enabling its timer.
Each UTC-bounded gate requires a fresh owner-scoped `collector_runs` row
(`complete` for one-shots; a post-cutoff heartbeat for workers), service/timer
health, a known sanitized success signal, and no post-cutoff error/fatal/failure
journal output. Success markers use Debian 13's systemd message format, which
includes the unit name (for example, `Started edicius-tweets.service - Edicius X
post collector.`). On a failure it stops that collector and leaves later units
disabled; the PC X watcher remains stopped until a full rollback, including if
the Pi X or market gate fails.
The Airfare journal gate normalizes its successful `, 0 failed,` summary counter
before checking error words. Nonzero failure counts and other errors, including
errors on that same summary line, still fail the gate.

Observe rows, collector health, timers/services, and journal errors for seven
days. Retain unchanged PC data and the rollback path for the full seven-day PC
retention window. If rollback is required, it never deletes or truncates data:

```powershell
Set-Location '<pinned-checkout>\ops\pi'
.\rollback.ps1 -PiHost '<pi-dns-name>' -WhatIf
.\rollback.ps1 -PiHost '<pi-dns-name>' -LegacyApiBase 'http://127.0.0.1:8000'
```

Use the same `-LegacyXAbsent` switch for rollback when cutover used that mode;
rollback then confirms X absence again instead of creating a watcher that did
not exist before the migration. Likewise pass `-LegacyAirfareAbsent` only when
cutover verified no Windows task; rollback rechecks absence rather than creating
a task that did not exist before the migration.

Rollback stops/disables every Pi timer and service and confirms all are
inactive before it restarts the legacy PC X watcher with
`POST /api/tweets/thsottiaux/watch` (required HTTP `202`, expected handle, and
exactly `watching` state).
Only then does it enable the exact Windows airfare task. A failed Pi stop or
PC X restart reports partial rollback and leaves Windows airfare disabled; the
PC X watcher is not restarted until all Pi collectors are confirmed stopped.
Both scripts validate the loopback API base and `-WhatIf` performs no API,
remote, or scheduler mutation.

### Roll back only the manual request worker

This rollback does not change the scheduled collector. It removes the manual
refresh control after the health window while preserving scheduled Airfare data:

```sh
ssh '<pi-host>' 'sudo systemctl disable --now edicius-airfare-requests.service'
ssh '<pi-host>' 'test "$(sudo systemctl is-enabled edicius-airfare-requests.service 2>/dev/null || true)" = disabled'
ssh '<pi-host>' 'test "$(sudo systemctl is-active edicius-airfare-requests.service 2>/dev/null || true)" = inactive'
```
