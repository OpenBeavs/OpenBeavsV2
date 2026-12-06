# Application Services

The Chat System's conventional server code, with no LLM. Whatever must come out exactly right on every request lives here.

- **Turn handling and conversation storage.** For guest requests, bound the history the browser sends, hand the message and the history to the Conversation Agent, and return the reply without saving transcripts. For verified signed-in users, store each turn (`chats`, `messages`) with its routing metadata, load bounded prior turns from storage on continued chats (`chat_id`), and serve `/chat/chats*` to list, load, rename, pin, and delete owned conversations. Every channel (website, Teams, voice) passes through this one path.
- **Sign-in and sessions.** OSU single sign-on through Microsoft Entra ID. Application Services verifies the ID token Microsoft returns, accepts only Oregon State accounts, creates or updates the person's user record, issues a signed session token (presented as a bearer token or `openbeavs_token` HttpOnly cookie, including from `POST /auth/dev/login` when local dev bypass is active), and clears cookies on `POST /auth/logout`. A second Microsoft sign-in with Duo multi-factor authentication raises the session to the privileged tier for 30 minutes. The session is the only source of who is asking: identity claimed in a request body is ignored. A development login (`AUTH_BYPASS_DEV=true`) stands in for Microsoft in local testing and is refused on Cloud Run or with a non-local database, as are missing or placeholder `AUTH_SECRET_KEY` values.
- **Later: settings and expanded account UI.**

Its tables live in the `chat_system` schema, created by `migrations/`.

Moved here from the dev branch: `backend/app/chat/`, `backend/app/main.py`, `backend/app/auth/`, the user, chat, message, and ticket models, its own copy of `config.py`, `db/`, and `history.py`, its migrations and tests, and the chat API's documentation, which follows.

It is its own Python package, `application_services`, in this folder, with its own environment, lock file, database, and migrations. Its tests run in that environment, and one of them checks that neither the Conversation Agent nor the Agent Registry can be imported there. The service is `application_services.main:app`, on port 8010 under the launcher.

