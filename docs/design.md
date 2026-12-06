# OpenBeavs v2 system design

- **Project 39** — OpenBeavs (GENESIS-AI-Hub), Oregon State University
- **Authors** — Faith Nambasa (Project Manager), Jiya Pradhan (AI Coordinator), Dean R Leon (Quality Owner), and Pedro P Blanco Jaramillo (Documentation Owner)
- **Project partner and sponsor** — John V. Sweet (OSU)
- **Status** — Active system design baseline
- **Target environments** — Local development with Vite and SQLite. Production on Google Cloud Run with Cloud SQL PostgreSQL.

## 1. System overview

OpenBeavs is an Agent-to-Agent (A2A) hub for OSU students, faculty, and staff. It connects campus users with independently hosted specialist agents. Advising, tutoring, writing support, and library discovery are examples of the campus services this model can support.

The hub has three core capabilities.

1. **Conversational orchestration.** Chris asks the Registry which expert fits the question and bounded conversation history. It sends the question to the selected expert over A2A JSON-RPC and returns the expert's answer with attribution. When the Registry finds no match or cannot select, Chris can answer directly with Gemini.
2. **Agent Registry and card ingestion.** The Registry accepts discovery cards, including cards at `/.well-known/agent.json`, validates their metadata, URLs, and DNS results to reduce server-side request forgery risk, and manages pending, provisional, approved, and revoked entries. It records public, authenticated, and privileged trust tiers. The current chat path routes to eligible public experts.
3. **Guest chat and authenticated persistence.** Guest chats use browser tab memory and guest replies have `chat_id: null`. Verified signed-in users can continue saved conversations in `chats` and `messages` through the chat API or transfer completed guest chats and pins after the sign-in that started the transfer.

The repository contains the Chat System, the Agent Registry, shared PostgreSQL provisioning, and cross-service tests. Each expert is independently deployed and maintained outside this repository. The Registry owns the catalog and its review workflow. The Chat System owns the user-facing interaction and sign-in.

## 2. Inherited-Codebase Audit: Decisions to Keep vs. Replace

