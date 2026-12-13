# E2E verification suites

Playwright scripts run against a local `wrangler dev --port 8791 --local --test-scheduled`.
`--test-scheduled` is required: verify-stacks fires the cron through `/__scheduled`, which 404s without it.

    scripts/reset-local-db.sh            # fresh local state: clears .wrangler/state, applies all migrations
    npx wrangler dev --port 8791 --local --test-scheduled # from the repo root, leave running
    cd test/e2e && npm i                 # once — Playwright pinned in package.json (uses the cached chromium)
    node verify-<suite>.mjs              # one suite
    npm test                             # every suite, stops at the first failure

Test login: sitetest@test.com / testpass123 — suites register it on a fresh DB.
Set `SHOTS=/some/dir` to save screenshots from suites that take them.

If the dev log shows `Reloading local server...` over and over (and suites fail
with `Request failed`), the watcher is reacting to SQLite `-shm` files under
`.wrangler/state` inside the asset dir. Keep local state outside the repo:

    P=/tmp/pepstate; npx wrangler d1 migrations apply peptideos_db --local --persist-to $P
    npx wrangler dev --port 8791 --local --test-scheduled --persist-to $P

`.wrangler/` is local-only (gitignored). If `wrangler dev` dies with
`_cf_ALARM has 3 columns but 2 values were supplied`, run `scripts/reset-local-db.sh`.

Unit tests (pure stack logic, no server needed), from the repo root:

    node --test test/unit/*.test.mjs
