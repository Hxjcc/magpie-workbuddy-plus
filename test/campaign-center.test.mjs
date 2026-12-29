import { test } from "node:test";
import assert from "node:assert/strict";
import { campaignCenter } from "../campaign-center.mjs";

const mock = (handler, reports = []) => {
  const calls = [];
  return {
    calls, reports,
    account: { auth: { access: "token", uid: "u1" } },
    request: async (path, options = {}) => { calls.push({ path, ...options }); return handler(path, options); },
    report: async (events, via) => { reports.push({ events, via }); return handler("/v2/report", { body: events, via }); }
  };
};

test("annual report campaign agrees, reports hidden task, finishes expert_use and draws the wheel", async () => {
  let agreed = false, reported = false, expertDone = false, claimedExpert = false;
  let balance = 0;
  const draws = [];
  const c = mock((path, options = {}) => {
    if (path === "/v2/activity/workbuddy/banner") throw Object.assign(new Error("activity is offline"), { code: 12302, status: 200 });
    if (path.startsWith("/portal/activity/config?")) {
      return { config: { in_period: options.url ? true : path.includes("campaign_annual_2026") } };
    }
    if (path.startsWith("/portal/activity/agreement/status")) return { agreed };
    if (path === "/portal/activity/agreement") { agreed = true; return {}; }
    if (path === "/portal/activity/tasks/report") {
      assert.equal(options.body.event_code, "annual_report_completed");
      assert.ok(options.body.event_id);
      reported = true; balance += 1;
      return { tasks: [{ task_code: "annual_report", completed: true }] };
    }
    if (path.startsWith("/portal/activity/tasks?")) {
      return {
        tasks: [
          { task_code: "expert_use", title: "体验「职场的朋友」，和 ta 对话一次", target_count: 1, reward_credit: 0, reward_chance: 1, need_view: true, jump_url_mp: "/subpackages/secondary/expert-center/detail?id=ex_UedcklZPB6PG" },
          { task_code: "invite", title: "邀请1位 WorkBuddy 新朋友", target_count: 1 },
          { task_code: "paid_thing", title: "开通标准版·月付", claim_mode: "auto", target_count: 1, reward_credit: 100 },
          { task_code: "pay_title", title: "升级高级版", target_count: 1, reward_credit: 100 }
        ],
        progress: [
          ...(reported ? [{ task_code: "annual_report", progress: 1, completed_at: "t", claimed_at: "t" }] : []),
          { task_code: "expert_use", progress: expertDone ? 1 : 0, completed_at: expertDone ? "t" : undefined, claimed_at: claimedExpert ? "t" : undefined, viewed_at: claimedExpert || expertDone ? "t" : undefined }
        ]
      };
    }
    if (path.includes("/expert_use/viewed?")) return {};
    if (path === "/v2/report") { assert.equal(options.via, "mp"); expertDone = true; return {}; }
    if (path.includes("/expert_use/claim?")) { claimedExpert = true; balance += 1; return {}; }
    if (path.startsWith("/portal/activity/lottery/profile?")) return { chances: { balance } };
    if (path === "/portal/activity/lottery/wheel/draw") {
      draws.push(options.body.client_token);
      balance -= 1;
      return { prize_name: "88 积分", credit_amount: 88, balance_after: balance };
    }
    throw new Error("unexpected " + path);
  });

  const res = await campaignCenter(c, { poll: 0, sleep: async () => {} });
  assert.equal(agreed, true);
  assert.equal(reported, true);
  assert.equal(claimedExpert, true);
  assert.equal(res.claimed, 1);
  assert.equal(res.draws, 2);
  assert.equal(res.earned, 176);
  assert.deepEqual(res.prizes, ["88 积分", "88 积分"]);
  assert.deepEqual(res.errors, []);
  assert.equal(c.reports.length, 1);
  assert.ok(c.reports[0].events.some(e => e.eventCode === "expert_actual_use" && e.id === "ex_UedcklZPB6PG" && e.name === "职场的朋友"));
  assert.ok(!c.calls.some(x => x.path.includes("/invite/") || x.path.includes("/paid_thing/") || x.path.includes("/pay_title/")));
  assert.ok(c.calls.some(x => x.path.includes("/v2/activity/workbuddy/banner")));
});

test("sweep-style run (execute:false) claims earned generic tasks without reporting and handles agreement retry on draw", async () => {
  let agrees = 0, drewAttempts = 0;
  const c = mock((path, options = {}) => {
    if (path === "/v2/activity/workbuddy/banner") return { activity_id: "campaign_extra_1", action: { url: "https://mp.weixin.qq.com/a?activity_code=campaign_extra_2" } };
    if (path.startsWith("/portal/activity/config?")) {
      if (path.includes("campaign_extra_1")) return { config: { in_period: true } };
      return { config: { in_period: false } };
    }
    if (path.startsWith("/portal/activity/tasks?")) return {
      tasks: [{ task_code: "view_task", title: "浏览页面", target_count: 1, reward_credit: 50, need_view: true }],
      progress: [{ task_code: "view_task", progress: 1, viewed_at: undefined }]
    };
    if (path.includes("/view_task/viewed?")) return {};
    if (path.includes("/view_task/claim?")) return {};
    if (path.startsWith("/portal/activity/lottery/profile?")) return { chances: { balance: 1 } };
    if (path === "/portal/activity/lottery/wheel/draw") {
      drewAttempts++;
      if (drewAttempts === 1) throw Object.assign(new Error("协议未同意"), { code: 12330 });
      if (drewAttempts === 2) throw Object.assign(new Error("繁忙"), { code: 12337 });
      assert.equal(options.body.activity_code, "campaign_extra_1");
      return { prize_name: "10 积分", credit_amount: 10, balance_after: 0 };
    }
    if (path === "/portal/activity/agreement") { agrees++; return {}; }
    throw new Error("unexpected " + path);
  });
  const res = await campaignCenter(c, { execute: false, poll: 0, sleep: async () => {} });
  assert.equal(res.claimed, 1);
  assert.equal(res.earned, 60);
  assert.equal(res.draws, 1);
  assert.equal(agrees, 1);
  assert.equal(drewAttempts, 3, "agreement retry then busy retry then success");
  assert.equal(c.reports.length, 0, "no events reported in claim-only mode");
  assert.ok(!c.calls.some(x => x.path.includes("campaign_extra_2") && x.path.includes("/tasks?")), "out-of-period banner campaign skipped");
});

test("restricted banner or draw error is rethrown for scheduler pause", async () => {
  const c = mock(path => {
    if (path === "/v2/activity/workbuddy/banner") throw Object.assign(new Error("request illegal"), { status: 403, restricted: true });
    return {};
  });
  await assert.rejects(campaignCenter(c), e => e.restricted === true);
});
