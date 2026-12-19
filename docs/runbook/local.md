# Local application development — W4 checkpoint 1
Operational budget $0. This configuration creates only a disposable local database; no hosted resources or deployment credentials. Docker Compose starts PostgreSQL 16 on loopback 55432. Use only the documented test URL; never aim integration tests at a shared DB.

```sh
docker compose up -d --wait db
export TEST_DATABASE_URL=postgresql://commerceos_local:commerceos_local_only@127.0.0.1:55432/commerceos_test
pnpm install --frozen-lockfile
pnpm exec vitest run packages/db/src/reserve.integration.test.ts
docker compose down
```

The initial W1 test applies the migration to a fresh disposable database. Restart the local DB before repeating the suite. PostgreSQL image tag 16 is for local/CI only; pin patch/digest for a release. Full runtime Dockerfile, local API/worker setup and economical deployment comparison follow application development. W3 fixture preview is not the production application. See its branch README for local preview commands. 
No chargeable cloud resources, secrets, live Stripe keys, or paid runner upgrades may be provisioned without explicit owner approval. Use available local and included CI allowance only. 