## Frontend API

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/health` | Returns `{"status":"ok","app":"OpenBeavs v2"}`; does not check dependencies. |
| POST | `/chat/message` | Call Chris over A2A: stateless for guests (`chat_id: null`), persisted for signed-in callers (`chat_id` returned). |
| GET | `/chat/chats` | List the signed-in user's saved conversations (pinned first, then recently updated); 401 when unauthenticated. |
| POST | `/chat/chats/import` | Save completed guest chats after the sign-in that started their transfer. Returns `chat_ids`, a map from browser references to saved chat IDs. |
| GET | `/chat/chats/{chat_id}` | Load an owned conversation and its chronological messages with routing attribution; 401/404 otherwise. |
| PATCH | `/chat/chats/{chat_id}` | Rename (`title`) and/or pin (`is_pinned`) an owned conversation; 401/404 otherwise. |
| DELETE | `/chat/chats/{chat_id}` | Delete an owned conversation (cascades to messages) and return 204; 401/404 otherwise. |

The former `/chris/message` path has been replaced by `/chat/message`; no
compatibility alias is registered. The agent directory (`/chat/agents`, earlier
`/chris/agents`) has been removed: the chat API reads no registry data, and listing
registered agents is the registry's own API (`GET /registry/agents`).

### `POST /chat/message`

```json
{
  "message": "What majors does OSU offer?",
  "history": [{"role":"user","content":"Earlier question"}],
  "chat_id": null,
  "source_domain": "library.oregonstate.edu"
}
```

A response has this shape:

```json
{
  "response": "The answer is 42.",
  "chat_id": null,
  "routed_to": "math-expert",
  "agent_name": "Math Expert",
  "routing_confidence": null,
  "routing_reason": null,
  "routing": {
    "status": "selected",
    "agent": {"id": "math-expert", "name": "Math Expert", "description": "..."},
    "confidence": null,
    "reason": null
  }
}
```

`routing` retains successful expert metadata with `status: "selected"`.
The schema accepts legacy `no_match` replies from older Chris instances. Endpoints are never sent to the
browser. There is no error field. The UI renders `response` in a normal bubble and
shows “Answered by” with `agent_name` for expert replies. `routing` is null for Gemini answers. The older
flat fields mirror a selected result and are null otherwise.

- **Unauthenticated (guest) calls:** `chat_id` is always null, and no conversation history, routing metadata, or guest identifier is saved to the DB. Legacy `chat_id`, `guest_session_id`, and `user_id` request fields are ignored, including IDs belonging to real users. History comes only from the request, bounded before forwarding to Chris.
- **Authenticated calls:** When a valid session token is present, a new turn creates a `chats` row (`session_type = 'authenticated'`) and saves both the user and assistant `messages` rows (including routing metadata), returning the saved `chat_id`. Passing an owned `chat_id` reloads bounded prior turns from the database instead of trusting client `history`, and rejects unowned or legacy guest IDs with 404.

Omit the current message from `history`, because it is supplied separately. The
`message` field accepts up to 1,000 Unicode code points for guests and signed-in callers.

Errors: 400 for blank message text, 404 for unknown or unowned `chat_id` (authenticated calls), 409 when an overlapping turn advances the chat's revision before the reply is saved, 422 for invalid request bodies, 500 for chat-to-Chris configuration errors, and 503 when Chris cannot produce a completed A2A reply or saving fails. Failed turns are never persisted or added to history. Database read sessions close before calling Chris so connections are not held while awaiting a reply.

The database owner handles deletion of existing guest chats and their messages
separately. The former `DELETE /chat/chats/expired` endpoint is removed.

### `POST /chat/chats/import`

Submit JSON with a `chats` array. Each entry contains `ref`, `pinned`, and ordered
`messages` with `role` and `content`. A renamed guest chat can also include its
custom `title`. Without one, Application Services derives the title from the
first message. Imports and saved-chat PATCH requests both trim and collapse
title whitespace and reject blank titles, null characters, and normalized
titles longer than 255 Unicode characters. Expert replies may include the optional
`guest_attribution` receipt from `POST /chat/message`. The limit is 1 MiB, up to 50 chats and 200
messages per chat. Application Services checks the exact `FRONTEND_ORIGIN`, the
OpenBeavs session cookie, and `X-Guest-Transfer-Proof` against the sign-in's
15-minute transfer grant. It assigns the owner, title, and row IDs, and saves the
whole batch and its receipt in one transaction. A retry with the same grant and
payload returns the same IDs. A changed payload returns 409. Imported messages
retain their `imported_from_guest` metadata. Application Services keeps an expert
badge only when its signed receipt matches the exact guest question and answer.

When deploying the API and Web UI separately, deploy Application Services first
so it can accept imports with custom titles.

### Sign-in routes

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/auth/authorize` | Returns the Microsoft sign-in URL and a state token, and sets the state cookie. |
| POST | `/auth/authorize` | Same-origin sign-in preparation. Adds `X-Guest-Transfer-Challenge` to the signed state. |
| GET | `/auth/login` | Redirects to Microsoft's sign-in page; 503 when Microsoft sign-in is not configured. |
| GET | `/auth/callback`, `/oauth/microsoft/callback` | Verifies the signed-in Entra identity and sets the HttpOnly session cookie. A guest transfer returns to the home page in the same tab. |
| GET | `/auth/me` | The signed-in person's profile and tier, plus the active transfer challenge for a cookie session. Returns 401 without a session. |
| POST | `/auth/logout` | Clears `openbeavs_token` and `dev_user_email` session cookies. |
| POST | `/auth/step-up/initiate` | Starts the Duo step-up sign-in; 401 without a session. |
| GET | `/auth/step-up/callback` | Microsoft's redirect after step-up; issues a privileged session token for 30 minutes. |
| POST | `/auth/dev/login`, `/auth/dev/elevate` | Development login and elevation; 403 unless `AUTH_BYPASS_DEV=true` in a local environment. |

The Microsoft settings (`MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`,
`MICROSOFT_CLIENT_TENANT_ID`, `MICROSOFT_REDIRECT_URI`), `AUTH_SECRET_KEY`, and
`FRONTEND_ORIGIN` are read from the environment or the `.env` at the repository root.
The service refuses to start on Cloud Run (`K_SERVICE`/`K_REVISION`/`K_CONFIGURATION`) or
with a non-local `DATABASE_URL` when `AUTH_BYPASS_DEV=true` or when `AUTH_SECRET_KEY` is
missing, shorter than 32 bytes, or set to a known placeholder.
Configure `MICROSOFT_CLIENT_TENANT_ID` with the tenant GUID and make the Web UI's
browser origin match `FRONTEND_ORIGIN` (or the origin of `MICROSOFT_REDIRECT_URI`
when `FRONTEND_ORIGIN` is unset). Entra sign-in, bearer ID tokens, and step-up
use verified tenant and object IDs. Email is profile data. Development accounts
have their own bindings and require local dev bypass.

