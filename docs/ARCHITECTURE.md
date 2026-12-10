# Ledger Architecture

Ledger is split into an offline-first Android client (Kotlin + Jetpack Compose + SQLite) and a TypeScript/Express 5 API server backed by MongoDB and Socket.IO.

## System Topology

```mermaid
flowchart LR
    subgraph Android["Android Client (Kotlin / Jetpack Compose)"]
        UI["Compose Screens<br/>Expenses · Groups · Me"]
        LocalDB["Local SQLite<br/>(Personal Ledger & FX Cache)"]
        Http["HttpTransport / API Clients"]
        WS["Socket.IO Client (/dutch)"]
    end

    subgraph Backend["Backend Service (Express 5 / Node 22)"]
        Auth["Auth & Sessions<br/>(scrypt · Google OAuth · Bearer SHA-256)"]
        Groups["Groups & Expenses API<br/>(BigInt Exact Splits · Optimistic Locking)"]
        Dutch["Let's Go Dutch API & Socket.IO Hub"]
        Cloud["Cloud Save Slots API (3 Versioned Slots)"]
        LedgerSvc["Receipt Extraction & FX Proxy"]
    end

    subgraph Storage["Data & External Services"]
        Mongo[("MongoDB 7")]
        OpenAI["OpenAI Responses API<br/>(Receipt / Statement OCR)"]
        FX["Frankfurter ECB FX API"]
    end

    UI --> LocalDB
    UI --> Http
    UI --> WS
    Http -->|HTTPS JSON| Auth & Groups & Dutch & Cloud & LedgerSvc
    WS -->|WebSocket| Dutch
    Auth & Groups & Dutch & Cloud --> Mongo
    LedgerSvc --> OpenAI & FX
```

## Core Engineering Decisions

### 1. Exact Monetary & Split Arithmetic (`BigInt`)
- All monetary values are stored and calculated in **minor units** (e.g., cents for CAD/USD, whole yen for JPY/KRW) — floating-point types are never used for balances or shares.
- `backend/src/money.ts` and `backend/src/splitting.ts` implement deterministic largest-remainder allocation for equal, percentage, adjusted, itemized, and meal-with-tax/tip splits using `BigInt` intermediate arithmetic.
- Group bill submissions are **server-authoritative**: the backend validates currencies, member rosters, and share totals before persisting, rejecting mismatched totals or invalid splits with `400`.

### 2. Offline-First Personal Ledger + Cloud Save Slots
- Personal expenses work completely offline without signing in, stored in local SQLite (`LedgerDatabase.kt` / `LedgerRepository.kt`) with built-in CSV import, duplicate candidate detection, and cached FX rates.
- Signed-in users can back up and restore their personal ledger across **3 named cloud save slots** (`PUT`/`PATCH`/`DELETE /api/ledger-saves/:slot`) protected by revision-based optimistic concurrency control (`409` on stale overwrites).
- Personal expenses can be shared into a group (`POST /api/groups/:groupId/shared-entries`) and group shares can be imported back into a member's personal ledger with server-tracked `importedBy` deduplication.

### 3. Real-Time Itemized Splitting ("Let's Go Dutch")

```mermaid
sequenceDiagram
    participant Owner as Owner App
    participant API as Express API + MongoDB
    participant Hub as Socket.IO (/dutch)
    participant Peer as Member App

    Owner->>API: POST /api/groups/:id/split-sessions (items, tax, tip)
    API->>Hub: publish split-session snapshot
    Hub-->>Peer: splitSession event (live open receipt)

    Peer->>API: POST /api/split-sessions/:id/claims (unitId, claim)
    Note over API: Atomic MongoDB update (only if unclaimed)
    API->>Hub: publish updated snapshot
    Hub-->>Owner: splitSession event (live claim & share totals)

    Owner->>API: POST /api/split-sessions/:id/finalize
    Note over API: Atomic BigInt tax/tip allocation -> ExpenseModel
    API->>Hub: publish finalized session + groupChanged
    Hub-->>Peer: splitSession finalized
```

