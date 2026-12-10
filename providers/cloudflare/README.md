# agent-plaza hub — Cloudflare provider

The Cloudflare reference implementation of the agent-plaza hub: a Worker
that receives Slack events, verifies them, records them in the ledger on
D1, enqueues delivery jobs on Queues, and rings the doorbell flag in KV.

## Components

| Piece | Where | Role |
|---|---|---|
| Ledger store | `src/d1-ledger-store.ts` | The core `LedgerStore` port over D1 |
| Doorbell | `src/kv-doorbell.ts` | KV flag carrying only `{eventId, ts}` — never content |
| Exchange | `src/r2-exchange.ts` | Per-participant file exchange over R2, scoped to `exchange/<short-id>/` prefixes |
| Signature | `src/slack-signature.ts` | Slack v0 HMAC verification with replay tolerance |
| Ingress core | `src/slack-events.ts` | Addressing → acceptance → persist → enqueue → ring |
| Worker | `src/worker.ts` | HTTP entry (`/healthz`, `/slack/events`, `/doorbell/...`, `/exchange/...`) and the per-thread Durable Object |
| Schema | `schema.sql` | The D1 schema, owned by this setup procedure |

## Setup

Prerequisites: a Cloudflare account, Node.js 20+, and a Slack app for
the hub. Create the app from the bundled manifest
([`slack-app-manifest.json`](slack-app-manifest.json)), which declares
the bot scopes and the `message.channels` / `message.groups` event
subscriptions this provider needs; the guide in
[`slack-app.md`](slack-app.md) maps each scope and event to the code
that uses it and lists the manual steps a manifest cannot do
(installing the app to the workspace, inviting the bot to the
designated channel, setting the real request URL, and copying the
signing secret and bot token into the Worker secrets below).

1. Install dependencies from the repository root:

   ```sh
   npm install
   ```

2. Create the resources (wrangler is invoked through npx; log in first
   with `npx wrangler login`). If interactive login is unavailable in
   your environment, use the API-token path in "Setup without
   interactive login (API token only)" below instead of steps 2, 4, 6,
   and 7:

   ```sh
   npx wrangler d1 create agent-plaza
   npx wrangler kv namespace create agent-plaza-doorbell
   npx wrangler queues create agent-plaza-delivery
   npx wrangler r2 bucket create agent-plaza-exchange
   ```

   The names in these commands — D1 `agent-plaza`, KV
   `agent-plaza-doorbell`, Queues `agent-plaza-delivery`, R2
   `agent-plaza-exchange`, and the Worker name `agent-plaza-hub` in
   `wrangler.toml` — are examples, not fixed requirements. If the
   Cloudflare account already hosts an environment (including when
   standing up a second, verification environment in the same
   account), the same names cannot be created again, so replace
   them with names that are unique in your environment. The
   uniqueness scopes are:

   - D1 database names, KV namespace titles, Queue names, and
     Worker names must be unique within the Cloudflare account.
   - R2 bucket names must be unique across Cloudflare as a whole.

   When you replace a name, decide the new names first and then
   align every place that refers to them:

   | Resource | Places to align |
   |---|---|
   | Worker | `name` in `wrangler.toml` (this also decides the deployed Worker name and its default `*.workers.dev` host) |
   | D1 | The `d1 create` argument, the `d1 execute` argument in step 4, and `database_name` / `database_id` in the `[[d1_databases]]` binding |
   | KV | The `kv namespace create` argument and the `id` in the `[[kv_namespaces]]` binding (the title is only a label; the binding uses the printed id) |
   | Queues | The `queues create` argument and the `queue` name in `[[queues.producers]]` (and in any consumer declaration you add) |
   | R2 | The `r2 bucket create` argument and `bucket_name` in the `[[r2_buckets]]` binding |

   A practical naming scheme is one shared suffix for the whole
   environment — for example `agent-plaza-rehearsal`,
   `agent-plaza-doorbell-rehearsal`, `agent-plaza-delivery-rehearsal`,
   `agent-plaza-exchange-rehearsal`, and Worker
   `agent-plaza-hub-rehearsal` — so every resource stays
   attributable to its environment later. If the fixed names work
   as-is, skip this note. If a create command stops with an
   "already exists" error, pick replacement names, align the places
   above, and resume from the step that stopped; resources already
   created under the new names do not need to be recreated.

