# RailbirdAI 2027 backend foundation

This change set prepares a dedicated `railbird-api` Worker and a D1/R2 data
plane. It does **not** deploy production, does **not** push to `master`, and
does **not** modify `wrangler.toml` / the shared `cloudflare-worker`.

## What landed

- `wrangler.railbird.toml` — Worker name `railbird-api`, same Railbird KV/D1/R2
  bindings, `ALLOWED_ORIGIN=https://railbirdai.com`.
- `.github/workflows/deploy-railbird-api.yml` — manual dispatch only; requires
  typing `railbird-api`.
- `.github/workflows/deploy-worker.yml` — shared Worker auto-deploy on `master`
  is paused unless `vars.DEPLOY_SHARED_WORKER=true` or someone runs
  `workflow_dispatch`.
- `migrations/0001_railbird_2027_foundation.sql` — `picks`, `outcomes`,
  `race_runners`, `race_results`.
- Dual-write from `/api/picks/log` and `/api/picks/settle`; `/api/picks/stats`
  uses SQL `GROUP BY` only after D1 holds at least as many picks as KV, or
  after `RAILBIRD_D1_READS=1`.
- Idempotent `POST /api/picks/auto-settle` from `RACE_HISTORY` / D1 results.
- Immutable `entries/{TRACK}-{DATE}-{timestamp}.json` snapshots when a warm
  contains runners; runnerless payloads no longer clobber a runner-bearing
  latest file.
- `/health` and `/api/status` report unsettled picks older than 24h and
  completed cards with official results but zero archived runners.
- `packages/scoring` is the canonical scoring module.
- `workerBaseUrl()` accepts an allowlisted `?workerUrl=` for
  `railbird-api.jhwiv-online.workers.dev` (plus localhost), and that override
  is used by entries, results, picks, and analytics traffic. Default remains
  the current production Worker until cutover.
- `wrangler.railbird.toml` ships with **no cron triggers** so a side-by-side
  deploy cannot double-write the shared KV/R2/D1 bindings.
- `app.html` is still referenced by tests and Pages, so it stays and is kept
  in scoring/version sync with `index.html`.

## Manual cutover (after PR merge)

1. Apply D1 migrations (does not deploy a Worker):
   ```
   npx wrangler d1 migrations apply railbird --remote --config wrangler.railbird.toml
   ```
2. Backfill existing KV picks/outcomes into D1 with
   `scripts/migrate_kv_picks_to_d1.js` after dumping ENGINE_ACCURACY.
3. Side-by-side deploy of the dedicated Worker only:
   ```
   npx wrangler deploy --config wrangler.railbird.toml
   ```
   or GitHub Actions → **Deploy railbird-api Worker** → confirm `railbird-api`.
4. Point a test client at the new Worker:
   `https://railbirdai.com/?workerUrl=https://railbird-api.<account>.workers.dev`
   or set `RAILBIRD_WORKER_URL` for the daily pick scripts.
5. Compare `/api/picks/stats` and `/health` against the shared Worker.
6. Only after that comparison: switch the PWA default `workerBaseUrl()`, turn
   off shared-Worker crons, and set `DEPLOY_SHARED_WORKER=true` if the shared
   Worker still needs a final compatible deploy.

Do not run `wrangler deploy` with the default `wrangler.toml` as part of this
foundation work.
