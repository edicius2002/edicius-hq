# Precios PE in Edicius HQ

The authenticated route `/precios-pe` serves the price catalog on the existing HQ origin. The browser calls `/api/precios` with its HQ session. The function validates a read-only catalog path and places a short-lived request in the private `precios_relay` schema. The Pi listens for notifications and retrieves the response from its own FastAPI service at `127.0.0.1:8086`. PostgreSQL on the Pi holds the catalog and all price history.

The server deletes each request and its response after delivery or timeout. A worker poll also clears expired requests after a process restart. The relay role can claim requests and return results through two functions. It has no direct table access. The listener maintains a direct connection to HQ PostgreSQL while the worker is online.

## Deployment

1. Deploy the catalog from the precios-pe repository and verify a local search. The web process uses a read-only database role.
2. Apply `neon/migrations/20261201_precios_relay.sql` to the existing HQ database as its application owner. Provision an independent random password for `precios_relay_worker`. Store its direct, TLS-enabled connection in `PRECIOS_RELAY_DATABASE_URL` inside the root-owned, mode-0600 file `/etc/edicius-hq/precios-relay.env`.
3. Install `ops/pi/precios-relay-worker.py` under `/opt/precios-pe/ops/` and its systemd unit from `ops/pi/systemd/`. Reload systemd and enable `edicius-precios-relay.service`. It uses the existing HQ Python environment on the Pi. Its only HTTP destination is the local catalog.
4. Deploy HQ to the existing Vercel project. The iframe HTML and catalog data load through authenticated, allowlisted reads from the Pi. HQ serves the matching JavaScript and CSS from immutable, content-addressed Vercel URLs.
5. Verify that an anonymous request to `/api/precios?path=/api/stores` returns 401. With an HQ session, open the catalog, search for an item and open its price history. An unavailable Pi should produce an explicit error.

See the precios-pe repository's operations guide for the checked off-Pi backups and recovery procedure.

## Updating catalog assets

Run `node scripts/publish-precios-assets.mjs <catalog-checkout> <catalog-commit>` in HQ whenever the catalog HTML, JavaScript or CSS changes. Commit the updated manifest and generated assets together. The command builds just the browser code and styles from that Git revision. Keep previously published files so open tabs can still use their pinned URLs.

HQ recognizes the supported HTML template by its SHA-256 after removing the dynamic bootstrap value from the hash input. It preserves the original bootstrap in the response. A different template continues to load its own matching assets through the private relay. A JS- or CSS-only change becomes visible in HQ when its new manifest is deployed.

## Following a request

For a signed-in request, copy `X-Precios-Request-Id` from the response. Find that UUID in Vercel function logs (event `precios_relay`) and in `journalctl -u edicius-precios-relay.service` on the Pi (event `precios_worker`). Both log the allowlisted route without query parameters or offer IDs. Compare durations recorded on the same host, or use `queue_ms` from PostgreSQL's clock to measure admission to the last claim.

The Vercel record includes `auth_ms`, `connect_ms`, `lock_ms`, `enqueue_ms`, `wait_ms`, final read time `read_ms` and poll count when their stages complete. A worker status of 504 appears as `worker_response`. On the Pi, `http_timeout` identifies the worker's own HTTP deadline. An upstream 504 appears as `http_done` with status 504. A Vercel deadline records `unclaimed`, `claimed_unfinished`, or `row_missing` from the final database operation. Look for `claimed`, `http_done` and `finish_returned` in order. The finish function can return after Vercel has deleted the row. Vercel's `worker_response` confirms delivery.

The existing schema supports either release order. Install the worker at `/opt/precios-pe/ops/precios-relay-worker.py`, the path in the service's `ExecStart`. Compare its SHA-256 with the released worker and check for `listener_ready` after restarting the service. Send a signed-in read and match the UUID before comparing load tests between releases.