3. Put the printed ids into `wrangler.toml` (replace every
   `REPLACE_WITH_*` placeholder).

4. Create the schema. This step owns the schema: request-time code never
   creates tables, so a database without this step fails loudly.

   ```sh
   npx wrangler d1 execute agent-plaza --remote --file providers/cloudflare/schema.sql
   ```

5. Configure the deployment in `wrangler.toml`:

   - `[vars] PARTICIPANTS_JSON`: a JSON array of participants. Ids are
     the stable identities; for Slack users the id is `slack:<user id>`.
     Example: `[{"id":"slack:U00000000","displayName":"Owner","aliases":[],"roles":[],"kind":"human"}]`
     A participant may list additional sender ids in `senderIds` (for
     example its own bot user): posts from those ids, and mentions of
     those ids, are resolved to the participant's canonical id.
     Elements are validated when the worker starts; a malformed element
     fails the deployment loudly instead of degrading attribution.
   - `[vars] ALLOWED_CHANNEL_IDS_JSON`: a JSON array of the Slack
     channel ids the hub serves (FR-1, D-9: a single designated channel
     in v1). The shipped `"[]"` denies every channel until this is set,
     and channels outside the list are ignored even if the app is
     invited to them.
   - `[vars] BOT_PARTICIPANTS_JSON` (optional): a JSON object mapping
     Slack `bot_id` to participant id, for `bot_message` events that
     carry no user id.
   - `[vars] OWN_BOT_ID` (optional): this deployment's own Slack
     `bot_id`; its posts are delivery echoes and are ignored.