During Weeks 1 through 5 of Fall term, our team conducted a comprehensive audit of the inherited v1 codebase (produced by predecessor Team #043 and based on an Open WebUI fork). The audit findings directly determined what we kept, what we excised, and what we re-architected.

> This section records the fall inherited-codebase audit. The current implementation is described in sections 3–10.

### 2.1 Audit Findings (Fall Weeks 1–5)

- **What Runs and How, and What Does Not:**
  - *Runs:* The SvelteKit client rendered basic chat interfaces; local agent cards could be loaded into memory; direct Gemini API calls functioned when supplied with API keys.
  - *Does NOT Run:* The inherited in-UI "Deploy to Cloud Run" feature crashed and returned HTTP 503 (`OPENBEAVS_CLOUD_RUN_DISABLED=1`) because the Docker image omitted the `gcloud` CLI and excluded the `agents/` source directory. Monolithic chat updates (`front/backend/open_webui/models/chats.py`) locked and degraded under multi-turn conversations. Dual-ORM connection regex hacks caused connection pool exhaustion and 12–18 second container cold starts.
- **State of Tests and CI:**
  - Tests were fragmented between an abandoned prototype (`back/tests/`) and Open WebUI upstream tests (`front/backend/open_webui/test/`). No automated tests verified A2A JSON-RPC message dispatching, SSRF card validation, or trust tier gates.
  - CI (`cloudbuild.yaml`) executed only after merges to `main` without automated pull-request status gates, migration round-trip checks, or pre-merge linters.
- **Dependencies and Their Age:**
  - The inherited environment suffered from conflicting, dated dependencies: `passlib` with known bcrypt 4.0+ runtime bugs (`database/BCRYPT_BUG_FIX.md`), `peewee` and `sqlalchemy` linked simultaneously, heavy `chromadb` vector stores (irrelevant to an A2A routing hub), and an oversized 20MB+ Pyodide WASM runtime in the frontend.
- **Open Risks and Known Technical Debt:**
  - *SSRF Vulnerability:* Agent registration fetched arbitrary URLs with zero IP checks, exposing Google Cloud metadata (`169.254.169.254`) and internal VPC services.
  - *Dual-ORM Boot Contention:* Peewee (handling auth) and SQLAlchemy (handling agents) competed for database connections via shell regex hacks (`connect_cloud_run_to_sql.sh`).
  - *Insecure Direct Object References (IDOR):* Chat routes blindly trusted client-supplied `user_id` values, creating cross-user conversation exposure and FERPA compliance risks.
  - *Monolithic JSON Blobs:* Conversations were serialized in single JSON fields, requiring full deserialize-mutate-serialize cycles on every turn (O(N) write scaling).
- **Predecessor Team's Handoff Document & Retrospective:**
  - The handoff manual of the inherited v1 repository (its `docs/CLOUD_RUN_OPERATIONS.md`, `CLAUDE.md`, and ADR-001) advised against running agent deployments inside the hub container, recommended decoupling from Open WebUI's ChatGPT clone features, and emphasized GCP Secret Manager for API key isolation.
- **Upstream Contribution Rules & Divergence:**
  - Upstream Open WebUI is MIT-licensed but structured around local LLMs (Ollama) and document RAG. Upstream sync broke because OpenBeavs required A2A protocol dispatching, discovery cards, and institutional SSO rather than a personal LLM interface.
- **What We Changed First:**
  - In Weeks 4–5, we prioritized the persistent data layer: replacing the 20+ table database with a lean 5-table schema in SQLAlchemy 2.0 with Alembic, implementing SSRF-safe card ingestion, and redesigning Chris as a Gemini-driven A2A message orchestrator.

### 2.2 The Decision Matrix: What to KEEP vs. What to REPLACE

| Architectural Element | Inherited v1 Baseline | Decision | v2 Choice | Rationale & Trade-off |
| :--- | :--- | :--- | :--- | :--- |
| **Inter-Agent Protocol** | A2A JSON-RPC 2.0 + `/.well-known/agent.json` | **KEEP** | Standard A2A v0.3.0 | Preserves interoperability with campus agent developers across OSU departments. |
| **Frontend Framework** | SvelteKit 2 + Tailwind CSS + TypeScript | **KEEP** | SvelteKit 2 SPA (Lightweight) | Retains familiar UI components and TypeScript safety; stripped out 20MB Pyodide WASM runtime. |
| **Deployment Platform** | Google Cloud Run (us-west1) | **KEEP** | Serverless Cloud Run Container | Native GCP hosting fits existing OSU Capstone project billing, auto-scales, and provides sub-2s boot. |
| **Database Host** | Google Cloud SQL (PostgreSQL 16) | **KEEP** | Cloud SQL PostgreSQL (openbeavs_v2) | Managed, secure, ACID-compliant database with private IP VPC peering and automated backups. |
| **Secret Management** | Google Cloud Secret Manager | **KEEP** | GCP Secret Manager + `.env` | Prevents credential leaks; keeps Gemini API keys and connection strings out of code and prompts. |
| **Database Schema** | 20+ tables (memories, valves, channels, prompts) | **REPLACE** | Lean 5-Table Relational Schema | 80% of legacy tables served unneeded Open WebUI features. Pruning cut schema code from 1,800 to 250 LOC. |
| **ORM Architecture** | Dual ORMs (Peewee + SQLAlchemy) | **REPLACE** | Pure SQLAlchemy 2.0 + Alembic | Eliminated boot regex hacks and connection leaks; enables native SQLite in dev and PostgreSQL in prod. |
| **Chat Turn Storage** | Monolithic JSON blob per chat (`chats.py`) | **REPLACE** | Relational `messages` with `(chat_id, seq)` | Replaced O(N) turn rewrites with O(1) append latency; enables streaming and future envelope encryption. |
| **User Authentication** | Local bcrypt password hashes (`passlib`) | **REPLACE** | Microsoft Entra ID OIDC + stateless guest chat | Guest transcripts are not stored; caller-supplied identity cannot enable persistence; signed-in callers persist owned chats. |
| **Agent Deployment** | In-Hub `gcloud run deploy` (Broken 503) | **REPLACE** | Outbound A2A Client Dispatch | Decouples agent hosting: campus departments host their own agents; OpenBeavs acts solely as a secure routing hub. |
| **Card Registration** | Unvalidated `requests.get` on submitted URLs | **REPLACE** | Hardened SSRF Validator (`security.py`) | Blocks loopback, RFC1918, link-local metadata `169.254.169.254`; caps payload at 100 KB with 10s timeout. |

---

## 3. Runtime architecture

```mermaid
flowchart LR
    User[Person] --> UI[Web UI in browser]
    UI -->|HTTP JSON| API[Application Services]
    API -->|A2A JSON-RPC| Chris[Conversation Agent]
    Chris -->|A2A selection| Registry[Agent Registry]
    Chris -->|A2A question| Expert[External expert]
    Registry -->|Fetch and validate discovery cards| Expert
    Chris -->|General-answer fallback| Gemini[Gemini]
    Registry -->|Selection and card review| Gemini
    API -->|Sign-in and step-up| Entra[Microsoft Entra ID]
    API --> ChatDB[(Chat System data)]
    Registry --> RegistryDB[(Registry data)]
```

| Component | Runtime responsibility | Local port |
|---|---|---|
| [Web UI](../chat-system/web-ui/README.md) | SvelteKit and TypeScript static SPA. Renders Markdown replies and expert attribution, manages guest chats in tab memory, and supports Microsoft sign-in and sign-out. Users can rename, pin, and delete guest or saved chats from the sidebar. | 5173 by default |
| [Application Services](../chat-system/application-services/README.md) | FastAPI HTTP boundary for chat, health and sign-in. Validates input, owns signed-in chat persistence, calls Chris, and maps the result into browser JSON. | 8010 |
| [Conversation Agent](../chat-system/conversation-agent/README.md) | Standalone Google ADK agent called Chris. Owns registry-first orchestration, expert dispatch and Gemini fallback. Its A2A task and session stores are scoped to one RPC. | 8000 |
| [Agent Registry](../agent-registry/README.md) | Standalone FastAPI service for card ingestion, catalog and review, A2A expert selection, and health probes. | 8001 |

The three Python services have independent packages, environments and lockfiles. They exchange messages over A2A and cannot import each other's packages or read each other's tables. Only the end-to-end test package installs all three. The Web UI talks to Application Services over HTTP and never sees expert endpoints.

## 4. Turn flow and interfaces

### What A2A means in OpenBeavs

Agent-to-Agent (A2A) is a protocol that lets independently hosted agents discover what another agent can do and send it work through a common interface. An **agent card** describes the agent, its capabilities and skills, and the endpoint clients can call. A client can send a message to that endpoint over JSON-RPC 2.0 and receive a reply message or a task result.

OpenBeavs uses A2A 1.0 between Application Services and Chris and between Chris and the Registry. The Registry uses submitted cards to build its catalog and returns the selected expert's registered endpoint to Chris. Chris calls that endpoint using the configured expert protocol version, A2A 0.3 by default or 1.0. The browser uses the Chat System's HTTP API.

```mermaid
sequenceDiagram
    participant UI as Web UI
    participant API as Application Services
    participant C as Chris
    participant R as Agent Registry
    participant E as External expert
    participant G as Gemini
    UI->>API: POST /chat/message with prior successful turns
    API->>C: A2A SendMessage with bounded history
    C->>R: Discover card and request selection
    R-->>C: One expert, none, or selection error
    alt Expert selected
        C->>E: Send question and bounded history
        E-->>C: Reply text or dispatch failure
        C-->>API: Reply and expert attribution, or error
    else No match or Registry failure
        C->>G: Generate a general answer
        C-->>API: Reply without expert attribution, or error
    end
    API-->>UI: JSON reply or HTTP error
```

### Browser to Application Services

- `GET /health` is process liveness.
- `POST /chat/message` takes `message`, optional `history` and optional `source_domain`. The message limit is 1,000 Unicode characters and history is bounded before dispatch. Application Services creates or continues an owned chat for a verified signed-in caller, loads saved history for follow-ups, and persists completed turns. Success returns `response` and, for an expert reply, attribution and structured `routing`. The `chat_id` field is null for guest turns and identifies the saved chat for authenticated turns.
- Expert failure, an unusable reply, or unavailable fallback yields HTTP 503. The UI displays errors outside the transcript and replays only successful turns. Guest chats clear on refresh under normal use. During a sign-in transfer, the current tab temporarily keeps completed guest chats, pins, and custom titles in session storage. Requests return complete JSON and have no automatic POST retry.
- The sign-in API provides authorize, login, callback, profile, and step-up routes under `/auth`, plus the Microsoft callback alias under `/oauth`. The callback validates state and the Entra ID token, upserts a user and issues an application session. A Duo step-up can issue a 30-minute privileged session. Local development login and elevation require explicit enablement. The Web UI provides sign-in and sign-out controls. Application Services supports cookie and bearer sessions, clears session cookies through `POST /auth/logout`, and keeps the authenticated identity at the application boundary.
- Authenticated routes under `/chat/chats` list, retrieve, update and delete owned conversations. `POST /chat/chats/import` verifies the signed-in session and transfer proof, then saves completed guest chats with their pins and custom titles. An import receipt lets retries return the original chat IDs. Imported replies retain verified expert attribution. See the [Application Services API contract](../chat-system/application-services/README.md#frontend-api).

### Application Services to Chris

Application Services calls the configured `POST /chris/a2a/` endpoint with A2A 1.0 `SendMessage`. The question is a text part and history travels in `metadata.history`. Chris also serves an ADK discovery card at `/chris/a2a/.well-known/agent-card.json`. Each call starts a fresh context and relies on replayed history. Successful expert answers carry the `openbeavs.chris.routing.v1` data part, which contains Registry-supplied expert ID, name and description. The expert supplies the reply text. Cross-request task retrieval, continuation, and streaming are outside the current contract.

### Chris to the Registry and external experts

- The Registry advertises A2A 1.0 selection under `/a2a/registry` with a discovery card at `/a2a/registry/.well-known/agent-card.json`. Chris sends the question as text and prior turns in a history data part. The Registry returns a text part containing JSON with one expert's `id`, `endpoint_url`, `name` and `description`, or `{"agent":"none"}`. Selection failures use coded A2A errors. The browser receives neither these internal error codes nor expert URLs.
- A candidate must be active, public, approved or provisional, and require no role. Chris attempts selection for each valid turn and calls at most one expert. A selected expert receives the question and bounded history at its registered RPC URL. The deployment-wide expert protocol setting defaults to A2A 0.3 and also supports 1.0. Chris relays text from a message or completed task. An expert dispatch failure fails the turn.
- Registry no-match or selection failure takes the Gemini fallback path when enabled. A successful fallback has no expert badge. Each layer has its own deadline. Timeouts do not guarantee downstream cancellation.

### Registry catalog, review and trust

The Registry serves `GET /health` and `GET /ready` and owns the catalog HTTP API. Signed-in callers submit a card URL or list and retrieve visible entries under `/registry/agents`. Admins review at `POST /registry/agents/{agent_id}/review`. The metadata and endpoint come from the validated card. Status, trust tier, required role and review information are owned by the Registry. Auto approval can make a card provisional and routable, and manual mode holds submissions pending. Revoked entries cannot route.

Registry A2A caller authentication supports Google identity tokens and a restricted local development mode. In Google mode or on Cloud Run, Chris requires HTTPS and sends a cached Google identity token for the configured Registry audience. The Registry verifies the token and checks the caller allowlist. The Registry's catalog API has development authentication for local testing and returns 501 without a production identity implementation. Legacy or demo seed workflows can populate the catalog independently of the HTTP submission flow.

The Registry validates submitted cards and their URLs, and Chris revalidates expert destinations at dispatch. Expert calls use public HTTPS endpoints with redirects disabled and receive no end-user credentials. Production egress enforcement is still an open item. Applications pass bounded chat content to the selected expert or model as required by the turn. Provider retention depends on provider configuration.

## 5. Data model and ownership

| Owner | Local data | PostgreSQL schema and login | Tables |
|---|---|---|---|
| Application Services | Component-local SQLite | `chat_system` | `users`, `chats`, `messages`, `guest_chat_imports`, `tickets` |
| Agent Registry | Component-local SQLite | `registry` | `agents` |
| Conversation Agent | Request-scoped in-memory state | None | None |
| Web UI | Tab memory, temporary session storage during guest transfer, and a local theme preference | None | None |

Application Services binds signed-in users to verified Entra tenant and object identities. It reads and writes authenticated conversations under their owner, tracks chat revisions and pins, and records guest imports. Guest turns use client-supplied history without server-side transcript storage. The ticket table is reserved for later use. Within that schema, chats belong to users and messages belong to chats. References to Registry experts are plain identifiers and have no cross-schema foreign key. Existing data from older layouts follows the applicable owner migration guidance.

Each data owner manages its own Alembic migrations. [Shared PostgreSQL provisioning](../shared-resources/postgres/README.md) creates separate logins and schemas on one server and limits each login's access to its own schema. See the [Chat System migrations](../chat-system/application-services/migrations/README.md) and [Registry migrations](../agent-registry/migrations/README.md) for the schema histories.

### Table relationships and constraints

- `agents` stores discovery metadata and review audit fields. Card URLs are unique, and registration status is set explicitly.
- `users` binds account owners to a verified Entra tenant and object ID or a separate development identity. Legacy owners without a verified mapping remain unbound.
- `chats` tracks owner, pin state, and revision. Each `messages` row belongs to a chat and is deleted with it. Saved turns are ordered by their millisecond timestamps.
- `guest_chat_imports` records the batch digest and saved chat IDs for an owner's transfer challenge so a retry can return the original IDs.
- `tickets` is reserved for support and feedback. See the [database architecture and ERD](database/database-architecture.md) for more detail.

## 6. Design decisions

- Service boundaries follow ownership. The Registry can move or be replaced independently as long as its A2A contract holds. Application Services has no model dependency or catalog access.
- Browser-owned turn history lets guest chat work independently of sign-in and server-side conversation storage. Signed-in chats persist in Application Services. Delegation of user identity across A2A remains deferred.
- Python code owns selection orchestration and attribution. The Registry evaluates fit and eligibility, Chris controls dispatch and fallback, and the expert or fallback model provides answer content.
- Review and trust status belong to the Registry. The current chat path selects public experts only. Registry production admin identity and authenticated expert calls require future contracts.

Historical alternatives and their rationale are recorded in §2 and the [dated RFCs](RFCs/).

### Earlier design evaluations

- **Relational database simplification.** The team replaced the inherited dual-ORM setup and large JSON transcript records with SQLAlchemy models and separate relational message rows. The current schema and ownership are described in §5.
- **Supabase feasibility.** The team evaluated hosted PostgreSQL and built-in authentication against the hub's need for local development, outbound A2A dispatch, model calls, and card validation. It kept the application services and the Google Cloud deployment target.
- **Guest persistence before SSO.** The team evaluated stateless chat, server-issued guest tokens, and unrestricted persistence. It chose stateless guest chat until ownership could be verified. Authenticated persistence was later added with Entra identity binding.

## 7. Trust boundaries and operational limits

Browser sessions, Registry caller authentication, and expert transport are separate trust boundaries. A browser session establishes the person's identity and tier within Application Services. The Registry's Google mode authenticates the calling service. The current expert dispatch sends only question text and bounded prior turns. A privileged application session therefore does not grant access to a restricted expert through chat.

Application Services authorizes stored-chat access against the verified session owner. Guest turns use client-supplied history and have no access to stored conversations. Identity fields supplied in a request body grant no access.

The Registry limits model concurrency and bounds the time spent on selection. Its readiness probe checks schema access and whether the public URL, caller authentication, model and model credentials are configured. It makes no model request. Cross-service errors become generic notices in the UI while internal failure classifications stay in service logs.

## 8. Deployment topology and environments

**Production target.** The walking skeleton is intended for Google Cloud Run in `us-west1` in the partner-owned Google Cloud project `osu-genesis-hub`, with Cloud SQL PostgreSQL. The Checkpoint 1 submission records agreement from John V. Sweet on October 29, 2026. Access and approval tracking lives in the [risk register](risks.md).

| Environment | Shape and evidence |
|---|---|
| Local | The root launchers run Vite and the three Python services as separate processes. Vite proxies browser API requests to Application Services. SQLite is the default, with an optional PostgreSQL setup for both data owners. |
| Build and test | The Web UI builds static files. CI runs package lint and tests, the production Web UI build, browser tests, and the cross-service pipeline. The pipeline exercises the real service code with scripted model behavior. PostgreSQL CI checks migration and grants behavior with separate owner logins. |
| Production target | The [Chat System container](../chat-system/Dockerfile) serves the static UI through NGINX and forwards same-origin chat, health and sign-in routes to Application Services. [Chris](../chat-system/conversation-agent/Dockerfile) and the [Registry](../agent-registry/Dockerfile) have standalone containers. The [Registry deployment runbook](../agent-registry/README.md#deploy-the-registry-to-google-cloud-run) documents private service access and verification. The two data owners use distinct Cloud SQL logins and migrations. |

**Checkpoint 2 demo.** The team reports that the MVP is deployed to Cloud Run in `us-west1`. [Open the hosted OpenBeavs demo](https://open-webui-dev-716080272371.us-west1.run.app/). The Cloud Run revision and its source commit still need to be recorded for the checkpoint.

Production expert selection depends on matching the Registry audience and permitted caller settings with the Conversation Agent service identity. [GitHub Actions](../.github/workflows/checks.yml) defines verification for pushes and pull requests. This workflow exercises the code and does not deploy the production stack.

## 9. Open technical questions

- Which Cloud Run revisions and IAM settings are serving the checkpoint demo?
- Which preview environment will exercise Cloud SQL migrations, IAM and the public chat path before promotion? Where will revision and database rollback instructions live?
- What identity and review workflow will enable Registry administration and restricted experts in production?
- What retention and deletion rules should apply to saved conversations and model traffic?
- How should the Registry represent an expert's supported A2A version when one deployment needs to call experts on both versions?
- How should production egress guard against DNS rebinding between URL validation and connection?
- What cleanup is needed for legacy guest transcripts, and who will perform it?
- If streaming becomes a requirement, how should specialist updates reach the Web UI? The current chat API returns a complete response.

## 10. Verification and maintenance

Use the [root quickstart](../README.md) and [end-to-end test guide](../tests/end-to-end/README.md) to reproduce the stack. Changes to a wire contract require coordinated changes at both ends and tests at the isolated package and integration boundaries. [AGENTS.md](../AGENTS.md) describes repository and verification conventions.
