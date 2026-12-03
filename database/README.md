# Local SQL contract tests

The migrations in this directory build a disposable PostgreSQL database for the pgTAP suite. The bootstrap provides the roles, auth schema, and extensions that the fixtures expect. The application’s Neon migrations live in [neon/migrations](../neon/migrations/).

From the repository root, use a local Docker engine and PowerShell. Create a dedicated container with the official Debian-based PostgreSQL 17 image. The server listens only on its Unix socket. Installing pgTAP can also update the PostgreSQL server package, so restart the container before running the suite.

```powershell
docker run --detach --name edicius-test-postgres --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17 -c listen_addresses=
docker exec edicius-test-postgres sh -ec 'apt-get update -qq && apt-get install -y --no-install-recommends postgresql-17-pgtap'
docker restart edicius-test-postgres
./scripts/test-airfare-history-pagination.ps1 -Create
```

Each `-Create` run prints its generated database name, replays all migrations in filename order, and runs every SQL file in `database/tests`. Set `$testDatabase` to that printed name to rerun an individual regression against the same database.

```powershell
./scripts/test-airfare-history-pagination.ps1 -Database $testDatabase -Tests database/tests/airfare_history_pagination.test.sql
```

With the Windows API test environment installed under `services/api/.venv`, use the same disposable database for the concurrent reader/writer and importer tests.

```powershell
./scripts/test-airfare-history-concurrency.ps1 -Database $testDatabase
```

To release the disposable container and its anonymous volume after testing, run `docker rm -fv edicius-test-postgres`.
