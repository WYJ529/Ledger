# Ledger

Ledger is a full-stack **personal finance and group expense-splitting** Android application with an offline-first local ledger, AI receipt scanning, and real-time collaborative itemized bill splitting ("Let's Go Dutch").

## Features

- **Offline-First Personal Ledger**: Track income and expenses without an account using local SQLite storage, multi-currency FX conversion (ECB via Frankfurter), CSV import, duplicate candidate review, and 3-slot versioned cloud backup/restore.
- **Expense Groups & Flexible Splitting**: Create groups, share deep-linked invitations (`ledger://` and HTTPS App Links), and split bills equally, by percentage, with per-member adjustments, or by custom/meal tax-and-tip breakdowns. Share personal bills into groups or import your group share back into your personal ledger.
- **Let's Go Dutch (Real-Time Itemized Splitting)**: Scan or enter an itemized receipt with tax and tip; group members claim individual items live over Socket.IO, see proportional shares update in real time, and finalize the receipt into a saved group expense.
- **AI Receipt & Statement Import**: Upload receipt photos or PDF statements for server-side structured extraction via OpenAI, with review before saving.
- **Multilingual UI**: Full English, French, Simplified Chinese, and Traditional Chinese localization.

## Engineering Highlights

- **Exact `BigInt` Money & Split Engine**: All amounts use minor-unit integers (`money.ts`, `splitting.ts`) with deterministic largest-remainder distribution and server-authoritative validation.
- **Atomic Real-Time Claiming**: Competing item claims resolve via conditional MongoDB updates (`409` on contention) and broadcast live snapshots over authenticated Socket.IO rooms (`/dutch`).
- **Security-First Auth**: `scrypt` password hashing, Google OAuth ID token verification, SHA-256 hashed bearer sessions with versioned revocation, per-IP rate limiting, and an automated router-stack access-control test suite.
- **High Test Coverage & Static Analysis**: 30 backend Jest suites (**99.6% line coverage**, 0 ESLint errors) + Kotlin JVM unit tests, Compose UI tests, and full-stack Android E2E tests (0 Detekt code smells).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for system diagrams, data models, and design decisions.

## Tech Stack

| Layer | Technologies |
|---|---|
| **Android App** | Kotlin, Jetpack Compose (Material 3), SQLite, Socket.IO client, Credential Manager (Google Sign-In) |
| **Backend API** | Node.js 22, TypeScript 5.9, Express 5, Mongoose 9, Socket.IO 4.8 |
| **Database & Infra** | MongoDB 7, Docker Compose, Caddy (HTTPS reverse proxy), GitHub Actions |
| **External APIs** | OpenAI Responses API (optional receipt/PDF OCR), Frankfurter (ECB FX rates) |
| **Testing & Quality** | Jest, `mongodb-memory-server`, Supertest, JUnit, Compose UI Test, ESLint, Detekt |

## Quick Start

### Prerequisites
- Docker & Docker Compose v2.24+
- Node.js 22+
- Android Studio / JDK 17 + Android SDK (for the Android app)

### 1. Run the Backend

```bash
cp backend/.env.example backend/.env
# Optional: set GOOGLE_CLIENT_ID and OPENAI_API_KEY in backend/.env
node scripts/dev.mjs backend
```

This builds and starts MongoDB + the Express API via Docker Compose and waits until `http://localhost:3000/health` responds. Stop with `docker compose down`.

### 2. Run the Android App

```bash
cp frontend/local.properties.example frontend/local.properties
# Set sdk.dir (and optionally API_BASE_URL; defaults to http://10.0.2.2:3000 for emulator)
node scripts/dev.mjs android
```

Or open `frontend/` directly in Android Studio and run the `app` configuration.

## Running Tests & Quality Checks

```bash
# Backend: full Jest suite (API, fault injection, unit, NFR) with coverage
node scripts/dev.mjs test:backend

# Backend: targeted suites
node scripts/dev.mjs test:backend api
node scripts/dev.mjs test:backend unit
node scripts/dev.mjs test:backend nfr

# Backend: typecheck, lint, and build
cd backend && npm run typecheck && npm run lint && npm run build

# Android: JVM unit tests
node scripts/dev.mjs test:android unit

# Android: instrumented UI / integration / full-stack E2E tests (requires running emulator)
node scripts/dev.mjs test:android ui
node scripts/dev.mjs test:android integration
node scripts/dev.mjs test:android e2e
```