## Layout

```text
application_services/main.py          the FastAPI app: routers, CORS, /health
application_services/chat/router.py   frontend REST routes
application_services/chat/schemas.py  frontend request/response models
application_services/chat/service.py  transient history, response assembly
application_services/chat/a2a_client.py  SDK client adapter that calls Chris
application_services/auth/            sign-in, session tokens, and route guards
application_services/models/          users, chats, messages, tickets
application_services/database/        engine, sessions, and init_db
application_services/config.py        the settings it reads, from the environment or .env
application_services/history.py       the bound on the question and the history it sends Chris
migrations/                           the chat_system schema's migrations
tests/                                its tests, run in this folder's environment
```

## Database

The chat system's tables, and only those, are created by its own migrations in
`migrations/`. Run them from this folder with `DATABASE_URL` set:
`uv run alembic upgrade head`. Under PostgreSQL, connect as the `chat_system` login from
`shared-resources/postgres/owners.sql`; its `search_path` puts the tables, and Alembic's
`alembic_version` table, in the `chat_system` schema.

The first revision, `34fddc6e996d`, creates `users`, `chats`, `messages`, and
`tickets`. Revision `8c4e1b9a2f10` adds `chats.is_pinned` (default `false`), and
revision `9d1a2c3e4f50` adds `chats.revision` (default `1`) for optimistic concurrency. `chats.agent_id`
holds the id the Agent Registry gave an agent, as plain text with no foreign key, because the
agents table belongs to the registry.
Revision `a862a0f5172c` adds the identity bindings. Revision `7bf5c8e2d013`
adds `guest_chat_imports` in the same schema. New imports prune expired receipts.

`DATABASE_URL` selects the database. The default, `sqlite:///./openbeavs.db`, is a file
in the folder the service starts in: `chat-system/application-services/openbeavs.db`
locally.

### Link existing saved-chat owners to Entra

Stop the old Application Services processes and back up the chat database.
Apply `uv run alembic upgrade head` before serving sign-in with the new code.
The migration preserves local owner IDs and chats. Earlier session tokens are
rejected, so users must sign in again.

Have a maintainer prepare a private JSON array of reviewed `user_id`, `tid`,
and `oid` mappings using historical identity evidence. A current email or ONID
match is insufficient. From the Application Services folder, with the database
and tenant settings for that installation, run:

```zsh
uv run python -m application_services.auth.bind_legacy_users /path/to/reviewed-bindings.json
uv run python -m application_services.auth.bind_legacy_users /path/to/reviewed-bindings.json --apply
```

The first command validates the entire mapping and reports the count. The second
applies it in one transaction. Unknown IDs, wrong tenants, duplicate entries,
development rows, and conflicting bindings are rejected. Keep unresolved rows
unbound. Their existing chats remain inaccessible through sign-in, and unmapped
Entra accounts start with fresh history. Resolve ownership before reopening
sign-in where possible because the tool refuses to merge an identity already
provisioned under another local ID. Keep the mapping outside version control.

### A database built by the earlier, shared migrations

Until the Chat System had a package of its own, its tables were created by the shared
migrations in `backend/alembic/`, which also created the registry's `agents` table and
kept one `alembic_version` row for both. At that history's head, `e6b2c4a9f815`, the
four tables are exactly the ones `34fddc6e996d` creates. Such a database adopts this
history without changing a row. How depends on where the earlier migrations left the
tables.

**SQLite** holds both owners' tables in one file. Each owner takes a copy of the file and
removes the other owner's tables from its copy. For the chat system's copy:

1. Keep the original file as the backup, and work on the copy.
2. Check read-only that `SELECT version_num FROM alembic_version;` returns
   `e6b2c4a9f815`. If it returns an earlier revision, bring it to that head with the
   shared migrations, which this tree no longer holds. Find the commit that removed
   them with `git log -1 --format=%H --diff-filter=D -- backend/alembic.ini`, check out
   its parent in a separate folder (`git worktree add <folder> <commit>^`), and from
   that checkout's `backend/`, with `DATABASE_URL` pointing at the database, run
   `uv sync --locked` and `uv run alembic upgrade head`.
