# Heron Contracts

A multi-tenant contract lifecycle app. Owners upload contract PDFs, the system reads the key terms locally, each organisation's own approval rules decide who in legal must approve, and a daily check handles renewals, notice deadlines and contract ends. Partner systems connect through a public API and webhooks.

The original brief is in [docs/BRIEF.md](docs/BRIEF.md).

- **Backend:** Node 22, TypeScript, Express 5, MySQL 8.4, Redis (sessions, queues, rate limits, live updates), BullMQ worker.
- **Frontend:** React 19, TypeScript, Vite.
- **Infrastructure:** Docker Compose runs two API containers behind nginx, one worker, MySQL, Redis, S3-compatible storage (SeaweedFS) and Mailpit.

## Run it

You only need Docker Engine and Docker Compose v2. Run these from the repository root.

```sh
# 1. Build and start everything (first build takes a few minutes)
docker compose up -d --build

# 2. Seed two demo organisations, with users of every role, counterparties, rules and contracts
docker compose run --rm cli seed

# 3. Optional: load 200,000 contracts into the first organisation (about 30 seconds here)
docker compose run --rm cli load-large
```

| What | Where |
| --- | --- |
| The app | http://localhost:8080 |
| Emails (Mailpit) | http://localhost:8025 |
| API docs (Swagger UI) | http://localhost:8080/api/docs |
| OpenAPI description | http://localhost:8080/api/v1/openapi.json |
| Liveness / readiness | http://localhost:8080/healthz, http://localhost:8080/readyz |
| Metrics (Prometheus text) | http://localhost:8080/metrics |

`docker compose up` waits for the `setup` container, which runs the database migrations and creates the storage bucket. Both API containers report themselves in an `X-Served-By` response header, so you can watch nginx alternate between them:

```sh
for i in 1 2 3 4; do curl -s -o /dev/null -D - http://localhost:8080/healthz | grep -i x-served-by; done
```

`seed` is safe to run again: it skips organisations that already exist. To start again from a clean database, run `docker compose run --rm cli seed --reset`, or wipe every volume with `docker compose down -v`.

## Demo logins

Every seeded user's password is **`Heron-demo-2026`**.

| Organisation | Role | Email |
| --- | --- | --- |
| Kestrel Freight Co. (Australia/Sydney, default notice 2 months) | Admin | `admin@kestrel.example` |
| | Admin | `admin2@kestrel.example` |
| | Contract owner | `owner@kestrel.example` |
| | Contract owner | `owner2@kestrel.example` |
| | Legal reviewer | `legal@kestrel.example` |
| | Legal reviewer | `legal2@kestrel.example` |
| Marlow & Pike Architects (Europe/London, default notice 1 month) | Admin | `admin@marlowpike.example` |
| | Contract owner | `owner@marlowpike.example` |
| | Legal reviewer | `legal@marlowpike.example` |
| | Legal reviewer | `legal2@marlowpike.example` |

The seed creates contracts in every state, with notice deadlines spread from the past to two years ahead. Some are due within 30 days and are marked. The three sample PDFs go through the real upload and reading pipeline.

## API keys

The seed creates two keys for each organisation:

| Organisation | Access | Key |
| --- | --- | --- |
| Kestrel Freight Co. | read-write | `hk_kestrel1_demo-read-write-key-for-kestrel-freight` |
| Kestrel Freight Co. | read-only | `hk_kestrel1_demo-read-only-key-for-kestrel-freight` |
| Marlow & Pike Architects | read-write | `hk_marlow01_demo-read-write-key-for-marlow-and-pike` |
| Marlow & Pike Architects | read-only | `hk_marlow01_demo-read-only-key-for-marlow-and-pike` |

To create a new key, use either of these:
- **In the app:** sign in as an Admin and go to **Settings → API keys → Create key**. Choose read-only or read-write and a per-minute limit. The key is shown once.
- **From the command line:** `docker compose run --rm cli create-api-key --org 1 --name "Procurement" --access read_write`. Use `--org 2` for Marlow & Pike.

Try it:

```sh
KEY=hk_kestrel1_demo-read-write-key-for-kestrel-freight
curl -s -H "Authorization: Bearer $KEY" "http://localhost:8080/api/v1/contracts?state=active&limit=5"
curl -s -H "Authorization: Bearer $KEY" -F file=@samples/sample-1.pdf -F external_reference=PO-1234 http://localhost:8080/api/v1/contracts
```

