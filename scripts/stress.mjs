#!/usr/bin/env node
// stress.mjs — load test for the deployed AMA chatbot.
//
// Zero dependencies: plain Node 20+ ESM, built-in fetch / node:process / node:util.
//
// Usage:
//   node scripts/stress.mjs --url https://example.com [--users 100] [--turns 5]
//     [--rampSeconds 20] [--thinkMs 3000] [--sameIp]
//
// Each virtual user (VU) runs its own conversation: cold session check, an FAQ
// hit, an open follow-up on the same topic, "tell me more", then random
// general questions. See the per-VU comments below for why cookies, TTFB, and
// the turn-1/turn-3 body-length comparison are handled the way they are.

import { parseArgs } from 'node:util';
import process from 'node:process';

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseCliArgs() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      users: { type: 'string', default: '100' },
      turns: { type: 'string', default: '5' },
      rampSeconds: { type: 'string', default: '20' },
      thinkMs: { type: 'string' },
      sameIp: { type: 'boolean', default: false },
      profile: { type: 'string', default: 'mixed' },
      loadtestSecret: { type: 'string' },
    },
    strict: true,
  });

  if (!['mixed', 'faq', 'llm'].includes(values.profile)) {
    console.error("--profile must be one of: mixed, faq, llm");
    process.exit(1);
  }

  if (!values.url) {
    console.error(
      'Usage: node scripts/stress.mjs --url <base-origin> [--users N] [--turns N] ' +
        '[--rampSeconds N] [--thinkMs N] [--sameIp]'
    );
    process.exit(1);
  }

  const users = Number(values.users);
  const turns = Number(values.turns);
  const rampSeconds = Number(values.rampSeconds);
  const thinkMs = values.thinkMs !== undefined ? Number(values.thinkMs) : null;

  if (![users, turns, rampSeconds].every(Number.isFinite) || (thinkMs !== null && !Number.isFinite(thinkMs))) {
    console.error('Numeric flags (--users, --turns, --rampSeconds, --thinkMs) must be valid numbers.');
    process.exit(1);
  }

  return {
    url: values.url.replace(/\/$/, ''),
    users,
    turns,
    rampSeconds,
    thinkMs,
    sameIp: Boolean(values.sameIp),
    profile: values.profile,
    loadtestSecret: values.loadtestSecret ?? null,
  };
}

// ---------------------------------------------------------------------------
// Fixed conversation content
// ---------------------------------------------------------------------------

// Turn 1 (canned FAQ hit) paired explicitly with a turn-2 open question on the
// same topic, so the topic drift between turn 1 and turn 2 is intentional and
// small — this is what should keep the bot's answer coherent turn-to-turn.
const FAQ_PAIRS = [
  { faq: 'what is your email', followUp: "what's the best way to reach you about a role" },
  { faq: 'where are you based', followUp: 'would you be open to relocating or working remote' },
  { faq: 'what are your hobbies', followUp: "what do you do when you're not working" },
  { faq: 'are you a bot', followUp: 'how were you actually built' },
  { faq: 'what is your github', followUp: "what's a project on there you're proud of" },
];

// Canned questions for the `faq` profile, one per DISTINCT ledger topic.
// This has to be distinct topics, not just distinct questions: the bot serves
// a canned answer only on the first ask of a topic, so two questions that map
// to the same topic (e.g. "your email" and "your github" are both `contact`)
// mean the second one correctly falls through to a model — and the run stops
// being free. Adding an entry here means checking its tag in content/faq.ts.
const FAQ_DISTINCT_TOPICS = [
  'what is your email', // contact
  'where are you based', // bio
  'what are your hobbies', // hobbies
  'are you a bot', // identity
  'where did you study', // edu
  'what are you looking for', // looking
  'what did you do at seedling labs', // exp:seedling-labs
  'how did you cut token usage', // llm-cost
];

// Turns 4+ draw randomly from this general pool.
const GENERAL_QUESTIONS = [
  'what technologies do you work with',
  'tell me about a recent project',
  "what's the hardest bug you've fixed",
  "what are you looking for in your next role",
  'how do you approach learning new tools',
  "what's your favorite project you've shipped",
  'do you work better solo or on a team',
  "what's something you're currently learning",
];

