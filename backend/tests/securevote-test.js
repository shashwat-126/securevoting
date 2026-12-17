/**
 * securevote-test.js  —  put this in securevoting-main/backend/tests/
 *
 * Usage (server must be running; see run steps):
 *   node tests/securevote-test.js setup  [voters=500]
 *   node tests/securevote-test.js race   [voters=50] [dupAttempts=10]
 *   node tests/securevote-test.js load   [concurrency=25]
 *   node tests/securevote-test.js tally
 *   node tests/securevote-test.js all
 *
 * Uses only packages already in backend/package.json
 * (pg, jsonwebtoken, bcrypt, dotenv) + Node 18+ built-in fetch.
 */
const path = require("path");
const fs = require("fs");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const { Pool } = require("pg");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcrypt");

const BASE = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
const FIX = path.join(__dirname, "fixtures.json");
const STATE = path.join(__dirname, "state.json");

const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        host: process.env.DB_HOST || "localhost",
        port: +(process.env.DB_PORT || 5432),
        database: process.env.DB_NAME || "voting_db",
        user: process.env.DB_USER || "postgres",
        password: process.env.DB_PASSWORD,
      }
);

// ── helpers ────────────────────────────────────────────────────
async function api(method, url, token, body) {
  const t0 = performance.now();
  const res = await fetch(BASE + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ms = performance.now() - t0;
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json, ms };
}

const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0;
};
const load = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : d);
const save = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2));

// ── 1. setup: election + candidates + seeded voters ───────────
async function setup(N = 500) {
  const login = await api("POST", "/api/v1/auth/admin/login", null, {
    username: process.env.ADMIN_USERNAME || "admin",
    password: process.env.ADMIN_PASSWORD,
  });
  if (login.status !== 200) throw new Error("Admin login failed: " + JSON.stringify(login.json));
  const adminToken = login.json.data.token;

  const el = await api("POST", "/api/v1/admin/elections", adminToken, {
    title: "Load test " + new Date().toISOString(),
  });
  const electionId = el.json.data.election.id;
  const keyShares = el.json.data.keyShares;

  const candidates = [];
  for (const [i, name] of ["Alice", "Bob", "Carol"].entries()) {
    const c = await api("POST", `/api/v1/admin/elections/${electionId}/candidates`, adminToken, {
      name, party: "Test", position: i,
    });
    candidates.push(c.json.data.id);
  }

  await api("PATCH", `/api/v1/admin/elections/${electionId}/status`, adminToken, { status: "active" });

  // Seed voters straight into the DB (cheap bcrypt) so we don't hit the auth rate limiter.
  const hash = await bcrypt.hash("Test@1234", 4);
  const tag = Date.now();
  const voters = [];
  for (let i = 0; i < N; i++) {
    const { rows } = await pool.query(
      `INSERT INTO voters (name, email, password) VALUES ($1,$2,$3) RETURNING id`,
      [`LT ${i}`, `lt_${tag}_${i}@test.local`, hash]
    );
    const token = jwt.sign({ id: rows[0].id, role: "voter" }, process.env.JWT_VOTER_SECRET, { expiresIn: "8h" });
    voters.push({ id: rows[0].id, token });
  }

  save(FIX, { electionId, candidates, keyShares, adminToken, voters });
  save(STATE, { cast: {} }); // voterIndex -> candidateId for every voter with a confirmed 200
  console.log(`Setup OK: election ${electionId}, ${candidates.length} candidates, ${N} voters seeded`);
}

// ── 2. race: duplicate-vote attempts under concurrency ────────
async function race(M = 50, D = 10) {
  const fx = load(FIX); const st = load(STATE, { cast: {} });
  const total = M * D;
  const counts = {};
  const perVoterSuccess = [];

  const castOnce = (v, cand) =>
    api("POST", "/api/v1/vote/cast", v.token, { election_id: fx.electionId, candidate_id: cand });

  const t0 = performance.now();
  for (let start = 0; start < M; start += 10) {          // 10 voters at a time, each with D parallel attempts
    const batch = [];
    for (let i = start; i < Math.min(M, start + 10); i++) {
      const cand = fx.candidates[i % fx.candidates.length];
      batch.push(
        Promise.all(Array.from({ length: D }, () => castOnce(fx.voters[i], cand))).then((rs) => {
          rs.forEach((r) => (counts[r.status] = (counts[r.status] || 0) + 1));
          const ok = rs.filter((r) => r.status === 200).length;
          perVoterSuccess[i] = ok;
          if (ok >= 1) st.cast[i] = cand;
        })
      );
    }
    await Promise.all(batch);
  }
  const secs = (performance.now() - t0) / 1000;

  const dupVoters = perVoterSuccess.filter((n) => n > 1).length;
  const votersWith1 = perVoterSuccess.filter((n) => n === 1).length;

  const v = await pool.query("SELECT COUNT(*)::int AS n FROM votes WHERE election_id=$1", [fx.electionId]);
  const e = await pool.query(
    "SELECT COUNT(*)::int AS n FROM voter_eligibility WHERE election_id=$1 AND has_voted=true", [fx.electionId]);

  save(STATE, st);
  console.log("\n=== RACE TEST (duplicate-vote protection) ===");
  console.log(`Voters: ${M} | attempts per voter: ${D} | total requests: ${total} | time: ${secs.toFixed(1)}s`);
  console.log("HTTP status counts:", counts, "(200=accepted, 409=duplicate rejected, 429=rate limited)");
  console.log(`Voters with exactly 1 accepted vote: ${votersWith1}/${M}`);
  console.log(`Voters with MORE than 1 accepted vote (duplicates): ${dupVoters}`);
  console.log(`DB check -> votes rows: ${v.rows[0].n}, has_voted=true rows: ${e.rows[0].n} (must be equal)`);
  console.log(dupVoters === 0 && v.rows[0].n === e.rows[0].n ? "RESULT: PASS (0 duplicates)" : "RESULT: FAIL");
  if (counts[429]) console.log("NOTE: 429s present -> raise the vote rate limit (see run steps) and re-run on a fresh setup.");
}