How the public API works:
- **Rate limit:** each key has a per-minute limit, 120 by default and set per key. The limit is shared by both API containers. Responses carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Past the limit the API answers `429` with `Retry-After`.
- **Paging:** lists use an opaque `cursor` ordered by last change, so `changed_since` plus the cursor lets a partner sync incrementally.
- **Webhooks:** requests are signed with `X-Heron-Signature: t=<unix>,v1=<hex>`, an HMAC-SHA256 of `<t>.<raw body>` with the webhook's secret. Details are in the OpenAPI description.

## Running the daily check for a chosen date

The worker runs the daily check on its own: hourly, with each organisation processed once per local day. The check:
- renews Active auto-renewing contracts whose notice deadline has passed;
- ends contracts whose end date has passed;
- emails the owner and all Admins once when a notice deadline is 30 days away.

To run it as if today were a given date, use either of these:
- **From the command line:** `docker compose run --rm cli daily-check --date 2027-03-01`. Add `--org 1` to run it for one organisation only. It prints what it renewed, ended and reminded.
- **In the app:** sign in as an Admin, open **Daily check & tools**, pick a date and choose **Run daily check**. Past runs are listed below.

Running the check twice for the same date changes nothing the second time. Reminder emails appear in Mailpit. After `load-large`, a far-future date will renew or end tens of thousands of contracts and queue thousands of reminder emails, so expect Mailpit to fill up.

## Tests

```sh
docker compose run --rm tests
```

This runs 52 tests in a separate `heron_test` database and Redis database 1, so your demo data is untouched. It needs the stack from `docker compose up` to be running.

The **unit tests** cover:
- calendar-date arithmetic, including month-end clamping and leap years;
- approval-rule matching;
- term extraction across several layouts.

The **integration tests** drive the HTTP API through:
- the full lifecycle, with the rule that nobody approves what they submitted;
- timezone-sensitive notice deadlines;
- daily-check renewal and ending, and that running it again changes nothing;
- automatic rejection and resubmission after negotiation;
- who can see signatory IDs;
- cursor paging, 429 rate limiting and revoked keys;
- reports.

## Project layout

```
backend/    Express API, worker and CLI (one image, three entry points)
  src/domain/       business rules: contracts workflow, approval rules, dates, extraction, daily check
  src/http/         routes, auth, public API, OpenAPI
  src/jobs/         webhook delivery, CSV export
  src/db/migrations SQL migrations (run by the setup container)
  test/             unit and integration tests
frontend/   React app, served by nginx
docker/     nginx config (load balancer + static files), MySQL init
samples/    example contracts from the brief
```

## Notes

### What I prioritised

1. **Correct rules over breadth.** I treated the workflow, approval rules, date arithmetic and renewal/notice handling as the core of the product:
   - All of it is server-side, in plain modules in `backend/src/domain`, and unit- or integration-tested.
   - Contract dates are `YYYY-MM-DD` strings throughout: in MySQL `DATE` columns, in the API and in the UI. They never pass through a JavaScript `Date`, so timezones can't shift them.
   - "Today" is always worked out in the organisation's timezone.
2. **Safe under concurrency and with several API containers.**
   - Every contract change locks the row (`SELECT … FOR UPDATE`) and checks a `version` number. A stale save gets `409 stale_version`, and the UI tells the user and offers to reload.
   - Side effects (live events, webhooks, emails) are queued only after the transaction commits.
   - Sessions, rate limits, presence and socket.io fan-out all live in Redis, so either API container can serve any request. Websockets don't need sticky sessions.
3. **Tenant isolation and sensitive data.**
   - Every query is scoped by organisation, plus the role's visibility rule: owners see their own contracts; reviewers see those with a task for them.
   - Signatory ID numbers are encrypted with AES-256-GCM. Owners can write them but never read them. Admins can reveal one only while recording the signing of a Ready to sign contract with that counterparty, and each reveal is audited.
   - API keys and session tokens are stored only as hashes.
   - Webhook URLs are checked against private and loopback addresses. Compose relaxes this check for local testing.
   - Mutating requests from the browser need a custom header as a CSRF guard.
4. **Scale.**
   - The 200k load uses multi-row inserts plus set-based SQL for reviews and tasks, and takes about 25 seconds on my machine.
   - List filters and sorts are backed by composite indexes. Typical list pages answer in about 20 ms with 200k contracts.
   - CSV export streams rows in batches from the worker into S3 (multipart upload). The user downloads the file from the **Exports** page when it is ready.
5. **A UI people can work in.** It is a quiet, document-like design with hairline rules, a serif for headings and tabular figures. Some details:
   - Extracted values show a confidence marker; hover it to see the line the value came from.
   - Notice deadlines within 30 days are flagged in the list.
   - The detail page shows who else is viewing.

### Contract reading: what it copes with

Extraction is local and rule-based (pdf.js text plus `backend/src/domain/extraction/extract.ts`), so every value can be explained. The steps run in this order, and each step has a fixed confidence.

