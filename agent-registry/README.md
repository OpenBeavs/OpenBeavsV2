# Agent Registry

A separate system: an A2A server whose callers are agents. No person chats with it.

- **Run by:** the OpenBeavs team for MVP 0.
- **Stores:** the agent catalog (registered agents, descriptions, capabilities, endpoints), in the `registry` schema.
- **Exposes:** an A2A endpoint that finds an expert for a conversation and returns that expert's name, description, and endpoint; and its own admin API for registering and reviewing agents.
- **Later:** verifies agent identity, and returns the expert's office.

A new expert joins OpenBeavs by gaining an entry here, with no change to the Chat System's code.

Moved here from the dev branch: `backend/app/registry/`, `backend/app/models/agent.py`, `backend/app/db/seed_agents.py`, the registry scripts, and `backend/tests/registry/`.

The registry is how an A2A agent gets into OpenBeavs and how Chris decides it may
route to it. An agent is submitted by URL and must pass a set of automated checks.
In the default **auto** mode an agent that passes goes live as `provisional`;
in **manual** mode it waits for an admin to approve it.

It is its own Python package, `agent_registry`, in this folder, with its own
environment, its own database holding the `agents` table described in
`docs/database/database-architecture.md`, and its own migrations (`migrations/`). No other
system reads that table. The registry runs as its own service
(`agent_registry.a2a_app:create_standalone_app`, port 8001 locally), which serves both
registry management (`/registry/*`) and A2A selection (`/a2a/registry/`). Application
Services (`application_services.main:app`) serves neither.

## How an agent gets in

```
submit URL -> safe-address check -> fetch + clean + validate card -> wording check -> decision
                                                                                        |
        auto mode (default): clean card -> "provisional" (live)   flagged card -> "pending"
        manual mode:         every card -> "pending" (waits for an admin)
                                                                                        |
                              Chris routes only to "approved" and "provisional"
```

1. **Submit.** `POST /registry/agents` with `{"url": "..."}`. Nothing else is accepted.
2. **Fetch.** The hub requests the agent's discovery card (`/.well-known/agent.json`)
   after checking the address is safe (see Security). The card is validated.
3. **Decision** (`REGISTRY_APPROVAL_MODE`, see Approval mode below).
   - **auto** (default): a card that passed every check, with no warning flag, is
     stored as `provisional` and active, so Chris can route to it at once. It is
     recorded as reviewed by `system:auto`. A card flagged for steering wording is
     held as `pending`.
   - **manual**: the agent is stored with `status = pending` and `is_active = false`.
     Only the submitter and admins can see it. Chris cannot route to it.
4. **Review.** An admin calls `POST /registry/agents/{id}/review`. `approve` and
   `provisional` make the agent active and visible; `revoke` and `reject` make it
   inactive and hidden. The reviewer and time are recorded. This still works on
   auto-approved agents, so any of them can be revoked.
5. **Selection.** Chris asks the registry over A2A. The registry offers its model only
   active agents whose status is `approved` or `provisional`, with public access and
   no required role (`service.routable_agents`). It rechecks eligibility before returning
   a selection. Chris invokes the selected expert.

## Statuses

| Status | Routable by Chris | Visible to other users | Meaning |
|---|---|---|---|
| `pending` | no | no (submitter and admins only) | Submitted, awaiting review (manual mode, or a card held by the wording check) |
| `approved` | yes | yes | Reviewed and accepted |
| `provisional` | yes | yes | Accepted for a pilot. Auto mode uses this status for agents that passed the automated checks; a UI warning is not implemented here |
| `revoked` | no | no (submitter and admins only) | Rejected or withdrawn |

Routability also requires active state, public access, and no required role.

`status` has no database default, so a row can never become routable by omission.
`trust_tier` (`public` / `authenticated` / `privileged`) is a separate gate for *who
may use* an agent. It defaults to `public` and only an admin review can change it.

## Approval mode

Human approval (an admin screen, real sign-in for admins) is planned for later work.
Until then the registry decides by itself:

| `REGISTRY_APPROVAL_MODE` | A card that passes every check | A card flagged by the wording check |
|---|---|---|
| `auto` (default; also used when blank) | `provisional`, active, routable | `pending` |
| `manual` | `pending` | `pending` |

Any other value is treated as `manual`. No database change is involved: `provisional`
already exists and `reviewed_by` records `system:auto`.

**No person looks at an auto-approved agent before it goes live**, and Chris sends
user questions to the endpoint of any live agent. This is acceptable for the MVP only
because submission requires authentication, which is not implemented for production
(see Authentication), so in a deployment nobody can submit and only seeded agents are
live. Before submission is opened, add at least: a check that the endpoint answers, a
limit per submitter, and the review workflow. Until then use `manual` wherever
submission is open to people you do not trust.

## The registry as an A2A agent (expert selection)

The registry is also an **A2A agent** whose one job is to choose which registered
expert should handle a user's question. The registry never calls the expert and never
answers the question. It reads only agents that are currently routable
(`routable_agents()`: active, `approved` or `provisional`, public, no required role).

