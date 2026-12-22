# Pi-backed production

The web client uses the same origin for authentication and data. Vercel forwards
authorized requests to the Pi gateway. The gateway listens on loopback and
sends database requests to PostgREST, which enforces JWT verification and RLS.

## Before a release

- Keep application secrets and host-specific provisioning files outside Git.
- Set `VITE_PI_GATEWAY_ENABLED=true` at build time and for Vercel functions.
  Set `PI_GATEWAY_ORIGIN` and `PI_GATEWAY_SECRET` only in the server environment.
  The origin must be an HTTPS origin without a path. Use a high-entropy shared
  secret of at least 32 bytes. Keep both upstream routing flags unset on the Pi.
- Run `npm ci`, `npm run typecheck:node`, `npm run test:node` and
  `node ops/pi/gateway/build.mjs`. The gateway requires the compiled API
  modules under `ops/pi/gateway/dist`. Deploy these with the matching server
  and gateway modules and production dependencies. The Pi needs its own
  server credentials and a loopback PostgreSQL connection on port 5433.
- Check the actual service overrides before replacing a collector release.
  A pinned release may use per-unit read-only mounts for the active modules.
  A new base directory changes the mount targets. Keep the current release
  and its overrides available for rollback.

## Verify before promotion

Check that anonymous data reads and document requests return 401 and the
authentication key set returns 200. An authenticated session on the production
origin must load posts, FX latest and FX history. Check both successful data
reads and rejection of access to another owner's data using test identities.
Do not promote a build that changes the active database.

The scheduled SEACE core refresh records separate runs for processes and
contracts. A partial failure still exits with an error. Check both per-source
timestamps before marking recovery complete. The notices timer and manual
all-source requests retain their own scopes.

## Data protection

Keep automated retention and release replacement paused during reconciliation.
Check the daily user backup service and verify the latest archive checksum.
The seven rotating slots share the Pi disk. Keep an encrypted off-device
copy and test restoration to a separate database before enabling pruning.
If reconciling a legacy database, compare document revisions, timestamps and
owner mappings in isolation. Preserve writes made since cutover. Do not
replace the active database or import legacy sessions and signing keys.