// The server rate-limits per client IP (a burst window and an hourly window),
// reading X-Forwarded-For. Real traffic from N users arrives from N addresses,
// but a load generator is one machine — so without spoofing, every VU shares a
// bucket and the run measures the rate limiter instead of the app. Each VU
// therefore gets its own synthetic address by default.
//
// --sameIp collapses them onto one address on purpose, which is how you test
// that the burst limiter still holds.
//
// All addresses are in TEST-NET-3 (RFC 5737), reserved for documentation, so
// they cannot collide with a real client.
const SAME_IP_ADDR = '203.0.113.42';
const vuIp = (vuId) => `203.0.113.${(vuId % 250) + 1}`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
const pickRandom = (arr) => arr[randInt(0, arr.length - 1)];

function percentile(values, p) {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const fmt = (n) => (Number.isFinite(n) ? n.toFixed(0) : 'NaN');

// Node's fetch (undici) exposes headers.getSetCookie() for the raw, unfolded
// Set-Cookie header list; fall back to headers.get for older runtimes.
function extractSessionCookie(res) {
  let raw = null;
  if (typeof res.headers.getSetCookie === 'function') {
    const all = res.headers.getSetCookie();
    raw = all.find((c) => c.startsWith('ama_sid=')) ?? all[0] ?? null;
  } else {
    raw = res.headers.get('set-cookie');
  }
  if (!raw) return null;
  const match = raw.match(/ama_sid=[^;]+/);
  return match ? match[0] : null;
}

// Fetch + fully drain the response body, measuring:
//  - ttfb: time from request start to the first NON-EMPTY chunk, not to
//    response headers. /api/chat streams plain text and the server appears to
//    drain to its first model token before writing anything, so a
//    headers-only TTFB would just measure connection setup and hide the real
//    latency users feel.
//  - totalMs: time to fully drain the stream.
//  - bodyLen: total bytes received.
// A thrown fetch (DNS failure, connection reset, etc.) is caught here and
// returned as { networkError } rather than propagating, so one bad request
// can't crash a VU or the whole run.
async function timedFetch(url, opts) {
  const start = performance.now();
  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    return { networkError: err, totalMs: performance.now() - start };
  }

  let ttfb = null;
  let bodyLen = 0;
  let text = '';

  if (res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        if (ttfb === null) ttfb = performance.now() - start;
        bodyLen += value.length;
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
  } else {
    // No readable body (e.g. some error responses) — read whatever's there.
    text = await res.text();
    bodyLen = text.length;
  }

  return { res, ttfb, totalMs: performance.now() - start, bodyLen, text };
}

// ---------------------------------------------------------------------------
// Per-VU conversation
// ---------------------------------------------------------------------------