**Status.** The local Web UI -> Application Services -> Chris -> registry flow is
built and tested. Chris calls the selected expert and returns its answer, or answers
with Gemini when no expert fits or selection fails. Errors stay in terminal logs; if
no answer is available the Web UI shows a generic notice. See [Local registry development](#local-registry-development)
for registry setup and [Registry validation](#registry-validation) for testing.

```text
Frontend --POST /chat/message--> Chat API --A2A--> Chris --A2A--> Registry
Frontend <--plain message------ Chat API <------ Chris <------- selected ID + endpoint / none / error
```

It uses A2A **protocol 1.0** through the official `a2a-sdk`. The card's `version`
(`0.1.0`) is the registry agent's own software version, separate from the protocol
version (`supportedInterfaces[].protocolVersion = "1.0"`). The same endpoint also
answers A2A 0.3 clients that send `A2A-Version: 0.3`.

### Where it lives

| What | Address |
|---|---|
| Agent Card (public) | `GET /a2a/registry/.well-known/agent-card.json` (also `.../agent.json`) |
| A2A endpoint | `POST /a2a/registry/` (use the `url` from the card; the trailing slash matters) |
| Admin API | `/registry/agents...` (see [Endpoints](#endpoints)); the same process and database |

Run the registry separately from Chat/Chris, from this folder, with
`uvicorn agent_registry.a2a_app:create_standalone_app --factory`.
See [Registry code layout](#registry-code-layout) for module responsibilities.

The standalone service also serves two probe routes, neither of which needs a token:

| Route | Meaning |
|---|---|
| `GET /health` | **Liveness.** The process is up. Never touches the database or the model. |
| `GET /ready` | **Readiness.** 200 only if the `agents` table can be read (including the registry's review columns, so an unmigrated database is reported), `REGISTRY_PUBLIC_URL` is usable, A2A authentication is usable, and `REGISTRY_MODEL` and a Gemini key are set. Otherwise 503. It **never calls Gemini**, so it costs nothing. The body is `{"status": "ready" or "not_ready", "checks": {...}}` with `database`, `public_url`, `auth`, `model` and `model_key` each `ok` or `failed`. It never contains setting values, connection details or error text (logs name the failing variable only). It checks that a key is *set*, not that Google accepts it. |

Application Services (`application_services.main:app`) has only `/health`; `/ready` belongs to the standalone
registry service. Use `/health` for the Cloud Run liveness probe and `/ready` for startup or
readiness checks and for deployment verification. `/ready` is public like `/health`; it
reveals only which of those five checks pass.

### The contract Chris builds against

Send an A2A `SendMessage` (protocol 1.0, with the header `A2A-Version: 1.0`; the SDK
client adds it for you) whose message has:

- a **text part**: the user's question (required, at most 4,000 characters);
- optionally a **data part** `{"history": [{"role": "user" | "assistant", "content": "..."}]}`
  (the last 6 turns are used, each cut to 1,000 characters).

**History precedence.** The data part is the contract. As a compatibility bridge the
registry also accepts the same list in the request-level `metadata.history`, but only
when no data part carries a `history` list; when both are present the data part wins and
the metadata is ignored (never merged). An empty data-part list still counts as present.
Malformed entries are skipped and the same limits apply to both sources.

The reply is trimmed to **what Chris needs and nothing more**: one agent message with
a single **text part** holding compact JSON, exactly one of

```json
{"agent": {"id": "<agent id>", "endpoint_url": "https://...", "name": "<name>", "description": "<text>"}}
```
```json
{"agent": "none"}
```

`description` is `null` when the record has none. There is no confidence, reason, card
URL, status or schema field. All four values come from the registry's own record, never
from the model or the caller, and the record is **re-read just before replying**: if the
expert was revoked, deactivated or otherwise made ineligible while the model was working,
there is no selection (see `agent_unavailable` below), and if it was edited the reply
carries the current endpoint, name and description. Chris's strict check accepts exactly
these shapes and rejects anything else. The name and description are what the chat
interface shows under an expert's answer, so no caller needs to read the `agents` table.

| Reply | Meaning | What Chris does |
|---|---|---|
| `{"agent": {"id", "endpoint_url", "name", "description"}}` | An expert fits (confidence at least 0.7; the threshold is an initial guess). | Call the expert and return its answer plus routing metadata. |
| `{"agent": "none"}` | Nothing fits, or nothing is registered. A normal answer. | Report no match (or answer directly, in fallback mode). |
| an A2A error | The registry could not decide. The JSON-RPC error **message is a short code** (below) and nothing else: no internal detail. `invalid_request` is `-32602`; every other code is `-32603`. | Report the failure; retry later only if the code is retryable. |

Error codes (the error's `message`):

| Code | Retryable | Meaning |
|---|---|---|
| `invalid_request` | no | No question text, or it is over 4,000 characters |
| `not_configured` | no | `REGISTRY_MODEL` or the Gemini key is missing |
| `selection_unavailable` | yes | The Gemini request failed |
| `selection_busy` | yes | Too many model calls at once and none freed up in time (see Limits and overload) |
| `invalid_model_reply` | yes | The model's reply was unusable or named an agent that is not eligible |
| `agent_unavailable` | yes | The chosen expert stopped being eligible before the reply (for example it was revoked) |
| `registry_capacity_exceeded` | no | More than 50 experts are eligible. Selection does not silently drop any; an operator has to raise `MAX_CANDIDATES` in `selection.py` (and check the prompt size) or revoke agents. No model call is made |
| `registry_unavailable` | yes | The agents table could not be read |
| `internal_error` | yes | Unexpected failure |

Retryability is not on the wire; the receiver keeps this table. The SDK logs a failed
selection at error level on the registry (it is how it reports a raised A2A error).

Protocol-level problems use the standard errors (bad JSON `-32700`, unknown method
`-32601`, bad params `-32602`, unsupported version `-32009`). A request without the
`A2A-Version` header is treated as 0.3 and refused.

**Expert dispatch.** Chris calls the returned `endpoint_url` directly and revalidates
its URL and DNS safety before connecting. The seeded experts were checked to advertise
A2A 0.3.0, so `CHRIS_EXPERT_A2A_VERSION` defaults to `0.3`; set it to `1.0` for a
deployment of 1.0 experts. No discovery path is guessed: the Math and OSU experts
publish their cards at different paths. Mixed-version routing and authenticated
expert calls remain future work. See [expert dispatch](../chat-system/conversation-agent/README.md#expert-dispatch).

### Authentication

Callers authenticate with a **Google-issued ID token** (an `Authorization: Bearer`
header) in Google auth mode. Chris's registry client fetches and attaches these
tokens when `REGISTRY_A2A_AUTH=google` or on Cloud Run (`K_SERVICE`). The registry verifies the
signature, expiry and audience, requires a verified email, and requires that email to
be in `REGISTRY_A2A_ALLOWED_CALLERS`. The Agent Card is public so clients can discover
the agent; every other request needs a token. `agent-registry/Dockerfile` packages this
service for Cloud Run.

The check is in the application because Cloud Run IAM protects a whole service, not
one route. Limitation: the caller's identity is its service account, so everything
that runs as an allowed account counts as the same caller. If the registry is deployed
as its own private service, Cloud Run IAM can also enforce who may invoke it.

| Variable | Purpose |
|---|---|
| `REGISTRY_PUBLIC_URL` | The origin clients use, put in the card and used as the default token audience. Must be a bare origin (`https://host[:port]`: no path, query, fragment or credentials). Default `http://127.0.0.1:8000`; **required on Cloud Run, where it must be https**. A missing or malformed value makes the A2A agent answer 503 and `/ready` report `public_url: failed` |
| `REGISTRY_A2A_AUTH` | `google`, or `dev` (no authentication, local only). Unset means `dev` locally and `google` anywhere else |
| `REGISTRY_A2A_ALLOWED_CALLERS` | Comma-separated service-account emails allowed to call it. Empty means every request is refused (503) |
| `REGISTRY_A2A_AUDIENCE` | Token audience; defaults to `REGISTRY_PUBLIC_URL` |
| `REGISTRY_MODEL` | **Required.** The Gemini model used to choose an expert. Chris's settings are never read |
| `REGISTRY_GEMINI_API_KEY` | The registry's own Gemini API key (a secret). Falls back to the generic `GEMINI_API_KEY`. Without a key and a model the reply is `error: not_configured` |
| `REGISTRY_MODEL_TIMEOUT_SECONDS` | One Gemini request's timeout. Default `25`, allowed 1 to 60. An overall asyncio deadline bounds the model request. Allow additional queue, database, discovery and response time in the caller |
| `REGISTRY_MODEL_MAX_CONCURRENCY` | Simultaneous Gemini calls **per process**. Default `8`, allowed 1 to 64; anything else is ignored with a warning |
| `REGISTRY_MODEL_QUEUE_SECONDS` | How long a request may wait for a free slot before it gets `selection_busy`. Default `2`, allowed 0 to 60 (`0` refuses at once when all slots are taken) |

`dev` mode is refused on Cloud Run and with a non-local `DATABASE_URL` (the same rules
as `REGISTRY_DEV_AUTH`); anything misconfigured fails closed.

### Limits and overload

Each request that reaches the model is a paid Gemini call, so the number running at the
same time is capped by `ModelLimiter` in `llm.py`. A request waits up to `REGISTRY_MODEL_QUEUE_SECONDS`
for a slot and is then answered with the retryable `error: selection_busy`.
Chris logs the failure and attempts Gemini fallback. A request that is refused never
reaches Gemini, and a slot is released when a call succeeds, fails or is cancelled.
The Gemini call itself times out after 25 seconds by default, or the configured
`REGISTRY_MODEL_TIMEOUT_SECONDS`. Selection uses Gemini's stateless
`models/<model>:generateContent` endpoint with `responseMimeType=application/json`
and the selection JSON schema. It does not create a server-side conversation or
Interaction resource; provider data-handling policies still apply. The Interactions
endpoint was observed to stall beyond the selection deadline even when connectivity
and model access worked, so routing uses the structured-generation endpoint instead.

For classification latency, Gemini 3/4 models use low thinking, and Gemini 2.5 Flash
models disable optional thinking. Other models retain provider defaults. Only the first
candidate's completed answer (`finishReason=STOP`) is used; thought summaries and
blocked or truncated generations are not treated as routing decisions. Agent eligibility
and confidence are still validated by `selection.py`. The model/key, concurrency limits,
bounded deadline, and A2A request/reply contract are retained, and no automatic retry
adds another paid model call after a timeout.

The defaults (8 at once, 2 seconds) are development values, not tuned numbers. Tune
them against Gemini's quota and observed latency.

**The limit is per process.** It is not shared between uvicorn workers or between Cloud Run
instances, so the ceiling for the whole service is
`REGISTRY_MODEL_MAX_CONCURRENCY x workers per instance x instances`. With the defaults, one
worker per instance and `--max-instances 3` that is at most 24 simultaneous model calls.
For a limit that holds across the service, also set Cloud Run `--max-instances` (and
`--concurrency`, which caps requests per instance before this code sees them) and a quota
or budget alert on the Gemini key. This is concurrency control, not a rate limit per
caller or per minute; one allowed caller can still use the whole capacity.

Selection supports at most 50 eligible experts. Above that the reply is
`registry_capacity_exceeded` (and the server logs an error with the counts) rather than
quietly leaving experts out.

Logs never contain the model's reply, values it got wrong, or an agent id it made up:
unusable replies are logged as field names and error kinds only.

### Registry code layout

Every module sits in `agent_registry/`.

| File | Responsibility |
|---|---|
| `a2a.py` | Agent Card, request/reply adapter, database eligibility recheck |
| `a2a_app.py` | Standalone service: mounts the A2A agent and the admin API; origin validation, health/readiness |
| `router.py`, `service.py`, `auth.py` | Admin API routes, their database logic, and who the caller is |
| `cards.py`, `security.py` | Card fetch and validation, safe-URL rules |
| `a2a_auth.py` | Google/local caller verification and request body limit |
| `selection.py` | Prompt/schema construction and decision validation |
| `llm.py` | Gemini request, overall deadline and per-process concurrency limit |
| `models.py`, `database/` | The `Agent` model, its declarative base, the engine and sessions, and the seed |
| `config.py` | Settings from the environment and the root `.env` |

### Query the registry directly

After completing [Local registry development](#local-registry-development), from
`agent-registry/` in another terminal:

```powershell
.venv\Scripts\python.exe scripts\registry_a2a_client.py "What majors does OSU offer?"
```

On macOS, `uv run python scripts/registry_a2a_client.py "What majors does OSU offer?"`.

The default URL is `http://127.0.0.1:8001/a2a/registry`. For a different origin, set
`REGISTRY_PUBLIC_URL` before starting the service and pass the matching `--url` to
this client. For a deployed private registry, the script reads `REGISTRY_A2A_TOKEN`
from its private process environment. Never paste tokens into commands or logs.
Chris itself does not attach that token yet.

## Endpoints

The registry service serves these itself (locally `http://127.0.0.1:8001`). Application
Services does not serve them.

| Method and path | Who | What |
|---|---|---|
| `POST /registry/agents` | signed-in user | Submit by URL. 201 with a provisional or pending entry according to approval mode; 400 for an unsafe or invalid card; 409 if the card URL is already registered; 422 if the body has anything but `url` |
| `GET /registry/agents` | signed-in user | List what the caller may see. Optional `?status=` |
| `GET /registry/agents/{id}` | signed-in user | One entry, or 404 if it does not exist or is not visible |
| `POST /registry/agents/{id}/review` | admin | Body: `action` (`approve`, `provisional`, `revoke`, `reject`), optional `note`, `trust_tier`, `required_role`, `is_featured` |

Submitter and review details (`submitted_by`, `reviewed_by`, `reviewed_at`,
`review_note`) are returned only to admins and to the submitter.

## Where each stored field comes from

| Field | Source |
|---|---|
| `id` | Generated by the hub (UUID). Not read from the card |
| `name`, `description`, `skills`, `capabilities` | The agent card, validated (name at most 128 characters, description at most 4000, at most 50 skills) |
| `card_url` | The address the hub fetched. A submitted URL without `/.well-known/` becomes `<scheme>://<host>/.well-known/agent.json`; any path on it is dropped, so paste the full card URL for an agent hosted under a path |
| `endpoint_url` | The endpoint the card advertises, chosen as described under "Which endpoint is stored" and checked with the safe-URL rules. Its path and query are preserved; a missing or invalid endpoint rejects the submission rather than guessing from the discovery address |
| `trust_tier`, `is_featured`, `status`, `is_active` | Set by the server or by an admin review, never by the submitter |
| `submitted_by` | The caller's email |

## Security

- **Safe URLs.** The hub fetches submitted URLs from its own server, so it refuses
  anything that could reach internal systems: plain `http` (unless
  `REGISTRY_ALLOW_HTTP`), credentials in the URL, `localhost`,
  `metadata.google.internal`, and any host resolving to a loopback, private,
  link-local (including the cloud metadata address `169.254.169.254`), multicast,
  reserved or carrier-grade-NAT address, IPv4 or IPv6.
- **Which endpoint is stored.** Two card formats are accepted and the choice is explicit.
  A2A 1.0 cards list `supportedInterfaces`: only entries with `protocolBinding`
  `JSONRPC` (any case) and a `protocolVersion` of 1.x or 0.3 qualify, the newest version
  wins, and the card's order breaks ties. If the list is present but nothing qualifies
  the card is rejected; it never falls back to a top-level `url`. Older cards (no
  `supportedInterfaces`, or an empty list) use the top-level `url`, which must be
  JSON-RPC: `preferredTransport` absent or `JSONRPC`, otherwise a JSON-RPC entry of
  `additionalInterfaces` is used. Only the chosen endpoint is stored, and a chosen
  endpoint that fails a safety check rejects the card (another entry is never swapped
  in). The protocol version and binding of the chosen entry are **not stored** (no
  schema change); a caller learns them from the agent's card at `card_url`.
- **Advertised endpoint.** The chosen endpoint must be a non-empty absolute URL. The registry independently checks its scheme, credentials, hostname, and resolved addresses, including when it differs from the card host. Paths such as `/rpc`, trailing slashes, and query strings are preserved. Relative URLs, fragments, backslashes, and embedded whitespace/control characters are rejected. `REGISTRY_ALLOW_HTTP` applies to both addresses but never permits private destinations. This is submission-time validation, not proof of endpoint availability; the existing DNS-rebinding limitation still applies. Existing database records are not rewritten.
- **Bounded fetch.** No redirects are followed. The hub asks for an uncompressed
  card (`Accept-Encoding: identity`) and rejects any compressed response, so a small
  download cannot expand in memory. The body is capped at 100 KB (an oversized
  `Content-Length` is refused before reading) and must be valid JSON; malformed or
  deeply nested JSON is a clean 400, not a server error. The whole fetch, including
  DNS lookups, connecting, downloading and validating the advertised endpoint, has a
  10 second deadline (3 seconds to connect, 8 per read or write). It runs on a worker thread
  and the request stops waiting at the deadline even if a lookup or connection is
  stuck. A fixed internal limit allows **8 outstanding fetch workers per registry
  process**. When all slots are occupied, new fetches immediately raise a controlled
  `CardError` (the submission route returns 400 with a capacity-exhausted, try-again
  message); no worker is created and requests are not queued. Python cannot kill a
  thread: a timed-out worker keeps its slot until its work and client cleanup end.
  Blocked DNS or socket calls can outlast the caller's timeout. Cancellation is
  checked between fetch/validation steps so abandoned work stops when practical.
  Slots are released on success or failure; workers hold no database session.
  Clients created by the registry are closed by their worker. A client passed in
  by a caller is never closed by the registry. The limit is per process, not shared
  across deployment replicas, and requires no environment variable.
- **Untrusted card text.** Card text reaches Chris's prompts, so it is cleaned before
  it is stored: control characters (including newlines), zero-width and
  direction-override characters are removed and whitespace is collapsed. Skill ids and
  names and each tag are limited to 64 characters, a skill to 10 tags, and each skill
  must be an object or a string. Out-of-bounds cards are rejected with a message.
- **No self-service trust.** A submission cannot set its own status, tier, id or
  active flag (a request with any extra field is rejected).
- **Admin-only decisions.** Only admins can review; a submitter cannot approve their
  own agent.
- **Prompt-injection flag.** Card text that tries to steer Chris's routing (for
  example "ignore all previous instructions") is flagged in `review_note` for the
  reviewer. It does not block the submission, because the human review is the control.
- **Fail closed.** With no authentication configured every registry route answers 501.

**Known limitation (deferred): DNS rebinding.** The host is resolved when it is
checked and again when the connection is made, so a hostile DNS server could answer
"public" the first time and "internal" the second. The fix is to connect to the
validated address (IP pinning) or to use an egress proxy; it is not part of this MVP.

Restrictions this creates for the MVP:

- Nothing in a production deployment can trigger a card fetch: submission needs
  authentication, which is not implemented, so the registry routes answer 501 there
  (see Authentication). This is a property of the current MVP configuration, not a
  permanent guarantee.
- Chris calls a stored `endpoint_url` only after revalidating its address with its
  own copy of these rules (`chat-system/conversation-agent/conversation_agent/security.py`),
  but it connects by name, not to the validated IP, so a rebinding agent could still
  redirect the call to an internal service. Seeded agents are trusted and were not
  fetched by the registry.

## Authentication

The registry's admin API has no verified sign-in yet. Microsoft Entra ID sign-in is
built in Application Services, but the registry, a separate service, does not accept
its sessions. The registry reads the caller through one function, `current_principal` in
`agent_registry/auth.py`. Replace it with verification of the OSU Microsoft SSO
token and nothing else in the registry changes.

**Production approval is not operational yet.** Without verified authentication the
registry routes (including approve, provisional and revoke) answer 501 in a
deployment, as they do locally until `REGISTRY_DEV_AUTH` is on; agents in a deployment
are managed by seeds and migrations only. The review code
and its tests are in place for when SSO replaces `current_principal`.

| Variable | Purpose |
|---|---|
| `REGISTRY_DEV_AUTH` | `true` (or `1` or `yes`) reads the caller from the `X-User-Id` and `X-User-Email` headers, and answers 401 when either is missing. **Local development and tests only: these headers are trivially forged.** Any other value, including `false` and no value at all, makes every admin route answer 501 |
| `REGISTRY_ADMIN_EMAILS` | Comma-separated admin emails, matched without regard to case (not a secret). Only an admin may review; any other caller with both headers may submit and list |
| `REGISTRY_ALLOW_HTTP` | `true` allows plain `http` card URLs. Local development only |
| `REGISTRY_APPROVAL_MODE` | `auto` (default) or `manual`; see Approval mode |
(The A2A settings are listed under "The registry as an A2A agent".)

`REGISTRY_DEV_AUTH` is refused, with a 501 and a logged reason, when the process looks
like a deployment, and the registry service refuses to start in that combination:

- a Cloud Run variable (`K_SERVICE`, `K_REVISION` or `K_CONFIGURATION`) is set; or
- `DATABASE_URL` is not SQLite or a Postgres server on this machine. Every host the
  connection could use counts, including `?host=` and `?hostaddr=` overrides, host
  lists and `?service=`, so `postgresql://u:p@localhost/db?host=db.example.test`
  is treated as remote.

The `.env` at the repository root is loaded automatically (python-dotenv finds it by
searching upward from `agent_registry/`), so keep `REGISTRY_DEV_AUTH` out of any `.env`
that is copied into a deployment.

`DATABASE_URL` selects the registry's database. The default, `sqlite:///./openbeavs.db`,
is a file in the folder the service starts in: `agent-registry/openbeavs.db` locally.

## Database

The registry's tables, and only those, are created by its own migrations in
`migrations/`. Run them from this folder with `DATABASE_URL` set:
`uv run alembic upgrade head`. Under PostgreSQL, connect as the `registry` login from
`shared-resources/postgres/owners.sql`; its `search_path` puts the `agents` table, and
Alembic's `alembic_version` table, in the `registry` schema.

The first revision, `182d32a2edcd`, creates `agents` with its review columns
(`status`, `submitted_by`, `reviewed_by`, `reviewed_at`, `review_note`) and a unique
constraint on `card_url`. `status` has no database default, so a row can never become
routable by omission.

### A database built by the earlier, shared migrations

Until the registry had a package of its own, its table was created by the chat backend's
migrations (`backend/alembic/`), which also created the chat tables. Their revision
`a7c3e91d5b02` added the review columns and backfilled existing agents to `approved`,
and `d4f1b8a2c967` removed the `chris` row the early seed had inserted. At that history's
head, `e6b2c4a9f815`, the `agents` table is exactly the one `182d32a2edcd` creates. Such a
database adopts the registry's history without changing a row. How depends on where the
earlier migrations left the tables.

**SQLite** holds both owners' tables in one file. Each owner takes a copy of the file and
removes the other owner's tables from its copy. For the registry's copy:

1. Keep the original file as the backup, and work on the copy.
2. Check read-only that `SELECT version_num FROM alembic_version;` returns
   `e6b2c4a9f815`. If it returns an earlier revision, bring it to that head with the
   shared migrations, which this tree no longer holds. Find the commit that removed
   them with `git log -1 --format=%H --diff-filter=D -- backend/alembic.ini`, check out
   its parent in a separate folder (`git worktree add <folder> <commit>^`), and from
   that checkout's `backend/`, with `DATABASE_URL` pointing at the database, run
   `uv sync --locked` and `uv run alembic upgrade head`.
3. From `agent-registry/`, with the same `DATABASE_URL`, record the registry's revision:
   `uv run alembic stamp --purge 182d32a2edcd`. `--purge` replaces the old history's
   version row, which the registry's history does not know. Do this only on the
   registry's own copy. The Chat System adopts a copy of its own (see
   [Application Services' README](../chat-system/application-services/README.md#a-database-built-by-the-earlier-shared-migrations)).
4. Remove the Chat System's tables from the registry's copy, in this order:
   `DROP TABLE messages; DROP TABLE tickets; DROP TABLE chats; DROP TABLE users;`.
5. Verify: `uv run alembic current` prints `182d32a2edcd (head)`, `uv run alembic check`
   reports no new upgrade operations, and
   `SELECT id, name, status, is_active FROM agents;` lists the same agents as before.

**PostgreSQL** holds both owners' tables in the schema `public`, and
`shared-resources/postgres/owners.sql` confines the `registry` login to the schema
`registry`. Signed in as `registry`, the steps above find no `agents` table. So the
tables move into their owners' schemas first, both owners' in one transaction, with the
services stopped from before `owners.sql` is applied until the move is verified.
[`shared-resources/postgres/README.md`](../shared-resources/postgres/README.md#a-database-built-by-the-earlier-shared-migrations)
has the whole procedure: when to stop the services, the statements that move the tables,
and the login that runs each. The registry's part of it is step 3's command and step 5's
checks above, run from this folder with `DATABASE_URL` signing in as `registry`. Step 4
has no counterpart there: the move leaves the Chat System's tables in the Chat System's
schema, where the `registry` login cannot reach them.

Locally, a fresh `agent-registry/openbeavs.db` is simpler: run the migrations and the
seed. To keep the agents an existing `backend/openbeavs.db` holds, copy that file to
`agent-registry/openbeavs.db` and follow steps 2 to 5 on the copy.

Neither seed (`agent_registry/database/seed_agents.py`, `scripts/seed_agents.sql`)
inserts Chris: he is the orchestrator, his discovery card is served by his own code, and
`routable_agents()` excludes the id `chris` in any case. Both seeds insert missing
default agents as `approved` and leave existing records entirely unchanged. Re-running
either seed preserves status, activity, tier, role, featured settings, review history,
timestamps, and edited agent metadata (including URLs). Changes to existing agents
require an explicit update rather than rerunning the seed.

## Registry integration

Chris calls the registry over A2A with a question and optional bounded history.
The registry returns a selected agent's ID, endpoint, name and description, no match, or a
coded error.
It never invokes the selected expert. See [the wire contract](#the-contract-chris-builds-against)
for payloads and [Chris's documentation](../chat-system/conversation-agent/README.md) for caller behavior and fallback.

### Registry caller timeout

The default model queue wait is 2 seconds and the model request deadline is 25 seconds.
Chris's `REGISTRY_A2A_TIMEOUT_SECONDS` defaults to 30 seconds, allowing additional
room for discovery and database work. Coordinate caller deadlines with the
[registry limits](#limits-and-overload) when changing these settings.

The previous 8-second model deadline could reject valid structured selections: a
synthetic selection took about 15 seconds during diagnosis. Chat's outer
`CHRIS_A2A_TIMEOUT_SECONDS` defaults to 70 seconds, covering the Registry's 30 seconds
plus the expert's 30 seconds and response overhead, within the browser's 90 seconds.
`start-dev.py` pins these three limits in the child-process environment before each
service loads settings. Old timeout values in a shell or the root settings file cannot
shorten them when using the launcher, `scripts/dev.py`, or Make. Restart the launcher
after updating its code; no manual PowerShell overrides are required. Services started
individually and cloud deployments still use their own environment settings, which
override the package defaults.

## Deploy the Registry to Google Cloud Run

This is a deployment procedure, not a record of a completed cloud deployment.
Deploy only this subsystem here: Chris calls its private A2A endpoint, it reads its
own PostgreSQL catalog and calls Gemini, and it returns a selection to Chris.
Chris then calls the expert. The Registry has no Web UI and does not store chats.

### 1. Finish and review the source

Merge the container/Google-auth work and the structured-generation/timeout changes
into the release branch after review and CI. Record that merged commit. The Registry
image needs `Dockerfile`, `pyproject.toml`, `uv.lock`, `agent_registry/`, `migrations/`,
`alembic.ini`, and `scripts/`, all from the same commit.

Both existing default experts, OSU RAG and Hello World, remain in the seed. The Hello
World endpoint is documented as unavailable, so use an OSU question for the routing
acceptance check. Deployment does not delete, deactivate, or overwrite existing agents;
both seeds insert only missing defaults. Do not run the automated database test suites
against the deployment database: their fixtures recreate tables.

### 2. Confirm cloud resources and permissions

With the database owner, confirm the project, region, Cloud SQL instance connection
name, database, existing schemas/tables, migration history, and backups. Reuse existing
resources where appropriate. Enable Cloud Run, Cloud Build, Artifact Registry, Secret
Manager, and Cloud SQL Admin APIs if they are not already enabled.

Use a dedicated Registry runtime service account with Cloud SQL Client and Secret
Manager Secret Accessor on the specific secrets it consumes. This Google identity is
different from the PostgreSQL `registry` login. The deployer needs permission to deploy
Cloud Run services/jobs and use that runtime identity; the build identity needs to
write to the selected Artifact Registry repository. Confirm these grants with the
project administrator rather than granting the runtime project-wide admin roles.

Confirm the networking path too. The commands below use Cloud Run's Cloud SQL Unix
socket integration. A private-IP-only instance additionally needs the appropriate
VPC connectivity; attaching an instance alone does not establish that network route.
See [Cloud SQL connections](https://docs.cloud.google.com/sql/docs/postgres/connect-run).

In Secret Manager, confirm or create a Registry database URL secret and a Gemini key
secret. The database URL uses `postgresql+psycopg2://`, signs in as `registry`, and names
the selected instance's socket through its `host` query parameter. Have the database
owner configure and validate it privately, including URL-escaping credentials. Never
put its value or an API key in a command, a build argument, documentation, or source.
Pin the verified secret versions; do not assume version `1` is correct.

### 3. Export and build only the reviewed Registry source

Run in PowerShell from the repository root **after the changes are committed and
merged**. Set the non-secret inputs to the resources confirmed above. The example
creates a new staging directory and exports tracked Registry files from the commit;
it does not copy your working directory or its settings/database files.

```powershell
$projectId = Read-Host 'Google Cloud project ID'
$region = Read-Host 'Cloud Run and Artifact Registry region'
$repository = Read-Host 'Existing Docker Artifact Registry repository name'
$release = git rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw 'Cannot identify the release commit' }
$stage = Join-Path ([IO.Path]::GetTempPath()) ('openbeavs-registry-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $stage | Out-Null
$archive = $stage + '.tar'
git archive --format=tar --output=$archive "${release}:agent-registry"
if ($LASTEXITCODE -ne 0) { throw 'Registry export failed' }
tar -xf $archive -C $stage
if ($LASTEXITCODE -ne 0) { throw 'Registry extraction failed' }
$imageTag = "${region}-docker.pkg.dev/${projectId}/${repository}/agent-registry:${release}"
Push-Location $stage
try {
    gcloud meta list-files-for-upload
    if ($LASTEXITCODE -ne 0) { throw 'Upload manifest failed' }
    # Inspect the list before running the following build command.
} finally { Pop-Location }
```

The upload root is the exported Registry directory. Its `.gcloudignore` excludes
settings, virtual environments, database files and their sidecars/backups, caches,
logs, tests, and build outputs. `.dockerignore` separately controls Docker's build
context; `.gitignore` alone is not the upload policy. The exclusions do not apply to
uploads rooted elsewhere. Verify the manifest contains all image inputs above and
no local state. See [gcloud upload filtering](https://docs.cloud.google.com/sdk/gcloud/reference/topic/gcloudignore).

After checking the manifest, build in Cloud Build (local Docker is not required):

```powershell
gcloud builds submit $stage --project=$projectId --tag=$imageTag
if ($LASTEXITCODE -ne 0) { throw 'Container build failed' }
$imageDigest = Read-Host 'Built image reference from Artifact Registry, ending @sha256:...'
```

Record the commit, manifest, build ID, and image digest. Use that immutable digest for
both jobs and the service. The Dockerfile installs its own locked Python dependencies;
no local `.venv` or root `.env` is uploaded or baked into the image.

### 4. Inspect, migrate, and seed the database

As the database owner, inspect the Registry schema, its owner/search path, the
`agents` columns, row count, and `alembic_version` before changing anything. Confirm
the `registry` login cannot read Chat System tables. For a new database, prepare its
logins/schemas by [the shared database instructions](../shared-resources/postgres/README.md#apply-it-to-a-hosted-server).
Do not blindly reapply `owners.sql` to an existing shared deployment. For old tables
in `public`, stop and use the documented adoption procedure after a backup; a table
existing is not enough reason to stamp a migration as applied.

Use one-task Cloud Run Jobs from the image digest with the Registry identity, database
secret, and the same Cloud SQL/network configuration the service will use. These
commands assume the database inspection above permits the normal Registry migrations:

```powershell
$runtimeAccount = Read-Host 'Registry runtime service-account email'
$sqlConnection = Read-Host 'Cloud SQL instance connection name (project:region:instance)'
$databaseSecret = Read-Host 'Database URL secret reference (name:version)'
$migrationJob = 'openbeavs-registry-migrate'
$seedJob = 'openbeavs-registry-seed'
gcloud run jobs create $migrationJob --project=$projectId --region=$region --image=$imageDigest --service-account=$runtimeAccount --set-cloudsql-instances=$sqlConnection --set-secrets="DATABASE_URL=$databaseSecret" --tasks=1 --max-retries=0 --command=alembic --args=upgrade,head
if ($LASTEXITCODE -ne 0) { throw 'Migration job creation failed' }
gcloud run jobs execute $migrationJob --project=$projectId --region=$region --wait
if ($LASTEXITCODE -ne 0) { throw 'Migration failed; do not deploy or seed' }
gcloud run jobs create $seedJob --project=$projectId --region=$region --image=$imageDigest --service-account=$runtimeAccount --set-cloudsql-instances=$sqlConnection --set-secrets="DATABASE_URL=$databaseSecret" --tasks=1 --max-retries=0 --command=python --args=-m,agent_registry.database.seed_agents
if ($LASTEXITCODE -ne 0) { throw 'Seed job creation failed' }
gcloud run jobs execute $seedJob --project=$projectId --region=$region --wait
if ($LASTEXITCODE -ne 0) { throw 'Seed failed; inspect before continuing' }
```

Use `jobs update` for an existing job after inspecting its configuration, rather than
recreating it. Inspect job results, migration head, and catalog after execution. No
Gemini key is needed by migrations or seeds. Runtime credentials are injected by
Secret Manager, not printed. These jobs do not start the Uvicorn server.

### 5. Create the private service and configure its actual URL

In Cloud Run, deploy a service such as `openbeavs-agent-registry` from the image digest.
Select the region, Registry runtime identity, port `8080`, Cloud SQL attachment and
network path, and **require authentication**. Initially cap it at one instance and
set concurrency to eight; tune these values together with the per-process model limit.
Cloud Run's request timeout must allow the model deadline plus queue/response time.

Map `DATABASE_URL` and `REGISTRY_GEMINI_API_KEY` to their pinned secret versions.
Configure the remaining values as environment variables:

| Setting | Deployment value |
|---|---|
| `REGISTRY_MODEL` | Model verified for the selected key using a synthetic selection |
| `REGISTRY_A2A_AUTH` | `google` |
| `REGISTRY_A2A_ALLOWED_CALLERS` | Chris's actual runtime service-account email |
| `REGISTRY_DEV_AUTH` | `false` |
| `REGISTRY_MODEL_TIMEOUT_SECONDS` | `25` initially |
| `REGISTRY_MODEL_QUEUE_SECONDS` | `2` initially |
| `REGISTRY_MODEL_MAX_CONCURRENCY` | `8` initially |
| `REGISTRY_PUBLIC_URL` | This service's actual HTTPS origin, with no path |
| `REGISTRY_A2A_AUDIENCE` | The same HTTPS origin |

For the first service creation, Cloud Run has not yet assigned the URL. Create the
private service with its default TCP startup probe, obtain its URL, and immediately
update `REGISTRY_PUBLIC_URL` and `REGISTRY_A2A_AUDIENCE`. Without the URL, the app listens
but its selection endpoint returns 503 and readiness fails. Then configure an HTTP
startup probe at `/ready` and liveness at `/health`, port `8080`, and deploy the updated
revision. Do not give Chris the unconfigured bootstrap revision. For later releases,
retain the known URL and `/ready` startup probe from the start.

Cloud Run's platform health probes reach the container directly. Human HTTP calls to
these otherwise public app routes still need Cloud Run IAM authentication on a private
service. A browser's 403 therefore does not by itself establish service failure.
See [Cloud Run deployment](https://docs.cloud.google.com/run/docs/deploying) and
[health probes](https://docs.cloud.google.com/run/docs/configuring/healthchecks).

### 6. Authorize Chris and verify the live contract

Grant Chris's runtime account `roles/run.invoker` on this service, in addition to its
application allowlist entry. With the confirmed account and service name:

```powershell
$service = 'openbeavs-agent-registry'
$chrisAccount = Read-Host 'Chris runtime service-account email'
gcloud run services add-iam-policy-binding $service --project=$projectId --region=$region --member="serviceAccount:$chrisAccount" --role=roles/run.invoker
```

Coordinate the caller revision with Chris's maintainer: set `REGISTRY_A2A_URL` to the
Registry origin plus `/a2a/registry`, `REGISTRY_A2A_AUTH=google`, its audience to the
same Registry origin, and `REGISTRY_A2A_TIMEOUT_SECONDS=30`. Application Services needs
`CHRIS_A2A_TIMEOUT_SECONDS=70` for the coordinated outer deadline. Credentials are
runtime Google ID tokens, not a static token copied into a secret. Application
Services authenticating to a private Chris service is separate deployment work.

From an authorized runtime/test identity, verify discovery, `/ready`, and an A2A
selection for a synthetic OSU question. Readiness checks configuration and database
access, not Gemini access: only an actual selection proves the model path. Then test
the Chris-to-Registry path and, when the Chat System is connected, expert dispatch and
the Web UI's attribution. Keep question text and token values out of shared logs.

Check missing tokens, wrong audiences, and unauthorized accounts are refused. Record
whether rejection occurred at Cloud Run IAM or the Registry verifier; a platform 403
does not exercise the app allowlist. An authorized request to admin routes still gets
501 in this MVP. Confirm the catalog remains present across a new revision and that
the deployment does not change existing rows. See [Google service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service).

### 7. Record the release and rollback

Record the commit, build ID/image digest, service URL and revision, non-secret settings,
secret names/versions, IAM grants, job executions, acceptance results, and remaining
integration work. Do not mark unperformed Cloud Run, Cloud SQL, or model checks passed.
Keep the previous working revision and image digest. To roll back the application,
restore traffic to that revision with the recorded configuration; on a first deployment,
stop the caller integration until repaired. Application rollback does not reverse
migrations or undo seed inserts. Database recovery requires the database owner's
backup/migration plan; do not drop tables or delete secrets as an application rollback.

## Automatic Registry deployment from main

The `deploy-registry` job in [the Checks workflow](../.github/workflows/checks.yml)
updates the existing `openbeavs-v2-agent-registry` service in `osu-genesis-hub`,
`us-west1`. It runs on pushes to `main` in `OpenBeavs/OpenBeavsV2`, only after all
five check jobs pass, including PostgreSQL grants and the browser pipeline. Pushes
and PRs on `dev` run checks without deployment credentials. There is no manual
dispatch or deployment from a PR. A new main commit deploys the Registry even if
that commit changes another package, so coordinate incompatible A2A changes with
the other service owners before promoting dev.

### One-time cloud and GitHub setup

The service must already exist, serve one working revision at 100% traffic, have its
Cloud SQL connection, pinned secret references, runtime identity and authentication
configured, and pass `/ready`. This workflow updates its image; it does not bootstrap
a service. Configure the `/ready` startup and `/health` liveness probes as described
above. Do not run concurrent manual releases or change traffic while a release runs.

The dedicated accounts have these grants:

| Identity | Role and scope |
|---|---|
| `openbeavs-registry-ci@osu-genesis-hub.iam.gserviceaccount.com` | Cloud Build Editor and Service Usage Consumer on the project; Cloud Run Developer on this service (includes invocation); Service Account User on the build and Registry runtime accounts; Storage Object Creator and Storage Bucket Viewer on `osu-genesis-hub_cloudbuild`; Artifact Registry Reader on the `cloud-run-source-deploy` repository in `us-west1` |
| `openbeavs-registry-build@osu-genesis-hub.iam.gserviceaccount.com` | Logs Writer on the project; Storage Object Viewer on the source bucket; Artifact Registry Writer on that repository |

Neither account needs Secret Manager access. The service's existing runtime identity
continues to consume its secrets. Cloud Build uses the dedicated build account and
`CLOUD_LOGGING_ONLY` in [cloudbuild.yaml](cloudbuild.yaml), not the default build identity.
The CI account needs Service Usage Consumer for `gcloud builds` API use and Bucket
Viewer for the CLI's source-bucket existence check; uploading objects alone is not enough.

Workload Identity Federation uses the global pool `github-main` and provider `github`.
The provider maps `google.subject=assertion.sub`, plus `attribute.repository_id`,
`attribute.repository_owner_id` and `attribute.ref` from the corresponding assertions.
Its condition is:

```text
assertion.repository_id == '1414785031' && assertion.repository_owner_id == '240594855' && assertion.ref == 'refs/heads/main'
```

On the CI account, grant `roles/iam.workloadIdentityUser` to:

```text
principalSet://iam.googleapis.com/projects/716080272371/locations/global/workloadIdentityPools/github-main/attribute.repository_id/1414785031
```

Configure these GitHub **repository variables**, under Settings → Secrets and
variables → Actions → Variables:

| Variable | Value |
|---|---|
| `GCP_WIF_PROVIDER` | `projects/716080272371/locations/global/workloadIdentityPools/github-main/providers/github` |
| `GCP_REGISTRY_CI_ACCOUNT` | `openbeavs-registry-ci@osu-genesis-hub.iam.gserviceaccount.com` |
| `GCP_REGISTRY_BUILD_ACCOUNT` | `openbeavs-registry-build@osu-genesis-hub.iam.gserviceaccount.com` |

These are public resource identifiers, not runtime `.env` settings. Do not put the
database URL, Gemini key, or a downloaded service-account key in GitHub. Protect main
with human review and required checks: anyone who can change its workflow can use
the deployment identity. The workflow grants `id-token: write` only to the release job.

### Release, observe, and recover

1. Review the feature PR into `dev`, let all checks pass, then promote `dev` into
   `main`. Do not make a separate parallel feature merge into main. Before promoting
   **schema-changing releases**, arrange compatible Registry migrations with the
   database owner using the manual runbook above. The automatic job never migrates,
   seeds, or edits catalog rows. Readiness does not compare migration heads.
2. Open GitHub Actions → Checks for the main commit. All five check jobs must turn
   green before `deploy-registry` starts. Releases share one concurrency group and
   do not cancel a running deployment. A run whose commit has been superseded on
   main stops before deploying or promoting; the newer main run must pass checks.
3. The job uploads only `agent-registry/`, using `.gcloudignore`; the temporary GitHub
   federation credential file lives outside that upload root. Cloud Build builds and
   pushes a commit-tagged image, then the job uses the returned immutable digest.
4. [scripts/deploy_registry.py](../scripts/deploy_registry.py) deploys a uniquely named
   candidate revision with the `registry-candidate` traffic tag and **no live traffic**.
   The existing service configuration, runtime identity, secret references and IAM
   policy are retained. A fresh CI identity token tests the candidate's `/ready` over
   HTTPS. Its audience is the base Cloud Run service URL, even for the tagged URL.
5. Only a ready candidate for current main receives 100% traffic. The job tests the
   base service URL again. Failed live readiness restores the previous revision if
   traffic still belongs to this candidate; it does not overwrite another operator's
   traffic change. Failed builds or candidate checks leave the serving revision alone.
6. The Actions job summary records the commit, build ID, digest, previous/candidate
   revisions and readiness outcome. Cloud Build holds build logs; Cloud Run holds
   runtime logs. The first GitHub federation/build/deploy execution still needs live
   verification after this workflow reaches main; local tests mock cloud operations.
7. Repeat the synthetic OSU-question test through deployed Chris and confirm the
   `selected` routing metadata names `osu_rag_agent`. `/ready` tests database access
   and configuration, not Gemini access, expert invocation or the complete chat flow.

If a run is cancelled, times out, loses credentials, or fails while restoring traffic,
inspect the service: automatic recovery cannot execute after runner termination.
Use the previous revision recorded in the job summary to recover manually:

```powershell
$previousRevision = Read-Host 'Previous working revision from the Actions summary'
gcloud run services update-traffic openbeavs-v2-agent-registry --project=osu-genesis-hub --region=us-west1 --to-revisions="$previousRevision=100"
```

This changes application traffic only. It does not reverse database changes. A later
push to main will deploy again; coordinate the repair or revert with the team first.
The reusable candidate tag points to the most recent candidate, including a failed
one, and is IAM-protected. It is a diagnostic URL, not Chris's configured Registry URL.

## Local registry development

Use the [root README](../README.md#install) for dependencies, private model
configuration, and launching all four services. The registry has its own environment
and its own database. Set it up from this folder:

```zsh
uv sync --locked --python 3.12
export DATABASE_URL='sqlite:///./openbeavs.db'
uv run alembic upgrade head
uv run python -m agent_registry.database.seed_agents
```

On Windows:

```powershell
py -3.12 -m venv .venv
# --group needs pip 25.1 or later.
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -e . --group dev
$env:DATABASE_URL = 'sqlite:///./openbeavs.db'
.\.venv\Scripts\python.exe -m alembic upgrade head
.\.venv\Scripts\python.exe -m agent_registry.database.seed_agents
```

This creates `agent-registry/openbeavs.db`. Configure `REGISTRY_MODEL` and
`REGISTRY_GEMINI_API_KEY` privately in the `.env` at the repository root (or use the
documented `GEMINI_API_KEY` fallback).

To start only the registry, run from `agent-registry/` after database setup:

```powershell
$env:DATABASE_URL='sqlite:///./openbeavs.db'
$env:REGISTRY_PUBLIC_URL='http://127.0.0.1:8001'
$env:REGISTRY_A2A_AUTH='dev'
.\.venv\Scripts\python.exe -m uvicorn agent_registry.a2a_app:create_standalone_app --factory --host 127.0.0.1 --port 8001
```

On macOS, `make dev-registry` from the repository root starts it with the launcher's
settings. Do not run this separately when the all-services launcher already owns port 8001.
Check `http://127.0.0.1:8001/ready`; a 503 means a database, auth, public URL,
model or key configuration check failed. Readiness does not call Gemini and
cannot establish that the provider accepts the model or key.

### Submit and review an expert agent

Every route below answers 501 until development authentication is on, so start the
registry with `REGISTRY_DEV_AUTH=true` and `REGISTRY_ADMIN_EMAILS=admin@example.test`
in its environment. On macOS, from the repository root, with no stack running:
`REGISTRY_DEV_AUTH=true REGISTRY_ADMIN_EMAILS=admin@example.test make dev-registry`.
With the registry service running on port 8001, use a separate PowerShell terminal
(the service's OpenAPI description is at `http://127.0.0.1:8001/openapi.json`; it has
no interactive docs page). The headers below are synthetic local-development identities.
Use a reachable public HTTPS agent/card URL; loopback and private addresses remain
blocked by the registration safety checks.

```powershell
$headers = @{ 'X-User-Id'='registry-demo'; 'X-User-Email'='submitter@example.test' }
$cardUrl = Read-Host 'Public HTTPS agent or Agent Card URL'
$agent = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8001/registry/agents' -Headers $headers -ContentType 'application/json' -Body (@{ url=$cardUrl } | ConvertTo-Json)
$agent | Select-Object id, name, status, is_active
```

In default `auto` mode, a clean card becomes active and `provisional`; flagged cards
remain pending. An already registered card returns HTTP 409. To approve a pending
entry, call the review route as the admin that `REGISTRY_ADMIN_EMAILS` names:

```powershell
$adminHeaders = @{ 'X-User-Id'='registry-admin'; 'X-User-Email'='admin@example.test' }
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:8001/registry/agents/$($agent.id)/review" -Headers $adminHeaders -ContentType 'application/json' -Body (@{ action='approve' } | ConvertTo-Json)
Invoke-RestMethod -Uri "http://127.0.0.1:8001/registry/agents/$($agent.id)" -Headers $adminHeaders | Select-Object id, name, status, is_active
```

Ask a question matching that expert in the Web UI. Selection reads the agents table
on each request, so a newly eligible expert can be considered without restarting the
registry. For the full submission/review rules, see [How an agent gets in](#how-an-agent-gets-in).

## Registry validation

From `agent-registry/`, in a separate terminal so test settings do not affect servers:

```zsh
uv sync --locked
PYTHON_DOTENV_DISABLED=1 DATABASE_URL='sqlite:///:memory:' uv run ruff check .
PYTHON_DOTENV_DISABLED=1 DATABASE_URL='sqlite:///:memory:' uv run pytest
```

On Windows:

```powershell
$env:PYTHON_DOTENV_DISABLED='1'
$env:DATABASE_URL='sqlite:///:memory:'
.\.venv\Scripts\python.exe -m ruff check .
.\.venv\Scripts\python.exe -m pytest
```

These tests cover registration/URL safety, card formats, review/auth guards,
selection and fresh eligibility, concurrency/deadlines, readiness, safe logs,
capacity, and migrations without live model credentials. One test checks that the
registry's environment cannot import the Chat System's packages. To run the suite
against PostgreSQL, set `TEST_REGISTRY_DATABASE_URL` as
[the shared PostgreSQL server](../shared-resources/postgres/README.md#test-against-it)
describes. Live model calls verify
provider configuration separately; they are not a repeatable accuracy benchmark.
See the [end-to-end checks](../tests/end-to-end/README.md#dependencies-and-checks) for the
tests that run the registry with Application Services and Chris,
and [the Web UI's README](../chat-system/web-ui/README.md) for browser validation.

## Not done yet

- **Authenticated and mixed-version expert invocation.** Chris calls public HTTPS experts with a deadline, but does not attach credentials; one configured A2A version applies to all experts. See [expert dispatch](../chat-system/conversation-agent/README.md#expert-dispatch).
- **Automated release acceptance.** The first GitHub Actions federation/build/deploy run must be verified after the workflow reaches main. Repeat the live Chris → Registry → expert check after releases; mocked deployment tests and `/ready` do not prove that path.
- **No real authentication, so no production approval** (see above).
- **No DNS-rebinding protection** (see Security). Chris revalidates stored endpoints before dispatch, but validation and connection still resolve DNS separately.
- **Cards are copied once.** There is no refresh when an agent changes its card.
- **The same agent can be registered twice under different hostnames.** Uniqueness is
  on the card URL, so Cloud Run's two hostnames for one service count as two agents.
- **No pagination.**
- `docs/database/database-erd.png` was not regenerated; `database-erd.mmd` and the
  diagram in `database-architecture.md` are current.
