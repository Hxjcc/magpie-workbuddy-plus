import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calendar, defaults, initialize, writeJSON } from "../storage.mjs";
import { Runner } from "../runner.mjs";
import { checkin } from "../board.mjs";

const beijingDay = now => calendar(now, "Asia/Shanghai").day;
const settle = async runner => {
  for (let i = 0; i < 200; i++) {
    if (runner.state.jobs.every(j => !["running", "queued"].includes(j.status))) return;
    await new Promise(r => setTimeout(r, 5));
  }
  throw new Error("check-in job did not settle");
};

function fixture(t, { proxyEnv = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-checkin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir);
  const magpieDir = join(dir, "magpie");
  writeJSON(join(magpieDir, "plugin-auth.json"), {
    "workbuddy#u1": { type: "oauth", uid: "u1", accountId: "cn@example.test", access: "cn-token", expires: Date.now() + 86400_000 },
    "workbuddy-ai#u2": { type: "oauth", uid: "u2", accountId: "intl@example.test", access: "intl-token", expires: Date.now() + 86400_000 }
  });
  writeJSON(join(dir, "config.json"), {
    ...defaults, enabled: true, intlEnabled: true, spread: 0, proxy: "", intlProxy: "direct", magpieDir,
    schedules: { ...defaults.schedules, checkin: ["09:05"], daily: [], tasks: [], sweep: [], night: [] },
    intlSchedules: { checkin: ["09:08"], daily: [], web: [] }
  });
  // Simulate Magpie's proxy-injected host environment; Plus must still fetch directly.
  let prevProxy;
  if (proxyEnv) { prevProxy = process.env.HTTPS_PROXY; process.env.HTTPS_PROXY = "http://127.0.0.1:7890"; }
  t.after(() => { if (proxyEnv) { if (prevProxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = prevProxy; } });
  return { dir, magpieDir };
}

test("check-in uses desktop meter headers, direct transport (proxy: false), records ledger, and dedupes same day", async t => {
  const { dir } = fixture(t), calls = [];
  const fetcher = async (url, init) => {
    const u = new URL(url), headers = init.headers || {};
    calls.push({ url, host: u.host, path: u.pathname, proxy: init.proxy, headers });
    assert.equal(init.method, "POST");
    assert.equal(init.proxy, false, "check-in bypasses HTTP(S)_PROXY");
    assert.ok(!String(headers["User-Agent"]).includes("CLI/"), "check-in never uses CLI user agent");
    if (u.pathname === "/v2/billing/meter/checkin-activity-status") return Response.json({ code: 0, data: { active: true, today_checked_in: false } });
    if (u.pathname === "/v2/billing/meter/daily-checkin") {
      return u.host === "www.workbuddy.ai"
        ? Response.json({ code: 0, data: { credit: 50, streak_days: 3 } })
        : Response.json({ code: 0, data: { credit: 100, streak_days: 18 } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const runner = new Runner(dir, { gap: 0, fetcher }, { pace: () => 0 });
  const job = runner.submit(["checkin"], ["cn:u1", "intl:u2"], "manual");
  await settle(runner);
  assert.equal(job.status, "succeeded");
  const day = beijingDay(new Date());
  assert.deepEqual([runner.state.checkins["cn:u1"].credit, runner.state.checkins["cn:u1"].streak, runner.state.checkins["cn:u1"].day], [100, 18, day]);
  assert.deepEqual([runner.state.checkins["intl:u2"].credit, runner.state.checkins["intl:u2"].day], [50, day]);
  const cnStatus = calls.find(c => c.host === "copilot.tencent.com");
  assert.match(cnStatus.headers["User-Agent"], /WorkBuddy\/5\.13\.2 Chrome\/138\.0\.7204\.251 Electron\/37\.10\.3/);
  assert.equal(cnStatus.headers.Authorization, "Bearer cn-token");
  const intlStatus = calls.find(c => c.host === "www.workbuddy.ai");
  assert.match(intlStatus.headers["User-Agent"], /WorkBuddyAI\/5\.12\.5 workbuddy-ai\/5\.12\.5/);
  assert.equal(intlStatus.headers.Authorization, "Bearer intl-token");

  runner.board = { at: Date.now(), accounts: [{ id: "cn:u1", realm: "cn", name: "cn", key: "workbuddy#u1", errors: {} }, { id: "intl:u2", realm: "intl", name: "intl", key: "workbuddy-ai#u2", errors: {} }] };
  const view = runner.boardView().accounts.map(a => a.checkin);
  assert.equal(view[0].outcome, "claimed");
  assert.equal(view[0].source, "plus");
  assert.equal(view[0].credit, 100);

  calls.length = 0;
  const again = runner.submit(["checkin"], ["cn:u1", "intl:u2"], "manual");
  await settle(runner);
  assert.equal(again.status, "succeeded");
  assert.equal(calls.length, 0, "an already-claimed account is not asked again on the same Beijing day");
});

test("security-blocked check-in records failure without account restriction or network pause, then succeeds on retry", async t => {
  const { dir } = fixture(t);
  let blocked = true;
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname;
    assert.equal(init.proxy, false);
    if (path === "/v2/billing/meter/checkin-activity-status") return Response.json({ code: 0, data: { active: true, today_checked_in: false } });
    if (path === "/v2/billing/meter/daily-checkin") {
      if (blocked) return Response.json({ code: 40301, msg: "This check-in was blocked for security reasons. Please try again later." });
      return Response.json({ code: 0, data: { credit: 75, streak_days: 4 } });
    }
    throw new Error(`unexpected request ${url}`);
  };
  const runner = new Runner(dir, { gap: 0, fetcher }, { pace: () => 0 });
  const job = runner.submit(["checkin"], ["intl:u2"], "manual");
  await settle(runner);
  assert.equal(job.status, "failed");
  assert.equal(runner.state.checkins["intl:u2"].outcome, "failed");
  assert.equal(runner.state.checkins["intl:u2"].blocked, true);
  assert.match(runner.state.checkins["intl:u2"].msg, /blocked for security/);
  assert.ok(!runner.state.restricted?.["intl:u2"], "security refusal is not an account restriction");
  assert.ok(!runner.state.networkByRoute || Object.values(runner.state.networkByRoute).every(n => !n.failures));

  runner.board = { at: Date.now(), accounts: [{ id: "intl:u2", realm: "intl", name: "intl", key: "workbuddy-ai#u2", errors: {} }] };
  assert.equal(runner.boardView().accounts[0].checkin.outcome, "failed");
  assert.match(runner.boardView().accounts[0].checkin.message, /blocked for security/);

  blocked = false;
  const retry = runner.retry(job.id);
  await settle(runner);
  assert.equal(retry.status, "succeeded");
  assert.equal(runner.state.checkins["intl:u2"].outcome, "claimed");
  assert.equal(runner.state.checkins["intl:u2"].credit, 75);
});

test("missed morning check-in slots are caught up once and keep their own accounts on retry", async t => {
  const { dir } = fixture(t);
  let claimCalls = [];
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname;
    const who = init.headers.Authorization.includes("cn-token") ? "cn" : "intl";
    if (path === "/v2/billing/meter/checkin-activity-status") return Response.json({ code: 0, data: { active: true, today_checked_in: false } });
    if (path === "/v2/billing/meter/daily-checkin") { claimCalls.push(who); return Response.json({ code: 0, data: { credit: 50 } }); }
    throw new Error(`unexpected ${url}`);
  };
  const runner = new Runner(dir, { gap: 0, fetcher }, { pace: () => 0 });
  // 10:00 Beijing time: 09:05 CN and 09:08 international check-in slots both passed while Magpie was off.
  runner.tick(new Date("2026-12-29T02:00:00Z"));
  await settle(runner);
  runner.tick(new Date("2026-12-29T02:00:10Z"));
  await settle(runner);
  assert.deepEqual(claimCalls.sort(), ["cn", "intl"]);
  assert.equal(runner.state.jobs.length, 2);
  const now = new Date("2026-12-29T02:05:00Z");
  const today = runner.today(runner.config(), now);
  assert.deepEqual(today.slots.map(s => [s.kind, s.status]), [["checkin", "succeeded"], ["intl-checkin", "succeeded"]]);

  // A later tick on the same day does not submit or claim again.
  runner.tick(new Date("2026-12-29T03:00:00Z"));
  await settle(runner);
  assert.equal(runner.state.jobs.length, 2);
  assert.equal(claimCalls.length, 2);
});

test("yesterday's late catch-up does not suppress or strand today's morning slot inside 22 hours", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wb-plus-slot-crossday-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initialize(dir);
  const magpieDir = join(dir, "magpie");
  writeJSON(join(magpieDir, "plugin-auth.json"), {
    "workbuddy#u1": { type: "oauth", uid: "u1", access: "t", expires: Date.now() + 86400_000 }
  });
  writeJSON(join(dir, "config.json"), {
    ...defaults, enabled: true, intlEnabled: false, spread: 0, timezone: "Asia/Shanghai", magpieDir,
    schedules: { checkin: [], daily: ["09:01"], tasks: [], sweep: [], night: [] },
    intlSchedules: { checkin: [], daily: [], web: [] }
  });
  const runner = new Runner(dir, { gap: 0, fetcher: async () => { throw new Error("no network expected"); } }, { pace: () => 0 });
  const submitted = [];
  runner.submit = (group, ids, trigger, opts) => {
    submitted.push({ group, trigger, key: opts?.slot?.key });
    const key = opts.slot.key;
    runner.state.slots[key] = { job: "j-" + submitted.length, attempts: 1, status: "succeeded", finished: "2026-12-28T13:44:49.000Z" };
    runner.state.jobs.push({ id: "j-" + submitted.length, status: "succeeded", accounts: ids, created: "2026-12-28T13:44:40.000Z", finished: "2026-12-28T13:44:49.000Z" });
    runner.save();
    return runner.state.jobs.at(-1);
  };
  // Yesterday 09:01 catch-up ran late at Beijing 21:44 and succeeded.
  runner.state.slotZone = "Asia/Shanghai";
  runner.state.slots["2026-12-28:daily:09:01"] = { job: "j-0", attempts: 1, status: "succeeded", finished: "2026-12-28T13:44:49.000Z" };
  runner.state.jobs.push({ id: "j-0", status: "succeeded", accounts: ["cn:u1"], created: "2026-12-28T13:44:40.000Z", finished: "2026-12-28T13:44:49.000Z" });
  // Today 10:00 Beijing: 11 hours since yesterday's run (< 22h window), must still run today and show succeeded.
  const now = new Date("2026-12-29T02:00:00Z");
  runner.tick(now);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].key, "2026-12-29:daily:09:01");
  const slot = runner.today(runner.config(), now).slots.find(s => s.kind === "daily");
  assert.equal(slot.status, "succeeded", "card turns succeeded instead of being stuck at pending");
});