1. **Labelled lines.** Each field has a list of label synonyms, with a confidence tier for each. Some examples:
   - **Counterparty:** "Counterparty", "Supplier", "Vendor", "Landlord", "Licensor", "Client".
   - **Value:** "Contract value", "Total fees", "Contract sum", "Annual rent".
   - **Start date:** "Start date", "Commencement date", "Effective date".
   - **End date or term:** "End date", "Expiry date", "Term", "Initial term", "Duration".
   - **Notice, renewal:** "Notice period", "Automatic renewal", "Renewal term".

   The value can be on the same line or the next one.
2. **Sentences.** For example, "Either party may end this agreement by giving six (6) months' notice", "renews automatically for successive 12-month periods", "for a term of 24 months", "commencing on 1 September 2026".
3. **Weak fallbacks.** An all-caps heading is taken as the title, and a company-looking name ("… Pty Ltd", "Ltd", "Inc", "GmbH" and similar) as the counterparty.

It also handles these formats:
- **Dates:** `2026-09-01`, `1 Sep 2026`, `1st September 2026`, `September 1, 2026`, `01/09/2026`. Slash dates are read day-first; if the day is 12 or less the order is ambiguous, so confidence is lowered.
- **Durations:** numbers or words, including "six (6) months". Days, weeks and years are converted to months, with lower confidence when the conversion isn't exact.
- **Amounts:** with currency symbols or codes, thousands separators and "k" or "m".
- **Missing values** stay empty with confidence 0.

If only a term is given, the end date is calculated from it (start + term − 1 day), and the contract shows that it was calculated. The category is suggested by keyword scoring over the whole text.

It does not cope with:
- scanned PDFs (out of scope, and they fail with a clear "no text layer" message that has a retry);
- values that are only in tables whose cells pdf.js splits across lines in unusual orders;
- several contracts in one PDF.

When the owner uploads a revised version, it is read again. New values replace the old ones only while the contract is Draft or in Negotiation, and any manual correction is visible in the history.

### Assumptions I made

- **Renewal by hand** ("any time before its end date") is allowed strictly before the end date. On the end date itself it's too late.
- **"Renews the day after the deadline"**: the daily check renews a contract when it runs on any date after the notice deadline. If the check missed several days or several renewal periods, it catches up: it renews repeatedly until the next deadline is in the future, and records one renewal per period.
- **Auto renewal not stated:** treated as "no" by rules and by the daily check. The value shows as unknown in the UI so the owner can set it.
- **Rule conditions on a missing value** (for example, value not extracted) don't match, except "does not equal", which matches.
- **Admin approvals:** Admins can approve when a rule asks for Admins or names them. The "nobody approves what they submitted" rule applies to them too. If the rule's group contains nobody other than the submitter, submission fails with a clear message rather than creating a review nobody can finish.
- **Negotiation:** the owner must upload a revised document before resubmitting, as the brief describes. The rules are then checked again from scratch.
- **Changing the default notice period** recalculates the notice deadline of every contract that has no notice period of its own.
- **Contract value has no currency**, as the brief says. The UI shows plain numbers.

### Deviations and substitutions

- **SeaweedFS instead of MinIO for S3-compatible storage.** The MinIO images were withdrawn from Docker Hub and Quay this year, so they no longer pull on a clean machine, and LocalStack is heavy. The app talks to storage only through the AWS SDK v3 (`S3Client`, with `@aws-sdk/lib-storage` for streaming uploads). A custom endpoint and path-style addressing are switched on only when `S3_ENDPOINT` is set. On AWS, unset it and the default credential chain is used.
- **The test runner ships in the backend image** (dev dependencies are kept) so that `docker compose run --rm tests` works without Node on the host. A production image would add an `npm prune --omit=dev` stage.

### Left out, or would do next

- **Sign-in:** no password reset or invitation emails. Admins set an initial password when adding a user.
- **No SSO** and no multi-factor authentication.
- **Email delivery:** emails go through a queue and are retried; there is no per-user email preference.
- **Webhook payloads** carry the contract's public representation, not a diff.
- **No PDF preview in the browser.** You can download the file and view the extracted text.
- **Extraction** would benefit from a layout-aware pass, using pdf.js coordinates to pair label and value cells in tables. A small local ML model could rank candidates, but I stayed with explainable rules.
- **Frontend tests:** there are no browser tests in the repo. I checked the UI flows by hand and with a throwaway Playwright script: upload → reading → submit → approve → live update on the owner's open page.
- **Secrets:** the field-encryption key and the demo passwords are in `docker-compose.yml` for convenience. In production they would come from a secrets manager.
