# Database Architecture & Simplification Plan — OpenBeavs v2

## 1. Executive Summary

This document presents the legacy database analysis and the five-table v2
schema. The schema supports future identity/encryption work, but columns alone
do not implement those flows. Current behavior is described below and in
[Chris](../../chat-system/conversation-agent/README.md) and [the Web UI's README](../../chat-system/web-ui/README.md).

The legacy repository was built as a direct fork of **Open WebUI**, inheriting over 20 tables, dual ORMs (`Peewee` and `SQLAlchemy`), embedded vector databases (`ChromaDB`), and local password authentication. Because OpenBeavs is fundamentally an **A2A (Agent-to-Agent) protocol discovery hub and orchestrator for Oregon State University**, more than 80% of the inherited schema was dead weight.

OpenBeavs v2 has **5 core tables** managed by **SQLAlchemy 2.0** and **Alembic**.
The tables have two owners: the chat system owns `users`, `chats`, `messages` and
`tickets`, and the agent registry owns `agents`. Each owner's models use their own
declarative base (`ChatSystemBase` in
`chat-system/application-services/application_services/database/base.py`, `RegistryBase` in
`agent-registry/agent_registry/database/base.py`), so no foreign key or relationship runs from
one owner's tables to the other's, and either set can be created in a database that
lacks the other. Each owner has its own Alembic history: the one in
`chat-system/application-services/migrations/` creates the chat system's tables,
and the one in `agent-registry/migrations/` creates `agents` alone.
The chat service keeps guest chat stateless (Chris receives bounded request history over
A2A without reading or writing these tables), while authenticated users persist chats
and turns in `chats` and `messages` (plus CRUD via `/chat/chats*`). Microsoft Entra ID
sign-in is built in Application Services and creates or updates a row in `users` for each
verified tenant and object ID pair. After a matching sign-in, the browser may import
its guest conversations as new saved chats. `guest_chat_imports` holds the
idempotency receipt for each imported batch. Streaming, history pagination, and envelope encryption are not
implemented by the current API. Cold-start and capacity benefits have not been measured here.

---

## 2. Legacy V1 Analysis: Where the Bloat Came From

### 2.1 The Open WebUI Inheritance
Open WebUI is designed as a self-hosted ChatGPT clone with pipelines, Slack-style channels, RAG, Ollama management, code execution valves, and local user management. By inheriting this codebase, OpenBeavs v1 acquired:
- **Unused Feature Tables:** `channel`, `message_reaction`, `function` (Python code valves), `tool` (internal plugins), `memory` (per-user LLM memory snippets), `prompt` (slash-command library), `folder`, `tag`, `chatidtag`.
- **Embedded Vector Databases:** `document`, `knowledge`, ChromaDB (`chroma.sqlite3`), and PgVector configurations. In the A2A model, **downstream agents** (e.g. `oregon-state-expert`, `oregon-state-scraper`) manage their own retrieval and embeddings. The hub is a router, not a vector store.

### 2.2 Dual ORMs and Conflicting Migration Routers
In `front/backend/open_webui/internal/db.py`:
- The application initialized both Peewee and SQLAlchemy.
- On every server start, `handle_peewee_migration` spun up `peewee_migrate.Router` over the database connection before Alembic ran SQLAlchemy migrations.
- Custom wrappers, regex URL replacements (`postgresql://` vs `postgres://`), and custom type decorators (`JSONField`) were required to bridge the two ORMs, causing startup delays and connection leaks.

### 2.3 Duplicate Agent Models
The v1 codebase maintained two conflicting agent tables:
1. `agent` (`models/agents.py`): Built for internal runtime agents (system prompts, provider, deployment mode).
2. `registry_agent` (`models/registry.py`): Built for external A2A agents (`card_url`, tools, access control).

Both models attempted to call `create_all(bind=engine)` inside their constructors, bypassing Alembic migrations until later patches forced migrations like `b2c3d4e5f6a7_add_trust_tier_columns.py` to alter both tables in lockstep.

### 2.4 Monolithic JSON Chat Blobs vs. Relational Messages
- In legacy `Chat`, the entire multi-turn conversation was stored as a single JSON object in `chat` (or AES-256 encrypted blob in `content_enc`).
- **Performance Cost:** Adding a single message required loading, decrypting, deserializing, appending, re-serializing, and re-encrypting the *entire conversation history*.
- **Functional Limitations:** Prevented efficient message pagination, individual turn flagging, SQL-level search, and standard relational auditing.

### 2.5 Local Password Auth vs. OSU Microsoft SSO
- Legacy v1 included an `auth` table for local email/password authentication.
- Team members experienced bugs with password hashing (e.g. `passlib` 72-byte truncation issues documented in `BCRYPT_BUG_FIX.md`).
- For OSU deployment, local passwords create shadow identity vulnerabilities. The production system requires Microsoft SSO (Azure MSAL / OIDC) and temporary guest sessions.

---

## 3. OpenBeavs V2 Database Architecture

### 3.1 Design Principles
1. **Single Responsibility:** The registry stores discovery metadata, and the chat system stores signed-in users and their authenticated conversations (while unauthenticated guest chat remains stateless).
2. **Single Modern ORM:** SQLAlchemy 2.0 (async/sync) with Alembic for migrations. No dual ORM wrappers.
3. **Relational Messages:** Conversations are broken down into indexed, sequential message rows rather than monolithic JSON blobs.
4. **Identity & Privacy:** Schema fields reserve space for OIDC identity and
   encryption. Guest chat is now stateless. Cleanup of previously stored guest
   transcripts is handled by the database owner.
5. **Multi-Environment Parity:** Standard relational schema that runs on SQLite for fast local development and PostgreSQL on Google Cloud SQL in production.

---

### 3.2 Entity-Relationship Diagram (ERD)

```mermaid
erDiagram
    USERS ||--o{ CHATS : "owns"
    CHATS ||--o{ MESSAGES : "contains"
    USERS ||--o{ TICKETS : "submits"
    USERS ||--o{ GUEST_CHAT_IMPORTS : "imports"

    USERS {
        string id PK "Local owner ID"
        string email "OSU email address"
        string entra_tenant_id "Verified tenant GUID, paired with object GUID"
        string entra_object_id "Verified object GUID"
        string dev_login_key "Unique local developer identity, nullable"
        string display_name "Full name"
        string role "OSU role: student | staff | faculty | admin"
        string kms_key_ref "GCP/Azure KMS key path for envelope encryption"
        bigint created_at "Epoch timestamp (seconds)"
        bigint last_login_at "Epoch timestamp (seconds)"
    }

    GUEST_CHAT_IMPORTS {
        string user_id PK, FK "Authenticated local owner"
        string challenge PK "Transfer challenge hash"
        string payload_digest "Digest of the imported batch"
        json chat_ids "Saved IDs by browser reference"
        bigint expires_at "Transfer expiry in epoch seconds"
    }

    AGENTS {
        string id PK "Unique slug or UUID (e.g., honors-college)"
        string name "Human-readable agent name"
        string description "Agent purpose and capabilities"
        string endpoint_url "A2A JSON-RPC URL (HTTP POST)"
        string card_url "URL to /.well-known/agent.json"
        string trust_tier "Access gate: public | authenticated | privileged"
        string required_role "Optional OSU role requirement (student | staff | faculty)"
        json skills "Array of skill tags and examples"
        json capabilities "Streaming, input/output modes, etc."
        boolean is_active "Whether agent is active for routing"
        boolean is_featured "Showcased in UI"
        string status "Review status: pending | approved | provisional | revoked"
        string submitted_by "Email of the submitter (NULL for seeded agents)"
        string reviewed_by "Email of the admin who last reviewed it"
        bigint reviewed_at "Epoch timestamp of the last review"
        string review_note "Reviewer note or automatic flag from submission"
        bigint created_at "Epoch timestamp"
        bigint updated_at "Epoch timestamp"
    }

    CHATS {
        string id PK "UUID"
        string user_id FK "References USERS(id), NULL for guest sessions"
        string guest_session_id "UUID, NULL for authenticated users"
        string agent_id "Registry ID of the routed agent (no foreign key)"
        string title "Chat title or summary"
        string source_domain "OSU site origin (e.g. library.oregonstate.edu)"
        string session_type "authenticated | guest | a2a"
        boolean is_pinned "Whether the signed-in owner pinned this chat"
        int revision "Optimistic concurrency version"
        bigint created_at "Epoch timestamp"
        bigint updated_at "Epoch timestamp"
        bigint expires_at "Legacy expiry (guest storage removed)"
    }

    MESSAGES {
        string id PK "UUID"
        string chat_id FK "References CHATS(id)"
        string sender_type "user | agent | system"
        text content "Plaintext OR base64 ciphertext when encrypted"
        bytea encrypted_dek "Encrypted per-chat Data Encryption Key (AES-256)"
        json meta "Metadata: latency_ms, tokens, error_code, etc."
        bigint created_at "Epoch timestamp"
    }

    TICKETS {
        string id PK "UUID"
        string user_id FK "References USERS(id), nullable"
        string name "Submitter name"
        string email "Submitter email"
        string issue_type "bug | feature_request | general_feedback"
        text description "Detailed description of the issue"
        json info "Browser/client metadata"
        string status "new | in_progress | resolved | closed"
        bigint created_at "Epoch timestamp"
        bigint resolved_at "Epoch timestamp, nullable"
    }
```

---

## 4. Table Specifications

### 4.1 `agents`
Unified table replacing legacy `agent` and `registry_agent`.
- **`id`** (`String`, PK): Canonical identifier (slug like `honors-college` or UUID).
- **`name`** (`String`, NOT NULL): Display name of the agent.
- **`description`** (`Text`): Description of what the agent does.
- **`endpoint_url`** (`String`, NOT NULL): The A2A JSON-RPC URL (`/message/send`).
- **`card_url`** (`String`, UNIQUE): URL to the agent's hosted `/.well-known/agent.json`. One registry entry per card URL.
- **`trust_tier`** (`String`, NOT NULL, default `'public'`): Access tier required:
  - `public`: Accessible to all users including unauthenticated guests.
  - `authenticated`: Requires active OSU OIDC session.
  - `privileged`: Requires step-up MFA (e.g. Duo).
- **`required_role`** (`String`, NULL): Specific OSU role required (`student`, `staff`, `faculty`).
- **`skills`** (`JSON`): Extracted skills, tags, and sample queries for the orchestrator router.
- **`capabilities`** (`JSON`): Supported modes (streaming, audio, multimodal).
- **`is_active`** (`Boolean`, default `True`): Allows soft deactivation.
- **`is_featured`** (`Boolean`, default `False`): Curated agent highlight on the homepage.
- **`status`** (`String`, NOT NULL, no database default): Registry review status. `pending` (submitted, not routable), `approved` or `provisional` (routable), `revoked` (not routable). The registry creates new rows as `pending`; only an admin review changes it. The registry offers Chris only active public agents that are `approved` or `provisional` and have no required role. Chris uses the external A2A registry service for selection. See `agent-registry/README.md`.
- **`submitted_by`** (`String`, NULL): Email of the submitter; NULL for seeded agents.
- **`reviewed_by`** (`String`, NULL): Email of the admin who last reviewed the agent.
- **`reviewed_at`** (`BigInteger`, NULL): Epoch seconds of the last review.
- **`review_note`** (`Text`, NULL): Reviewer note, or an automatic flag raised when the card was submitted.
- **`created_at`** (`BigInteger`): Creation timestamp (epoch seconds).
- **`updated_at`** (`BigInteger`): Last card synchronization/update timestamp.

### 4.2 `users`
Represents verified OSU identities. Local passwords are removed entirely.
- **`id`** (`String`, PK): Local owner ID. The identity migration preserves existing IDs.
- **`email`** (`String`, NOT NULL): Profile email. Multiple identities can share it.
- **`entra_tenant_id` and `entra_object_id`** (`String`, NULL): Together identify one verified Entra account, with a unique index on the pair.
- **`dev_login_key`** (`String`, UNIQUE, NULL): Identifier used only by guarded local dev login.
- **`display_name`** (`String`): User's name from SSO token claims.
- **`role`** (`String`, default `'student'`): Role claim (`student`, `staff`, `faculty`, `admin`).
- **`kms_key_ref`** (`Text`, NULL): Key Management Service (KMS) key path for user envelope encryption.
- **`created_at`** (`BigInteger`): First login timestamp.
- **`last_login_at`** (`BigInteger`): Most recent session refresh timestamp.

### 4.3 `chats`
Represents conversation sessions started from the web app or embedded Floating Action Buttons (FAB).
- **`id`** (`String`, PK): UUIDv4 session identifier.
- **`user_id`** (`String`, FK -> `users.id`, NULL): NULL if started by an unauthenticated guest.
- **`guest_session_id`** (`String`, NULL): Ephemeral session token for guests; NULL for authenticated users.
- **`agent_id`** (`String`, NULL): ID of the current active agent as the agent registry names it (or NULL if routed via Chris). It is a plain indexed value with no foreign key, because `agents` belongs to the agent registry and the chat tables hold no reference into it. Revision `e6b2c4a9f815` removed the earlier constraint; PostgreSQL drops it in place, and SQLite rebuilds the table, which the migration refuses to do while SQLite foreign-key enforcement is on.
- **`title`** (`String`): Conversation title generated from the first prompt.
- **`source_domain`** (`String`, NULL): OSU domain where the chat originated (e.g. `library.oregonstate.edu`) for domain history isolation.
- **`session_type`** (`String`, NOT NULL): `'authenticated'`, `'guest'`, or `'a2a'`.
- **`is_pinned`** (`Boolean`, NOT NULL, default `False`): Whether an authenticated user pinned the chat in their sidebar.
- **`revision`** (`Integer`, NOT NULL, default `1`): Optimistic concurrency version incremented atomically when saving a follow-up turn.
- **`created_at`** (`BigInteger`): Session start epoch.
- **`updated_at`** (`BigInteger`): Timestamp of the last received message.
- **`expires_at`** (`BigInteger`, NULL): Legacy expiry timestamp; no new guest sessions are stored.

### 4.4 `messages`
Individual conversational turns replacing monolithic JSON arrays.
- **`id`** (`String`, PK): UUIDv4 message identifier.
- **`chat_id`** (`String`, FK -> `chats.id`, index): Links to the chat session.
- **`sender_type`** (`String`, NOT NULL): `'user'`, `'agent'`, or `'system'`.
- **`content`** (`Text`, NOT NULL): Message content (or base64 ciphertext if encrypted).
- **`encrypted_dek`** (`LargeBinary`, NULL): Data Encryption Key (DEK) wrapped by user KMS key. NULL if unencrypted.
- **`meta`** (`JSON`, NULL): Non-sensitive metadata (routing latency, token counts, error states).
- **`created_at`** (`BigInteger`, index): Epoch timestamp ensuring sequential ordering.

### 4.5 `tickets`
Support and bug feedback tracking.
- **`id`** (`String`, PK): UUIDv4.
- **`user_id`** (`String`, FK -> `users.id`, NULL): Optional link to submitter.
- **`name`** (`String`): Contact name.
- **`email`** (`String`): Contact email.
- **`issue_type`** (`String`): `'bug'`, `'feature_request'`, or `'general_feedback'`.
- **`description`** (`Text`): User explanation.
- **`info`** (`JSON`): Client telemetry (browser version, OS, current page).
- **`status`** (`String`, default `'new'`): `'new'`, `'in_progress'`, `'resolved'`, `'closed'`.
- **`created_at`** (`BigInteger`): Submission timestamp.
- **`resolved_at`** (`BigInteger`, NULL): Closure timestamp.

---

## 5. Security, Privacy & Retention Architecture

1. **Stateless guest chat, authenticated persistence:** Unauthenticated `/chat/message` requests use bounded request history and do not read or write `chats` or `messages`; guest identifiers and claimed `user_id` values cannot enable persistence. Verified signed-in users persist chats/messages under strict `chat.user_id == caller.id` ownership checks.
2. **Legacy data removal:** The database owner handles cleanup of existing
   `session_type = 'guest'` chats and their messages after the stateless guest chat app
   is deployed. The expiry maintenance endpoint has been removed.
3. **Retained columns:** Legacy guest/expiry columns (`guest_session_id`, `expires_at`)
   and reserved encryption columns (`kms_key_ref`, `encrypted_dek`) remain for migration
   compatibility; envelope encryption is not implemented yet.

---

## 6. Summary of Benefits: V1 vs. V2

| Dimension | Legacy OpenBeavs (v1) | OpenBeavs v2 (Target) |
| :--- | :--- | :--- |
| **Table Count** | **20+ tables** | **5 core tables** |
| **ORM Framework** | Dual: `Peewee` + `SQLAlchemy` | Pure modern `SQLAlchemy 2.0` |
| **Migrations** | Dual: `peewee_migrate` + `Alembic` | Standard `Alembic` only |
| **Agent Modeling** | Fragmented (`agent` & `registry_agent`) | Unified `agents` registry |
| **Chat Storage** | Monolithic JSON/ciphertext blob | Relational `messages` with foreign keys |
| **Message Storage** | Whole conversation JSON blob | Individual relational rows; API replies are not streamed |
| **Vector DB in Hub** | ChromaDB SQLite + PgVector | **Zero** (delegated to A2A agents) |
| **Authentication** | Local password auth + bcrypt bugs | Guest chat, and Microsoft Entra ID (OIDC) sign-in |
| **Container Footprint** | Heavy (multi-GB Open WebUI base) | Minimal lightweight FastAPI service |
| **Cloud Run Cold Start** | Legacy startup includes more initialization | Not benchmarked in this repository |

---

## 7. Implementation status

SQLAlchemy's synchronous engine, all five models, each owner's Alembic migrations,
and agent queries exist. Guest chat stores no conversations, while signed-in users
persist and manage conversations (`POST /chat/message`, `/chat/chats*`), and the Web UI
exposes minimal Sign in / Sign out controls alongside saved and pinned chats. Chat calls Chris over A2A;
Chris asks the configured registry, calls the selected expert, and falls back to
Gemini on error or no match. Chris's ADK sessions/tasks are in memory and do not
change these tables. Sign-in creates and updates user records. A2A service
authentication, role promotion, encryption, streaming, and a
scheduled cleanup service remain future work.
