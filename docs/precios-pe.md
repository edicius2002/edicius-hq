# Precios PE in Edicius HQ

The authenticated route `/precios-pe` serves the price catalog on the existing HQ origin. The browser calls `/api/precios` with its HQ session. The function validates a read-only catalog path and places a short-lived request in the private `precios_relay` schema. The Pi listens for notifications and retrieves the response from its own FastAPI service at `127.0.0.1:8086`. PostgreSQL on the Pi holds the catalog and all price history.

The server deletes each request and its response after delivery or timeout. A worker poll also clears expired requests after a process restart. The relay role can claim requests and return results through two functions. It has no direct table access. The listener maintains a direct connection to HQ PostgreSQL while the worker is online.

## Deployment

1. Deploy the catalog from the precios-pe repository and verify a local search. The web process uses a read-only database role.
2. Apply `neon/migrations/20261201_precios_relay.sql` to the existing HQ database as its application owner. Provision an independent random password for `precios_relay_worker`. Store its direct, TLS-enabled connection in `PRECIOS_RELAY_DATABASE_URL` inside the root-owned, mode-0600 file `/etc/edicius-hq/precios-relay.env`.
3. Install `ops/pi/precios-relay-worker.py` under `/opt/precios-pe/ops/` and its systemd unit from `ops/pi/systemd/`. Reload systemd and enable `edicius-precios-relay.service`. It uses the existing HQ Python environment on the Pi. Its only HTTP destination is the local catalog.
4. Deploy HQ to the existing Vercel project. The iframe, its JavaScript and CSS, and catalog data load through authenticated, allowlisted GET requests to the Pi. Release UI changes from the private precios-pe repository.
5. Verify that an anonymous request to `/api/precios?path=/api/stores` returns 401. With an HQ session, open the catalog, search for an item and open its price history. An unavailable Pi should produce an explicit error.

See the precios-pe repository's operations guide for the checked off-Pi backups and recovery procedure.