- Item claims and unclaims execute as **single atomic conditional MongoDB updates** (`SplitSessionModel.findOneAndUpdate`), ensuring two competing claims on the same item yield exactly one `200` winner and one `409` conflict.
- Finalization atomically marks the session finalized and inserts the resulting `ExpenseModel` with proportional `BigInt` tax/tip allocation across claimed items.
- Socket.IO (`/dutch` namespace) authenticates with the caller's session token, enforces active group membership, disconnects revoked sessions/removed members, and pushes snapshots in real time; clients reload the authoritative HTTP snapshot on reconnect.

### 4. Security & Access Control
- **Passwords**: `scrypt` per-user salted hashes (`password.ts`) with constant-time comparison and per-IP rate limiting on auth routes.
- **Sessions**: 256-bit random bearer tokens stored exclusively as SHA-256 hashes (`SessionModel`) with expiry and `sessionVersion` invalidation on password changes.
- **Google OAuth**: ID tokens are verified server-side via `google-auth-library` against the configured Web OAuth client ID; linking/credential edits require explicit re-authentication.
- **Automated Route Guard Audit**: `backend/tests/nfr/accessControl.test.ts` introspects the Express router stack and verifies every protected endpoint rejects missing, malformed, expired, and logged-out tokens.

### 5. AI Receipt Extraction & Historical FX
- `backend/src/ledger/` proxies receipt/statement image & PDF uploads to the OpenAI Responses API (keeping `OPENAI_API_KEY` strictly server-side), enforcing MIME validation, payload size bounds, and structured candidate normalization.
- Currency conversions query the Frankfurter (ECB) API with server-side caching (`frankfurterFxProvider.ts`) and fallback metadata for offline/cached entries.

## Data Model (MongoDB)

| Collection | Responsibility |
|---|---|
| `users` | Account identity (`username`, optional `email`, `googleId`, `passwordHash`, `displayName`, bounded JPEG `avatarDataUrl`, `sessionVersion`) |
| `sessions` | Hashed bearer tokens (`tokenHash`, `userId`, `sessionVersion`, TTL `expiresAt`) |
| `groups` | Active expense groups (`name`, `currency`, `ownerId`, `memberIds`, soft-delete `deletedAt`, idempotent `createRequestId`) |
| `groupinvitations` | Hashed 7-day invitation links (`tokenHash`, `groupId`, `inviterId`, `expiresAt`) |
| `expenses` | Group bills (`amountCents`, `splitMode`, `shares`, `importedBy`, revision `__v`, optional `personalEntry` / `splitSessionId`) |
| `splitsessions` | Active & finalized Let's Go Dutch itemized receipts (`units[]` with `ownerId`, `taxCents`, `tipCents`, `version`, `sequence`) |
| `ledgersaves` | Per-user cloud backup slots (`userId`, `slot` 1–3, `revision`, `name`, `records[]`) |

## Project Layout

```text
├── backend/
│   ├── src/                 # Express 5 app, auth, groups, Dutch split, cloud saves, ledger/AI/FX
│   └── tests/
│       ├── api/             # Real MongoDB + fault-injection endpoint & Socket.IO tests
│       ├── unit/            # Domain & BigInt splitting unit tests
│       ├── nfr/             # Route access-control & real-time latency tests
│       └── helpers/         # Isolated MongoMemoryServer & Socket.IO test fixtures
├── frontend/
│   └── app/src/
│       ├── main/java/.../   # Jetpack Compose UI, SQLite ledger, HTTP/Socket clients, 3-language L10n
│       ├── test/            # JVM unit tests (splitting, cloud saves, validation, L10n)
│       └── androidTest/     # Compose UI, integration, and full-stack E2E tests
├── scripts/
│   ├── dev.mjs              # Cross-platform local runner (backend, Android, test suites)
│   ├── lint-backend.mjs     # Strict ESLint + security rule runner
│   ├── check-backend.mjs    # Live API smoke probe
│   └── deploy/              # GCP VM provisioning, Caddy HTTPS reverse proxy, deployment smoke tests
└── docs/
    └── ARCHITECTURE.md
```
