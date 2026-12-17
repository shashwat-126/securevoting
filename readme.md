# SecureVote — Secure E-Voting Platform

A security-first online voting system with **encrypted, anonymous ballots**, **threshold key management**, **audited admin actions**, and **concurrency-safe one-person-one-vote enforcement**.

| | |
|---|---|
| **Backend (Render)** | https://securevoting.onrender.com/ |
| **Frontend (Firebase)** | https://evoting-76d.web.app/ |
| **Admin panel** | https://evoting-76d.web.app/admin.html |

---

## Highlights

- **0 duplicate votes** across 500 concurrent duplicate-submission attempts (50 voters × 10 simultaneous requests each).
- **500 / 500 votes decrypted and tallied correctly**, 0 decryption errors, using RSA-OAEP-SHA256 (4096-bit) encryption.
- **~360 votes/sec, p95 latency 83 ms** (450 votes, 25 concurrent clients) in a local benchmark.
- Private key is **split with Shamir's Secret Sharing (2-of-3)** and only rebuilt in memory after voting ends.
- **Anonymous ballots**: the `votes` table has no voter ID, and the audit log never stores the chosen candidate.

> Benchmarks were run locally (Node.js and PostgreSQL 16 in Docker on one machine) with the vote rate limiter raised for testing. See [Testing & benchmarks](#testing--benchmarks) to reproduce them.

---

## Features

### Voters
- Registration and login (bcrypt, 12 rounds; JWT)
- Cast one vote per election with an encrypted payload
- Live turnout percentage (no candidate-level results while voting is open)
- Duplicate-vote protection

### Admins
- Create elections with optional start and end times
- Add candidates and control the lifecycle: `pending → active → ended → results_published`
- Receive the 3 key shares once, at election creation
- Rebuild the key from any 2 shares, then decrypt and tally results
- View the audit log

### Automation
- A cron job runs every minute and automatically activates elections at `starts_at` and ends them at `ends_at`.

---

## Security Model

| Layer | What it does |
|---|---|
| **Vote encryption** | Each vote (the candidate ID) is encrypted with the election's RSA-4096 public key (OAEP, SHA-256) and stored as base64 ciphertext. |
| **Key splitting** | The private key (PEM) is split into 3 shares (Shamir's Secret Sharing, threshold 2). It is never written to the database as a whole. |
| **Key reconstruction** | Only allowed when the election is not active. The key lives in server memory and is cleared right after tallying. |
| **Ballot anonymity** | `votes` has no voter column. Eligibility (`has_voted`) is a separate table with no link to ciphertexts. |
| **Duplicate prevention** | A transaction with `SELECT … FOR UPDATE` on the eligibility row, plus a composite primary key `(voter_id, election_id)` as a second guard. |
| **Auth** | Separate JWT secrets for voters and admins. Tokens are re-checked against the database (deactivated accounts are rejected). |
| **Rate limiting** | Global (100 / 15 min), auth (10 / 15 min), and vote (3 / min) limiters. All are configurable by environment variable. |
| **HTTP hardening** | Helmet (CSP), strict CORS allow-list, request body limit, compression. |
| **Audit trail** | Registrations, logins, votes, election changes, key-share submission and result decryption are logged with actor, IP and user agent. Vote entries do not record the candidate. |

### Known limitations

These are documented so you know what the design does and does not protect against.

- **Key shares are also stored in the `elections` table** (`key_share_1..3`) so the admin can retrieve them. Anyone with full database access could rebuild the key. The split protects against a single compromised key-holder, not against full database compromise. Production hardening: hand the shares to separate key-holders at creation and stop persisting them.
- **The private key exists in server memory during decryption.** It is cleared after tallying, but a compromised server at that moment could expose it.
- **`RESULT_RELEASE_DELAY_MINUTES` is not enforced yet.** Results are decrypted when an admin triggers it. See the roadmap.
- **Vote rate limit is per IP.** Voters behind a shared IP (e.g. campus NAT) share the 3-per-minute budget.
- **Votes are stored as RSA ciphertext of the candidate ID**, which means there are no receipts and no individual verifiability yet.

---

## Architecture

```text
Frontend (Firebase Hosting, vanilla HTML/CSS/JS)
        │  HTTPS + JWT
        ▼
Backend API (Render — Node.js / Express)
        │  pg pool
        ▼
PostgreSQL (Neon)
```

```text
backend/
├── server.js                  # entrypoint, graceful shutdown
├── pm2.config.js              # cluster-mode config
├── nginx.conf                 # reverse-proxy example
├── database.sql               # full schema (tables, indexes, triggers)
├── scripts/migrate.js         # creates the initial admin account
├── src/
│   ├── app.js                 # middleware stack and routes
│   ├── config/                # db pool, winston logger
│   ├── controllers/           # auth, vote, admin
│   ├── middleware/            # auth, audit, rateLimiter, errorHandler
│   ├── routes/                # auth, vote, admin, health
│   └── services/              # cryptoService (RSA), shamirService, scheduler
├── tests/securevote-test.js   # race / load / tally benchmark script
└── frontend/                  # index.html (voters), admin.html (admins)
```

### Database tables
`admins`, `voters`, `elections`, `candidates`, `voter_eligibility`, `votes`, `election_results`, `audit_log`, `refresh_tokens` (reserved for future use).

---

## API Reference

Base path: `/api/v1`

### Auth
| Method | Path | Auth | Description |
|---|---|---|---|
| POST | `/auth/register` | — | Register a voter (`name`, `email`, `password` with 8+ chars, 1 uppercase, 1 digit) |
| POST | `/auth/login` | — | Voter login, returns JWT |
| POST | `/auth/admin/login` | — | Admin login, returns JWT |
| GET | `/auth/profile` | Voter | Current voter profile |

### Voting
| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/vote/elections` | — | List active / ended / published elections |
| GET | `/vote/elections/:electionId/candidates` | Voter | Candidates and whether this voter already voted |
| POST | `/vote/cast` | Voter | Cast a vote (`election_id`, `candidate_id`) |
| GET | `/vote/elections/:electionId/stats` | — | Turnout only (eligible, voted, percent) |

### Admin (all require admin JWT)
| Method | Path | Description |
|---|---|---|
| GET | `/admin/elections` | List elections |
| POST | `/admin/elections` | Create election (returns the 3 key shares once) |
| PATCH | `/admin/elections/:id/status` | Change status |
| POST | `/admin/elections/:id/candidates` | Add candidate |
| POST | `/admin/elections/:id/shares` | Submit ≥ 2 shares to rebuild the key (not while active) |
| GET | `/admin/elections/:id/results` | Decrypt, tally, store and publish results |
| GET | `/admin/audit` | Audit log |

### Health
`GET /health` returns service status, uptime and database latency.

---

## Local Development

### Prerequisites
Node.js 18+, and PostgreSQL 14+ (or Docker).

### 1. Install
```bash
git clone <repo-url>
cd securevoting/backend
npm install
```

### 2. Start PostgreSQL
Using Docker:
```bash
docker run --name voting-postgres \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=postgres123 \
  -e POSTGRES_DB=voting_db \
  -p 5432:5432 -d postgres:16
```

### 3. Configure `.env`
```env
NODE_ENV=development
PORT=3000
DATABASE_URL=postgresql://postgres:postgres123@localhost:5432/voting_db

# generate each with: openssl rand -hex 32
JWT_VOTER_SECRET=<random-64-hex>
JWT_ADMIN_SECRET=<different-random-64-hex>
JWT_EXPIRES_IN=8h

ADMIN_USERNAME=admin
ADMIN_EMAIL=admin@test.com
ADMIN_PASSWORD=<at-least-12-characters>

ALLOWED_ORIGINS=http://localhost:3000
```

Optional rate-limit settings (defaults in brackets):
`RATE_LIMIT_WINDOW_MS` [900000], `RATE_LIMIT_MAX_REQUESTS` [100], `AUTH_RATE_LIMIT_MAX` [10], `VOTE_RATE_LIMIT_MAX` [3].

### 4. Create the schema and admin
`migrate.js` only creates the admin account, so load the schema first:
```bash
# with Docker
docker exec -i voting-postgres psql -U postgres -d voting_db < database.sql
# or with a local psql
psql "$DATABASE_URL" -f database.sql

node scripts/migrate.js
```

### 5. Run
```bash
node server.js                 # simple
npm run dev                    # nodemon
npm run pm2:start              # cluster mode with PM2
```
Open `http://localhost:3000` (voters) and `http://localhost:3000/admin.html` (admin).

---

## Election Flow

1. Admin logs in and creates an election. The response contains the 3 key shares; **store each with a different key-holder**.
2. Admin adds candidates and starts the election (or sets `starts_at`).
3. Voters register, log in, and cast one encrypted vote each.
4. The election ends (manually or at `ends_at`).
5. Two key-holders submit their shares to `/admin/elections/:id/shares`.
6. Admin calls `/admin/elections/:id/results`: votes are decrypted, tallied, stored, and the election becomes `results_published`. The key is wiped from memory.

---

## Testing & Benchmarks

`tests/securevote-test.js` seeds an election and voters, then runs three checks. It needs the server running and uses only the packages already in `package.json`.

For testing, raise the rate limits in `.env`:
```env
RATE_LIMIT_MAX_REQUESTS=1000000
AUTH_RATE_LIMIT_MAX=1000000
VOTE_RATE_LIMIT_MAX=1000000
```

Run:
```bash
node server.js                                 # terminal 1
node tests/securevote-test.js all              # terminal 2
```
Or step by step: `setup 500`, `race 50 10`, `load 25`, `tally`.

| Test | What it proves | Result (local) |
|---|---|---|
| **race** | N voters each send D simultaneous votes; exactly one per voter must succeed | 500 requests: 50 accepted, 450 rejected (409), **0 duplicates**, `votes` rows = voters marked as voted |
| **load** | Latency and throughput of `POST /vote/cast` | 450 votes at 25 concurrent: **~360 req/s**, p50 69 ms, p95 83 ms, p99 94 ms, 100% success |
| **tally** | Encryption + key-splitting round trip | **500/500 decrypted**, 0 errors, per-candidate counts match exactly; 2 shares accepted, 1 share rejected (422); ~4.5 ms per vote |

To verify rate limiting, restore `VOTE_RATE_LIMIT_MAX=3` and run `race`; you should see mostly `429` responses.

---

## Production Deployment

### Backend (Render)
- Root directory: `backend`
- Build: `npm install`
- Start: `node server.js`

```env
NODE_ENV=production
PORT=10000
DATABASE_URL=<neon-connection-string>
JWT_VOTER_SECRET=<random-64-hex>
JWT_ADMIN_SECRET=<different-random-64-hex>
ALLOWED_ORIGINS=https://evoting-76d.web.app
```

### Frontend (Firebase)
```bash
cd backend/frontend
firebase deploy
```

### Admin bootstrap
```bash
NODE_ENV=production node scripts/migrate.js
```
Then remove `ADMIN_PASSWORD` from the environment.

### Security checklist
- Never commit `.env` files (already in `.gitignore`).
- Use new secrets for every environment; never reuse local ones.
- HTTPS is terminated by Render and Firebase.
- Rotate the admin password after first login.

---

## Roadmap

- [x] Enforce the delayed result release (`RESULT_RELEASE_DELAY_MINUTES`) and add a public results endpoint
- [x] Stop persisting key shares; hand them off once at creation
- [x] HTTP-only cookie authentication and refresh tokens (table already exists)
- [x] Verifiable receipts so voters can confirm their vote was counted
- [x] Automated CI (run the race / load / tally suite on each push)
- [x] Dockerized deployment and a monitoring dashboard
- [x] Multi-region deployment

---

## Tech Stack

**Backend:** Node.js, Express, PostgreSQL (`pg`), JWT, bcrypt, Helmet, express-rate-limit, express-validator, node-cron, winston, `secrets.js-grempe`
**Crypto:** Node `crypto` (RSA-OAEP-SHA256, 4096-bit), Shamir's Secret Sharing (2-of-3)
**Frontend:** HTML, CSS, vanilla JavaScript
**Infra:** Render, Firebase Hosting, Neon PostgreSQL, PM2 (cluster mode), Docker (local DB)

---

## Author

Shashwat