async function runVU(vuId, opts) {
  const records = [];
  const commonHeaders = {
    'X-Forwarded-For': opts.sameIp ? SAME_IP_ADDR : vuIp(vuId),
  };
  // Routes model calls to the mock provider so a 100-user run doesn't spend a
  // free tier that allows ~20 requests/minute. Ignored by the server unless
  // AMA_LOADTEST_SECRET is set there and matches.
  if (opts.loadtestSecret) commonHeaders['X-Ama-Loadtest'] = opts.loadtestSecret;

  // Cookie jar isolation: each VU tracks its OWN ama_sid, captured from the
  // first POST's Set-Cookie and replayed on every later request. If VUs
  // shared a cookie, the server's per-session lock would correctly reject all
  // but one concurrent request with 409 — that's the server behaving
  // correctly, not a bug, but it would make this run look like a
  // catastrophic failure. Do not share cookies across VUs.
  let cookie = null;

  // Step 1: cold GET, no cookie yet (the endpoint doesn't set one anyway).
  // Informational only — not one of the required pass/fail assertions.
  let coldSessionOk = true;
  const coldOutcome = await timedFetch(`${opts.baseUrl}/api/chat/session`, {
    method: 'GET',
    headers: { ...commonHeaders },
  });
  if (!coldOutcome.networkError) {
    let json = null;
    try {
      json = JSON.parse(coldOutcome.text);
    } catch {
      // ignore parse failure, handled below
    }
    if (!json || !Array.isArray(json.messages) || json.messages.length !== 0) {
      coldSessionOk = false;
    }
  } else {
    coldSessionOk = false;
  }

  // Build this VU's conversation plan: FAQ hit, matched follow-up, "tell me
  // more", then random general questions for any remaining turns.
  //   mixed — one canned hit, then model answers. The default.
  //   faq   — every turn is a distinct canned question, so the run makes ZERO
  //           model calls. This is the profile for a 100-user test on an
  //           unfunded free tier: it still exercises sessions, Redis, the
  //           lock, cookies, limiters and streaming, which is nearly all of
  //           the server behaviour, without touching a provider quota.
  //   llm   — skips the canned turn entirely, so every request reaches a
  //           model. Only for small runs.
  const pair = pickRandom(FAQ_PAIRS);
  let plan;
  if (opts.profile === 'faq') {
    // Rotated by vuId so VUs don't all ask in the same order. Turns beyond
    // the number of distinct topics would repeat one and stop being canned,
    // so the profile caps itself.
    plan = Array.from(
      { length: Math.min(opts.turns, FAQ_DISTINCT_TOPICS.length) },
      (_, i) => FAQ_DISTINCT_TOPICS[(vuId + i) % FAQ_DISTINCT_TOPICS.length]
    );
  } else if (opts.profile === 'llm') {
    plan = [pair.followUp, 'tell me more'];
    for (let t = 3; t <= opts.turns; t++) plan.push(pickRandom(GENERAL_QUESTIONS));
  } else {
    plan = [pair.faq, pair.followUp, 'tell me more'];
    for (let t = 4; t <= opts.turns; t++) plan.push(pickRandom(GENERAL_QUESTIONS));
  }
  const turns = plan.slice(0, Math.max(0, opts.turns));

  for (let i = 0; i < turns.length; i++) {
    const turnNum = i + 1;

    // Simulated "think time" between messages. Not before the first one — the
    // ramp already staggers VU starts, and sleeping again here would push the
    // whole run's concurrency window later than --rampSeconds implies.
    if (i > 0) {
      await sleep(opts.thinkMs !== null ? opts.thinkMs : randInt(2000, 6000));
    }

    const headers = { 'Content-Type': 'application/json', ...commonHeaders };
    if (cookie) headers['Cookie'] = cookie;

    const outcome = await timedFetch(`${opts.baseUrl}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: turns[i] }),
    });

    if (outcome.networkError) {
      records.push({
        vu: vuId,
        turn: turnNum,
        status: 'NETWORK_ERROR',
        source: null,
        ttfb: null,
        totalMs: outcome.totalMs,
        bodyLen: 0,
        body: '',
        errorMsg: outcome.networkError.message ?? String(outcome.networkError),
      });
      continue; // a failed request must not abort the rest of this VU's turns
    }

    const { res, ttfb, totalMs, bodyLen, text } = outcome;

    const newCookie = extractSessionCookie(res);
    if (newCookie) cookie = newCookie;

    let errorMsg = null;
    if (res.status >= 400) {
      try {
        const parsed = JSON.parse(text);
        errorMsg = typeof parsed.error === 'string' && parsed.error.length > 0 ? parsed.error : null;
      } catch {
        errorMsg = 'non-JSON error body';
      }
    }

    records.push({
      vu: vuId,
      turn: turnNum,
      status: res.status,
      source: res.headers.get('x-ama-source'),
      ttfb,
      totalMs,
      bodyLen,
      body: text,
      errorMsg,
    });
  }

  return { vu: vuId, coldSessionOk, records };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

async function main() {
  const args = parseCliArgs();
  const rampMs = args.rampSeconds * 1000;

  const vuPromises = [];
  for (let i = 0; i < args.users; i++) {
    const startDelay = args.users > 1 ? (rampMs * i) / args.users : 0;
    vuPromises.push(
      (async () => {
        await sleep(startDelay);
        try {
          return await runVU(i, {
            baseUrl: args.url,
            turns: args.turns,
            thinkMs: args.thinkMs,
            sameIp: args.sameIp,
            profile: args.profile,
            loadtestSecret: args.loadtestSecret,
          });
        } catch (err) {
          // Belt-and-suspenders: a bug in the VU script itself shouldn't take
          // down Promise.all / the rest of the run.
          return {
            vu: i,
            coldSessionOk: false,
            records: [
              {
                vu: i,
                turn: -1,
                status: 'VU_CRASH',
                source: null,
                ttfb: null,
                totalMs: null,
                bodyLen: 0,
                body: '',
                errorMsg: err && err.message ? err.message : String(err),
              },
            ],
          };
        }
      })()
    );
  }

  const results = await Promise.all(vuPromises);
  report(results, args.users, args);
}

// ---------------------------------------------------------------------------
// Reporting + assertions
// ---------------------------------------------------------------------------

function report(results, vuCount, args) {
  const records = results.flatMap((r) => r.records);
  const chatRecords = records.filter((r) => typeof r.turn === 'number' && r.turn >= 1);
  const coldOkCount = results.filter((r) => r.coldSessionOk).length;

  console.log('\n=== Load test report ===');
  console.log(`Virtual users: ${vuCount}   profile: ${args.profile}` +
    (args.loadtestSecret ? '   model: MOCK (no provider quota spent)' : ''));
  console.log(`Cold session check passed (empty messages[]): ${coldOkCount}/${vuCount}`);
  console.log(`Total /api/chat requests: ${chatRecords.length}`);

  const statusHist = {};
  for (const r of chatRecords) statusHist[r.status] = (statusHist[r.status] || 0) + 1;
  console.log('\nStatus code histogram:');
  for (const [k, v] of Object.entries(statusHist).sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${k}: ${v}`);
  }

  const sourceHist = {};
  for (const r of chatRecords) {
    const s = r.source || '(none)';
    sourceHist[s] = (sourceHist[s] || 0) + 1;
  }
  console.log('\nX-Ama-Source histogram:');
  for (const [k, v] of Object.entries(sourceHist)) console.log(`  ${k}: ${v}`);

  const ttfbs = chatRecords.filter((r) => typeof r.ttfb === 'number').map((r) => r.ttfb);
  const totals = chatRecords.filter((r) => typeof r.totalMs === 'number').map((r) => r.totalMs);
  const p50ttfb = percentile(ttfbs, 50);
  const p95ttfb = percentile(ttfbs, 95);
  const p99ttfb = percentile(ttfbs, 99);
  const p50total = percentile(totals, 50);
  const p95total = percentile(totals, 95);

  console.log(`\nTTFB (ms): p50=${fmt(p50ttfb)} p95=${fmt(p95ttfb)} p99=${fmt(p99ttfb)}`);
  console.log(`Total time (ms): p50=${fmt(p50total)} p95=${fmt(p95total)}`);
  if (/localhost|127\.0\.0\.1/.test(args.url)) {
    console.log(
      '  NOTE: against localhost the load generator and the server share one CPU,\n' +
        '  so the tail latencies measure this machine, not the application. Run\n' +
        '  against a deployed preview before believing p95/p99.'
    );
  }

  const distinctErrors = [];
  for (const r of chatRecords) {
    if (r.errorMsg && !distinctErrors.includes(r.errorMsg)) {
      distinctErrors.push(r.errorMsg);
      if (distinctErrors.length >= 5) break;
    }
  }
  console.log('\nError samples (first 5 distinct):');
  if (distinctErrors.length === 0) console.log('  (none)');
  else for (const e of distinctErrors) console.log(`  - ${e}`);

  // ---- Assertions ----
  console.log('\n=== Assertions ===');
  let allPass = true;
  const assert = (label, pass) => {
    console.log(`[${pass ? 'PASS' : 'FAIL'}] ${label}`);
    if (!pass) allPass = false;
  };

  assert(`p50 TTFB < 1200ms (actual: ${fmt(p50ttfb)}ms)`, p50ttfb < 1200);
  assert(`p95 TTFB < 4000ms (actual: ${fmt(p95ttfb)}ms)`, p95ttfb < 4000);

  const serverErrorCount = chatRecords.filter((r) => typeof r.status === 'number' && r.status >= 500).length;
  assert(`zero responses with status >= 500 (actual: ${serverErrorCount})`, serverErrorCount === 0);

  const rateLimited = chatRecords.filter((r) => r.status === 429);
  const rateLimitedPct = chatRecords.length ? (rateLimited.length / chatRecords.length) * 100 : 0;
  const all429HaveError = rateLimited.every((r) => typeof r.errorMsg === 'string' && r.errorMsg.length > 0);
  assert(
    `< 2% of responses are 429, and every 429 has a valid non-empty JSON error ` +
      `(actual: ${rateLimitedPct.toFixed(2)}%, all-valid=${all429HaveError})`,
    rateLimitedPct < 2 && all429HaveError
  );

  const successBodies = chatRecords.filter((r) => r.status === 200);
  const badBodies = successBodies.filter((r) => !r.body || r.body.length === 0 || r.body.includes('The answer was cut off'));
  assert(
    `100% of successful streamed bodies non-empty and not truncated ` +
      `(bad: ${badBodies.length}/${successBodies.length})`,
    successBodies.length > 0 && badBodies.length === 0
  );

  // The llm profile deliberately has no canned turn, so this would be a
  // guaranteed failure rather than a signal.
  if (args.profile !== 'llm') {
    const turn1 = chatRecords.filter((r) => r.turn === 1);
    const turn1Faq = turn1.filter((r) => r.source === 'faq');
    const turn1FaqPct = turn1.length ? (turn1Faq.length / turn1.length) * 100 : 0;
    assert(`>= 90% of turn-1 requests are X-Ama-Source: faq (actual: ${turn1FaqPct.toFixed(1)}%)`, turn1FaqPct >= 90);
  }

  if (args.profile === 'faq') {
    // Every turn should be canned — the whole point of this profile is that a
    // 100-user run costs zero provider quota. A single 'llm' here means a
    // question fell through the matcher and the run is not actually free.
    const nonFaq = chatRecords.filter((r) => r.status === 200 && r.source !== 'faq');
    assert(
      `faq profile made zero model calls (non-faq 200s: ${nonFaq.length})`,
      nonFaq.length === 0
    );
  }

  // Depth escalation. Two signals, because the obvious one is too easy:
  //
  //  (a) turn-3 body >= 1.5x turn-1 body. Turn 1 is a short canned answer and
  //      turn 3 is a model answer, so this passes almost by construction —
  //      report it, but it proves little on its own.
  //  (b) turn 3 must not REOPEN with turn 2's first sentence. Turns 2 and 3
  //      are both model answers on the same topic, so if the coverage ledger
  //      is silently broken (empty, not persisted, not injected) the model has
  //      no way to know it already answered and tends to restart with the same
  //      framing. This is the assertion that actually fails when the ledger
  //      regresses, so it is the one that gates the run.
  const firstSentence = (s) => (s || '').trim().split(/(?<=[.!?])\s/)[0]?.trim() ?? '';

  const byVu = new Map();
  for (const r of chatRecords) {
    if (!byVu.has(r.vu)) byVu.set(r.vu, {});
    const slot = byVu.get(r.vu);
    if (r.status !== 200) continue;
    // Only real model answers can demonstrate depth escalation. Including
    // 'busy' or 'handoff' responses would compare two copies of the same fixed
    // string and report a failure that says nothing about the ledger.
    const modelAnswer = r.source === 'llm';
    if (r.turn === 1) slot.t1 = r.bodyLen;
    if (r.turn === 2 && modelAnswer) slot.t2body = r.body;
    if (r.turn === 3 && modelAnswer) {
      slot.t3 = r.bodyLen;
      slot.t3body = r.body;
    }
  }

  let lenEligible = 0;
  let lenPass = 0;
  let openEligible = 0;
  let openPass = 0;
  for (const v of byVu.values()) {
    if (typeof v.t1 === 'number' && typeof v.t3 === 'number' && v.t1 > 0) {
      lenEligible++;
      if (v.t3 >= 1.5 * v.t1) lenPass++;
    }
    const o2 = firstSentence(v.t2body);
    const o3 = firstSentence(v.t3body);
    if (o2 && o3) {
      openEligible++;
      if (o2 !== o3) openPass++;
    }
  }

  // The faq profile never produces two model answers to compare.
  if (args.profile === 'faq') {
    console.log('\n[DEPTH ESCALATION] skipped — faq profile makes no model calls');
    console.log(`\n=== Overall: ${allPass ? 'PASS' : 'FAIL'} ===`);
    if (!allPass) process.exit(1);
    return;
  }

  const lenRate = lenEligible ? (lenPass / lenEligible) * 100 : 0;
  const openRate = openEligible ? (openPass / openEligible) * 100 : 0;
  console.log(
    `\n[DEPTH ESCALATION] turn-3 >= 1.5x turn-1 length: ${lenPass}/${lenEligible} VUs (${lenRate.toFixed(1)}%)`
  );
  console.log(
    `[DEPTH ESCALATION] turn-3 opens differently than turn-2: ${openPass}/${openEligible} VUs (${openRate.toFixed(1)}%)`
  );
  assert(
    `>= 80% of VUs show 1.5x turn-1->turn-3 length growth (actual: ${lenRate.toFixed(1)}%)`,
    lenEligible > 0 && lenRate >= 80
  );
  // Only meaningful against a real model. The mock returns fixed text and has
  // no idea what it said last turn, so it always repeats its opening — that
  // says nothing about the ledger. The length check above still works under
  // the mock, because the mock sizes its answer from maxTokens, which is
  // driven by the depth decision; that exercises the whole depth path end to
  // end without needing the model to understand anything.
  if (args.loadtestSecret) {
    console.log('  (opening-sentence check skipped — mock model returns fixed text)');
  } else {
    assert(
      `>= 90% of VUs do not repeat the previous opening sentence (actual: ${openRate.toFixed(1)}%)`,
      openEligible > 0 && openRate >= 90
    );
  }

  console.log(`\n=== Overall: ${allPass ? 'PASS' : 'FAIL'} ===`);
  if (!allPass) process.exit(1);
}

main();