// ── 3. load: each remaining voter casts once, N in flight ─────
async function loadTest(C = 25, offset = null) {
  const fx = load(FIX); const st = load(STATE, { cast: {} });
  const start = offset ?? Math.max(0, ...Object.keys(st.cast).map(Number), -1) + 1;
  const queue = fx.voters.map((v, i) => i).filter((i) => i >= start && !(i in st.cast));
  const lat = []; const counts = {}; let idx = 0;

  async function worker() {
    while (idx < queue.length) {
      const i = queue[idx++];
      const cand = fx.candidates[i % fx.candidates.length];
      const r = await api("POST", "/api/v1/vote/cast", fx.voters[i].token,
        { election_id: fx.electionId, candidate_id: cand });
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.status === 200) { lat.push(r.ms); st.cast[i] = cand; }
    }
  }
  const t0 = performance.now();
  await Promise.all(Array.from({ length: C }, worker));
  const secs = (performance.now() - t0) / 1000;
  save(STATE, st);

  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log("\n=== LOAD TEST (vote endpoint) ===");
  console.log(`Concurrency: ${C} | requests: ${total} | duration: ${secs.toFixed(1)}s`);
  console.log(`Throughput: ${(total / secs).toFixed(1)} req/s`);
  console.log(`Latency (successful votes) p50 ${pct(lat, 50).toFixed(0)} ms | p95 ${pct(lat, 95).toFixed(0)} ms | p99 ${pct(lat, 99).toFixed(0)} ms`);
  console.log("Status counts:", counts, `| success rate: ${(((counts[200] || 0) / total) * 100).toFixed(2)}%`);
}

// ── 4. tally: end election, rebuild key, decrypt, compare ─────
async function tally() {
  const fx = load(FIX); const st = load(STATE, { cast: {} });
  await api("PATCH", `/api/v1/admin/elections/${fx.electionId}/status`, fx.adminToken, { status: "ended" });

  const s = await api("POST", `/api/v1/admin/elections/${fx.electionId}/shares`, fx.adminToken,
    { shares: [fx.keyShares.share1, fx.keyShares.share3] }); // any 2 of 3
  console.log("\n=== TALLY / ENCRYPTION INTEGRITY ===");
  console.log("Submit 2-of-3 shares:", s.status, s.json?.message);

  const one = await api("POST", `/api/v1/admin/elections/${fx.electionId}/shares`, fx.adminToken,
    { shares: [fx.keyShares.share1] });
  console.log("Submit only 1 share  :", one.status, "(must be rejected, 4xx)");

  const r = await api("GET", `/api/v1/admin/elections/${fx.electionId}/results`, fx.adminToken);
  if (r.status !== 200) { console.log("Results failed:", r.status, r.json); return; }
  const d = r.json.data;

  const expected = {};
  Object.values(st.cast).forEach((c) => (expected[c] = (expected[c] || 0) + 1));
  const expTotal = Object.keys(st.cast).length;

  let allMatch = true;
  for (const row of d.results) {
    const exp = expected[row.candidate.id] || 0;
    if (exp !== row.votes) allMatch = false;
    console.log(`  ${row.candidate.name}: decrypted ${row.votes} | expected ${exp}`);
  }
  console.log(`Total decrypted: ${d.election.totalDecrypted} | expected: ${expTotal} | decrypt errors: ${d.election.decryptErrors}`);
  console.log(`Decrypt + tally time (incl. HTTP): ${r.ms.toFixed(0)} ms  (~${(r.ms / Math.max(1, expTotal)).toFixed(1)} ms/vote)`);
  console.log(allMatch && d.election.totalDecrypted === expTotal && d.election.decryptErrors === 0
    ? "RESULT: PASS (100% tally accuracy)" : "RESULT: FAIL");
}

// ── main ──────────────────────────────────────────────────────
(async () => {
  const [cmd, a, b] = process.argv.slice(2);
  try {
    if (cmd === "setup") await setup(+a || 500);
    else if (cmd === "race") await race(+a || 50, +b || 10);
    else if (cmd === "load") await loadTest(+a || 25);
    else if (cmd === "tally") await tally();
    else if (cmd === "all") { await setup(500); await race(50, 10); await loadTest(25); await tally(); }
    else console.log("Usage: node tests/securevote-test.js <setup|race|load|tally|all>");
  } catch (e) {
    console.error("ERROR:", e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();