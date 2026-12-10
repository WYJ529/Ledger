# Backend Non-Functional Tests

- `realTimeResponsiveness.test.ts`: verifies real-time Let's Go Dutch claim propagation latency over Socket.IO.
- `accessControl.test.ts`: inspects the Express route table and verifies every protected endpoint rejects unauthenticated, expired, and revoked sessions.

Run with `node scripts/dev.mjs test:backend nfr` (or `npm run test:nfr` inside `backend/`).