3. From `chat-system/application-services/`, with the same `DATABASE_URL`, record this
   history's revision: `uv run alembic stamp --purge 34fddc6e996d`. `--purge` replaces
   the old history's version row, which this history does not know. Do this only on
   the chat system's own copy. The registry adopts a copy of its own (see the
   [Agent Registry's README](../../agent-registry/README.md#a-database-built-by-the-earlier-shared-migrations)).
4. Remove the registry's table from the chat system's copy: `DROP TABLE agents;`. No
   chat table refers to it.
5. Run `uv run alembic upgrade head` to apply newer revisions (such as `8c4e1b9a2f10`), then verify: `uv run alembic current` prints `8c4e1b9a2f10 (head)`, `uv run alembic check`
   reports no new upgrade operations, and `SELECT count(*) FROM users;` (and the same
   for `chats`, `messages`, and `tickets`) returns what it did before.

**PostgreSQL** holds both owners' tables in the schema `public`, and
`shared-resources/postgres/owners.sql` confines the `chat_system` login to the schema
`chat_system`. Signed in as `chat_system`, the steps above find none of the four tables.
So the tables move into their owners' schemas first, both owners' in one transaction,
with the services stopped from before `owners.sql` is applied until the move is verified.
[`shared-resources/postgres/README.md`](../../shared-resources/postgres/README.md#a-database-built-by-the-earlier-shared-migrations)
has the whole procedure: when to stop the services, the statements that move the tables,
and the login that runs each. The chat system's part of it is step 3's command and step
5's checks above, run from this folder with `DATABASE_URL` signing in as `chat_system`.
Step 4 has no counterpart there: the move leaves the registry's table in the registry's
schema, where the `chat_system` login cannot reach it.

Locally, a `backend/openbeavs.db` built before the move holds both owners' tables in one
file. Nothing reads it any longer. Application Services stores no conversations, so that
file holds at most the user records sign-in created, and a fresh database (below) is the
simple course. To keep its rows, copy it once for each owner and adopt each copy: from
the repository root, `cp backend/openbeavs.db chat-system/application-services/openbeavs.db`,
then steps 2 to 5 from this folder with `DATABASE_URL='sqlite:///./openbeavs.db'`; and
`cp backend/openbeavs.db agent-registry/openbeavs.db`, then the registry's steps. Then
delete `backend/openbeavs.db`.

## Run and test locally

Use the [root README](../../README.md#install) for dependencies, private
configuration, and launching all four services. Application Services has its own
environment and its own database. Set them up from this folder:

```zsh
uv sync --locked --python 3.12
export DATABASE_URL='sqlite:///./openbeavs.db'
uv run alembic upgrade head
```

On Windows:

```powershell
py -3.12 -m venv .venv
# --group needs pip 25.1 or later.
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -e . --group dev
$env:DATABASE_URL = 'sqlite:///./openbeavs.db'
.\.venv\Scripts\python.exe -m alembic upgrade head
```

This creates `chat-system/application-services/openbeavs.db`. To start only
Application Services, run from this folder after database setup:

```zsh
uv run uvicorn application_services.main:app --host 127.0.0.1 --port 8010
```

It answers chat only when Chris and the registry are running too; the launcher starts
all four. Its API documentation is at `http://127.0.0.1:8010/docs`.

From this folder, in a separate terminal so test settings do not affect servers:

```zsh
uv sync --locked
PYTHON_DOTENV_DISABLED=1 DATABASE_URL='sqlite:///:memory:' uv run ruff check .
PYTHON_DOTENV_DISABLED=1 DATABASE_URL='sqlite:///:memory:' uv run pytest
```

The tests cover the chat API's stateless turn handling, its A2A client and routing
validation, sign-in, the models, and the migrations, with no Gemini key. To run them
against PostgreSQL, set `TEST_CHAT_SYSTEM_DATABASE_URL` as
[the shared PostgreSQL server](../../shared-resources/postgres/README.md#test-against-it)
describes. The tests that run Application Services together with Chris and the
registry are in `tests/end-to-end/` at the repository root.