test("board check-in prefers Plus results and Plus schedule, with Magpie fallback when Plus schedule is empty", t => {
  const day = "2026-12-29", key = "workbuddy#u1";
  const upstream = { active: true, checked: false, at: Date.parse(`${day}T09:30:00+08:00`) };
  const found = { on: false, intlOn: false, records: {}, excluded: new Set() };
  assert.deepEqual(checkin(found, key, day, upstream, undefined, "workbuddy", { on: true }), { outcome: "waiting", source: "plus" });
  assert.deepEqual(checkin(found, key, day, upstream, undefined, "workbuddy", { on: false }), { outcome: "off", source: "magpie" });
  const rec = { day, outcome: "claimed", credit: 100, streak: 5, at: Date.parse(`${day}T10:00:00+08:00`) };
  const own = checkin(found, key, day, upstream, undefined, "workbuddy", { on: true, record: rec });
  assert.deepEqual([own.outcome, own.credit, own.source], ["claimed", 100, "plus"]);
  // Upstream confirmed a newer claim even if Plus missed the response.
  const later = checkin(found, key, day, { checked: true, credit: 100, streak: 5, at: rec.at + 1000 }, undefined, "workbuddy", { on: true, record: { ...rec, outcome: "failed", msg: "timeout" } });
  assert.equal(later.outcome, "claimed");
});