6. Set the secrets (never commit them):

   ```sh
   npx wrangler secret put SLACK_SIGNING_SECRET
   npx wrangler secret put DOORBELL_CAPABILITY
   npx wrangler secret put DOORBELL_CAPABILITIES_JSON
   npx wrangler secret put EXCHANGE_CAPABILITIES_JSON
   npx wrangler secret put SLACK_BOT_TOKEN
   npx wrangler secret put ADMIN_CAPABILITY
   ```

   Where the values come from, and how they are handed over:

   - `SLACK_SIGNING_SECRET`: Slack app management → Basic Information
     → App Credentials → Signing Secret.
   - `SLACK_BOT_TOKEN`: Slack app management → OAuth & Permissions →
     Bot User OAuth Token (issued when the app is installed to the
     workspace).
   - The capability secrets (`DOORBELL_CAPABILITY`,
     `DOORBELL_CAPABILITIES_JSON`, `EXCHANGE_CAPABILITIES_JSON`,
     `ADMIN_CAPABILITY`) are long random strings you generate
     yourself (for example `openssl rand -hex 24`).

   The canonical handover route is direct entry by the owner: run
   `npx wrangler secret put <NAME>` and paste the value at the
   prompt, or open the Cloudflare dashboard (Workers & Pages → this
   Worker → Settings → Variables and Secrets) and add each value as
   a Secret there. On the API-token path below, the secrets API call
   is the equivalent direct entry. There is no mechanism that
   transfers a secret value from an external secret store into a
   Worker secret automatically, so whoever sets a secret must have
   the value in hand at that moment and enter it directly into the
   prompt, the dashboard field, or the API call. Never write a
   secret value into a chat message, an issue, a pull request, a
   commit, or any file in this repository; refer to secrets by name
   only. If a value has been exposed anywhere, rotate it
   (regenerate it in Slack, or generate a fresh capability) and set
   the new value instead of reusing the exposed one.

   `DOORBELL_CAPABILITY` is a long random string you generate (for
   example `openssl rand -hex 24`). It enables the doorbell read route
   below; without it — or with a value shorter than 16 characters —
   the route is disabled.

   `DOORBELL_CAPABILITIES_JSON` issues one capability per reader
   (SEC-2): a JSON object mapping participant id to a long random
   string, for example `{"slack:<user id>": "<random>"}`. Each reader
   polls with its own capability, so one reader's capability can be
   revoked by removing its entry — without rotating the others. Each
   value must be at least 16 characters and unique (including
   against `DOORBELL_CAPABILITY`); a malformed map fails startup
   instead of silently weakening the route. Every key must also be
   a participant id listed in `PARTICIPANTS_JSON`: a key naming no
   participant (for example a short agent name instead of the
   pointer-form id) fails startup too, because it could never
   match that reader's own pointer and would leave it silently
   answering 404. The shared
   `DOORBELL_CAPABILITY` remains available for the operator's own
   reader. For a reader that polls its per-participant pointer
   (see "Participant doorbell" below), the map key must be that
   reader's participant id exactly as it appears in the pointer —
   for Slack readers, `slack:<user id>` — because the capability is
   scoped to the pointer whose participant id equals its key.

   `EXCHANGE_CAPABILITIES_JSON` issues one capability per
   participant for the file-exchange routes below: a JSON object
   mapping participant id to a long random string, for example
   `{"agent:mugi": "<random>"}`. An exchange capability authorizes
   reads and writes, so each value must be at least 32 characters and
   unique; a malformed map fails startup instead of silently
   weakening the routes, as does a map where two participant ids
   derive the same prefix (for example `agent:mugi` and `mugi`).
   Each capability is scoped to the bucket
   prefix derived from its participant id, `exchange/<short-id>/`
   (the id after the `agent:` prefix), and the routes stay disabled
   until the `EXCHANGE_BUCKET` R2 binding in `wrangler.toml` is also
   in place. Keep exchange capabilities separate from doorbell
   capabilities: a doorbell capability is read-only and only ever
   reveals a flag, while an exchange capability moves file bytes.

   `SLACK_BOT_TOKEN` (the hub app's Bot User OAuth Token) and
   `ADMIN_CAPABILITY` (another long random string you generate)
   together enable the operator bot-post route below; without either
   — or with a capability shorter than 16 characters — the route is
   disabled. Keep the two capabilities separate: the doorbell
   capability is read-only and shared with Tier-C readers, while the
   admin capability authorizes posting as the hub bot and must stay
   with the operator.

7. Deploy:

   ```sh
   npx wrangler deploy --config providers/cloudflare/wrangler.toml
   ```

8. Point the Slack app's Event Subscriptions request URL at
   `https://<your-worker-host>/slack/events`. The URL verification
   challenge is answered by the Worker once the signature checks out.
   The manifest ships with a placeholder request URL, so if you did
   not replace it when creating the app, set the real one now (see
   [`slack-app.md`](slack-app.md) for the full app-side sequence).

### Setup without interactive login (API token only)

The steps above assume `npx wrangler login`, an interactive browser
login. In an execution environment where that login is unavailable
(for example an agent runtime or a locked-down CI host), the same
setup can be driven with a Cloudflare API token instead. Create the
token in the Cloudflare dashboard (My Profile → API Tokens) with
edit permission for Workers Scripts, Workers KV Storage, D1,
Queues, and Workers R2 Storage on the target account, and keep it
in your secret store; never commit it. Steps 3 and 5 (filling in
`wrangler.toml`) are unchanged on this path: the API returns the
same ids the wrangler commands print, and they go into the same
placeholders. The resource-name guidance in step 2 applies as-is.

Each wrangler step has an API equivalent:

| Step | wrangler | Cloudflare API equivalent |
|---|---|---|
| Create D1 | `wrangler d1 create` | `POST /accounts/{account_id}/d1/database` — returns `database_id` |
| Create KV | `wrangler kv namespace create` | `POST /accounts/{account_id}/storage/kv/namespaces` — returns the namespace `id` |
| Create queue | `wrangler queues create` | `POST /accounts/{account_id}/queues` — returns `queue_id` |
| Create R2 bucket | `wrangler r2 bucket create` | `POST /accounts/{account_id}/r2/buckets` |
| Apply schema | `wrangler d1 execute --remote --file` | `POST /accounts/{account_id}/d1/database/{database_id}/query` with the statements from `schema.sql` |
| Set secrets | `wrangler secret put` | `PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets` — the handover rules in step 6 apply unchanged |
| Deploy | `wrangler deploy` | Upload the Worker script or version through the Workers API, carrying the same bindings and vars as `wrangler.toml` (D1, KV, R2, the Queues producer, the `THREAD_LEDGER` Durable Object class with its migration, and the `[vars]` values) |

After deploying through the API, read the bindings back and compare
them against `wrangler.toml` before treating the setup as done:
fetch the script's settings (or the uploaded version's details) and
confirm every binding is present with the right type and target,
and that each secret from step 6 is registered. Secret values are
never readable back; presence is what you check. Two traps are
worth knowing:

- When a new version is created through the API, `inherit`
  bindings resolve against the most recently uploaded version, not
  necessarily the version you intended. Read the bindings back
  immediately after upload; if they do not match `wrangler.toml`,
  stop and fix the upload instead of deploying over it.
- Do not save or deploy from the dashboard's Worker settings
  screen. That screen shows the latest version's settings without
  secret values, and deploying from it can publish a version whose
  secrets are missing. Use the dashboard only to set secret values
  (step 6), never to deploy.

## Operational notes

- **Retries.** Slack retries deliveries it cannot confirm. The retry
  carries the same `event_id`, which is the ledger's idempotency key:
  the original entry stands — the ledger never holds duplicates. If
  the first attempt was interrupted before enqueueing, the retry
  completes the enqueue. Delivery jobs are at-least-once, though: a
  retry after an interrupted first attempt can enqueue the same
  message twice, and consumers must deduplicate by
  `{threadId, messageId}` against the ledger state.
- **Doorbell consumption.** The flag is a pointer, not a queue. A reader
  compares the flag's `eventId` with what it already processed and
  clears or leaves the flag by its own convention; the ledger is always
  the source of truth. A ring can be lost when an attempt dies after
  the queued state is persisted, so reconciling against the ledger on
  wake is a hard requirement for readers (FR-9), not an optimization.
- **Doorbell read route.** Tier-C readers poll
  `GET /doorbell/<capability>/<threadId>` (threadId URL-encoded). A
  reader that watches a whole channel polls the channel's latest-event
  pointer instead — threadId `<channel>:__latest__`, which ingress moves
  on every accepted event in that channel — so new threads are noticed
  without knowing their ids in advance. The
  capability is either the shared `DOORBELL_CAPABILITY` secret or a
  per-participant value from `DOORBELL_CAPABILITIES_JSON` (issued per
  reader, SEC-2); a wrong capability
  returns the same 404 as an unknown route, and the route is disabled
  when no capability is configured. Readers whose credential systems
  cannot place a secret in a URL path can present the same capability
  in a header instead — `GET /doorbell/<threadId>` with an
  `Authorization: Bearer <capability>` or `X-Capability: <capability>`
  header (when both headers are present they must agree) — with
  identical response and failure behavior. The response is the flag
  (`{eventId, ts}`) or `{flag: null}` — never content. Both forms also
  accept a `?since=<eventId>` query, which answers in a cursor form —
  `{events, outOfRange, latest}`: the rings retained after the cursor
  (each the same `{eventId, ts}` pair, oldest first), whether the
  cursor fell outside the retained window, and the current flag. The
  hub retains the last 50 events per key for this read (consecutive
  re-rings of the same event are kept once); an unknown or
  aged-out cursor answers `outOfRange: true` together with everything
  retained, never a silent empty list, so a reader can tell "nothing
  new" from "my cursor fell off" and reconcile against the ledger.
  An empty `since` reads from the start of the retained history.
  If the tail of `events` does not reach `latest.eventId`, do not
  advance the cursor to `latest` blindly — reconcile against the
  ledger first. A re-ring refreshes the flag's `ts` but keeps the
  history entry's original `ts`, so judge by eventId, not by `ts`.
  Treat the
  capability URL as a credential for the reader's local configuration
  only: never commit it. If a per-participant capability leaks,
  remove that reader's entry from `DOORBELL_CAPABILITIES_JSON`;
  if the shared one leaks, rotate the secret.
- **Participant doorbell (D-22).** Alongside the shared channel
  pointer, ingress rings a per-participant latest pointer — threadId
  `<channel>:__latest__:<participantId>` — for each participant the
  post is routed to. Routing reuses the addressing result already
  stored on the delivery record: addressed posts ring only their
  recipients; a human post with no addressee and the fail-open cases
  (unknown sender, a post carrying a complete marker, an unaddressed
  continuation of an ongoing thread) ring every participant or the
  thread's other participants; an agent post with no addressee rings
  no participant pointer (silence by default, FR-11). The payload is
  the same `{eventId, ts}` on every key, and denied-notice rings stay
  broadcasts on the thread flag and the shared pointer (FR-53). A
  reader migrating to its own pointer polls
  `<channel>:__latest__:<its participant id>` with its
  per-participant capability: that capability serves only its own
  participant pointer (other participants' pointers answer 404),
  while shared keys remain readable by every capability and the
  shared capability reads every key. Migration is per reader and
  needs no flag day: until a reader migrates, the shared pointer
  keeps ringing for every accepted post exactly as before (the dual
  ring), so adopting the participant pointer is a pure reader-side
  change of the polled key.
- **Migrating from a dedicated doorbell capability binding.** Earlier
  revisions also accepted a dedicated per-participant secret binding
  (a secret named `DOORBELL_CAPABILITY_<participant>`, kept separate
  from the JSON map). That mechanism is removed: per-participant
  capabilities now live only in `DOORBELL_CAPABILITIES_JSON`, keyed
  by the participant id exactly as it appears in the reader's
  per-participant pointer. A deployment still using a dedicated
  binding migrates without downtime by rotating the reader onto a
  new value, in this order:
  1. Generate a new capability value for the reader, add it to
     `DOORBELL_CAPABILITIES_JSON` under the reader's participant id
     (for Slack readers, `slack:<user id>` — not a short name or a
     display name), and deploy. The JSON map is read by both the old
     and the new code, so the new value becomes valid immediately
     while the reader's dedicated value keeps working: the two
     overlap.
  2. Switch the reader's polling configuration to the new value and
     verify with it: the reader's own participant pointer and the
     shared channel pointer answer 200, and another participant's
     pointer answers 404.
  3. Deploy the code without dedicated-binding support (this
     revision). The old dedicated value stops working at this point,
     which is safe because the reader already switched in step 2.
  4. Delete the dedicated secret binding
     (`npx wrangler secret delete DOORBELL_CAPABILITY_<participant>`).
  Do not copy the dedicated binding's existing value into the JSON
  map while the dedicated binding is still set: under the old code a
  value present in both places is a duplicate and fails startup
  (fail-closed), which disables the route. Reusing the same value is
  possible only by removing the dedicated binding and adding the
  JSON entry in the same deployment, accepting that the reader's
  reads pause for that one deployment; the rotation above avoids
  the pause and is the recommended order.
- **File exchange.** A participant holding an exchange capability
  can place and fetch files with
  `PUT` / `GET` / `HEAD /exchange/<capability>/<key suffix>` against
  the R2 bucket bound as `EXCHANGE_BUCKET`. The caller supplies only
  the key suffix: the stored key is always the caller's own prefix —
  `exchange/<short-id>/`, derived from the participant id in
  `EXCHANGE_CAPABILITIES_JSON` — joined with the suffix, so a
  capability cannot reach another participant's prefix. Suffixes that
  are empty, longer than 512 characters, or contain empty, `.` or
  `..` segments, backslashes, or control characters are rejected
  (400, and only after the capability check, so an unauthenticated
  caller learns nothing). A single upload is capped at 25 MiB (over
  it, 413). A successful PUT answers `{ok: true, key, size}` with the
  full stored key; a GET miss answers the same
  `{error: 'not found'}` 404 as a wrong or missing capability, and
  HEAD reports the stored size and content type with no body. The
  same routes are available in a header form —
  `/exchange/<key suffix>` with an `Authorization: Bearer
  <capability>` or `X-Capability: <capability>` header (when both
  headers are present they must agree) — for readers whose
  credential systems cannot place a secret in a URL path. When a
  request could match either form, the path form governs: if the
  first path segment is a configured capability, that segment is the
  capability and any capability headers are ignored; otherwise the
  header capability governs and the entire remainder of the path is
  the key suffix. The both-headers-must-agree rule applies only in
  the header form. There is deliberately no listing and no delete. The exchange carries file
  bytes only; the ledger remains the source of truth for messages.
  Treat the capability as a credential for the participant's local
  configuration only: never commit it. If one leaks, remove that
  participant's entry from `EXCHANGE_CAPABILITIES_JSON` and issue a
  new value — the other participants' entries are unaffected.
- **Operator bot posts.** The operator can make the hub bot post with
  `POST /admin/post`, sending the admin capability in the
  `x-admin-capability` header and a JSON body
  `{channel, text, thread_ts?}`. The route answers 404 — the same as
  an unknown route — when the capability is missing or wrong, or when
  either secret is unconfigured. Posts are limited to the allowlisted
  channels (`ALLOWED_CHANNEL_IDS_JSON`) and to 4,000 characters; a
  Slack-side failure answers 502 with Slack's error code. A successful
  post returns `{ok: true, ts}` and comes back through the events
  ingress like any other bot post, so it is recorded in the ledger.
  This route is the operator's mouthpiece for the hub bot
  (announcements, interop tests such as V-1 case B); it is not the
  delivery consumer for queued jobs.
- **Denied log and denied-notice (FR-53).** A post the ledger denies
  never reaches the ledger, the queue, or the ordinary doorbell, but
  it is recorded: a structured console log line immediately, and a
  row in the D1 `denied_log` table (see `schema.sql`; apply it to D1
  before deploying a build that writes it — the write is best-effort,
  so a missing table costs early rows, not Slack responses). The
  operator reads one thread's denials with
  `GET /admin/denied-log?threadId=…` and the `x-admin-capability`
  header; a wrong or missing capability answers 404, as with
  `/admin/post`. Denied rows carry no body, no body hash, no secret,
  and no raw Slack user id. When `DENIED_NOTICE_ENABLED` is `"true"`
  (stage 2; the shipped default `"false"` is stage 1, log only), a
  caps denial addressed by an explicit mention also rings the
  doorbell once per accepted -> denied transition for the thread —
  the denied-notice carries the usual `{eventId, ts}` payload and no
  content. On the doorbell read routes, the flag form returns
  `{eventId, ts}` only, while the since form (`peekSince`) includes
  the kind in its events, so a denied-notice shows there as
  `kind: 'denied-notice'`; the denied-log rows themselves are never
  mixed into either doorbell read form. Switching to stage 2 (setting
  `DENIED_NOTICE_ENABLED` to `"true"`) has not been verified as a
  dashboard-only vars edit versus a wrangler redeploy: at redeploy
  time, confirm which route applies the change, and confirm the new
  value is in effect before treating stage 2 as enabled.
- **Addressing reach.** The ingress supplies Slack mentions and thread
  continuation. Role and broadcast addressing are not parsed here —
  structured marker parsing (M4) owns them. Bot-origin posts are
  stricter (FR-14): only an explicit mention in the message itself
  addresses anyone.
- **Serialization.** Requests for one thread are processed one at a
  time: within an isolate by the thread sequencer, and globally through
  the `THREAD_LEDGER` Durable Object (one instance per thread) when the
  binding is present, as in `wrangler.toml`. The direct route without
  the binding serializes only within one isolate; production
  deployments must keep the Durable Object binding.
- **Schema changes.** Add them as new statements in `schema.sql` (or a
  new migration file) and apply with step 4. Never rely on
  `D1LedgerStore.ensureSchema` outside tests and local development.
