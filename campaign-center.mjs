// Portal campaign center and annual-report activity beyond the two legacy
// specs in campaign.mjs: official banner discovery, the annual report's hidden
// completion task and expert chat task, generic claiming of earned non-paid
// campaign tasks, and portal wheel draws.
// Contract cross-checked with L0NE-6/WorkBuddy-Daily v70/v71 (MIT).
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { channel } from "./events.mjs";
import { legacy } from "./i18n.mjs";
import { dropped } from "./network.mjs";
import { expertEvents } from "./campaign.mjs";

const base = "https://www.workbuddy.cn";
const codePattern = /^[A-Za-z0-9_-]{1,64}$/;
const paidTitle = /开通|升级|加购|付费|购买|续费|会员/;
const legacyCodes = new Set(["campaign_starbucks_2026", "campaign_reporter_2026"]);
const centerSpecs = [
  { code: "campaign_annual_2026", label: "年度报告", annual: true }
];
const annualEvent = "annual_report_completed";
const drawQuietCodes = new Set([12331, 12332, 12333, 12334, 12354]);

const isPaid = task => {
  if (String(task?.claim_mode || "").toLowerCase() === "auto") return true;
  if (String(task?.mutex_group || "").toLowerCase() === "paid_once") return true;
  return paidTitle.test(String(task?.title || ""));
};

async function bannerCodes(client) {
  try {
    const data = await client.request("/v2/activity/workbuddy/banner", {
      base, headers: () => ({ ...channel("mp", client.account).headers, "X-Client-Platform": "miniprogram" })
    });
    const found = [];
    const add = value => {
      value = String(value || "").trim();
      if (codePattern.test(value) && !found.includes(value)) found.push(value);
    };
    add(data?.activity_id);
    for (const key of ["url", "fallback_url"]) {
      const link = data?.action?.[key];
      if (typeof link !== "string" || !link.includes("activity_code=")) continue;
      try { for (const value of new URL(link, base).searchParams.getAll("activity_code")) add(value); } catch {}
    }
    return found;
  } catch (e) {
    if (e.restricted || dropped(e)) throw e;
    return [];
  }
}

export async function campaignCenter(client, { execute = true, poll = 3000, sleep = delay } = {}) {
  const result = { campaigns: 0, claimed: 0, earned: 0, draws: 0, prizes: [], pending: 0, errors: [] };
  const headers = () => ({ ...channel("mp", client.account).headers, "X-Domain": "www.workbuddy.cn", "X-Product": "WorkBuddy", "X-Client-Platform": "mobile" });
  const call = (path, body) => client.request(path, { base, headers, ...(body === undefined ? {} : { body }) });
  const query = code => `?activity_code=${encodeURIComponent(code)}`;
  const readTasks = code => call(`/portal/activity/tasks${query(code)}`);
  const agree = code => call("/portal/activity/agreement", { activity_code: code });
  const view = (code, taskCode) => call(`/portal/activity/tasks/${encodeURIComponent(taskCode)}/viewed${query(code)}`, {});
  const claim = (code, taskCode) => call(`/portal/activity/tasks/${encodeURIComponent(taskCode)}/claim${query(code)}`, {});
  const ensureAgreed = async code => {
    try { if ((await call(`/portal/activity/agreement/status${query(code)}`))?.agreed) return; } catch {}
    await agree(code);
  };

  const codes = [];
  const addCode = value => { value = String(value || "").trim(); if (codePattern.test(value) && !legacyCodes.has(value) && !codes.includes(value)) codes.push(value); };
  for (const spec of centerSpecs) addCode(spec.code);
  for (const code of await bannerCodes(client)) addCode(code);

  for (const code of codes) {
    const annual = !!centerSpecs.find(s => s.code === code)?.annual || code === "campaign_annual_2026";
    let cfg;
    try { cfg = await call(`/portal/activity/config${query(code)}`); }
    catch (e) {
      if (e.restricted || dropped(e)) throw e;
      continue; // unknown, closed or unreadable campaign config: not a failure of the round
    }
    if ((cfg?.config?.in_period ?? cfg?.in_period) !== true) continue;
    result.campaigns++;

    // Hidden annual-report task: reporting completion completes and claims it
    // on the server, granting a wheel chance. Agreement is required first.
    if (annual && execute) {
      try {
        const before = await readTasks(code);
        const row = (before?.progress || []).find(p => p.task_code === "annual_report") || {};
        if (!row.completed_at && !row.claimed_at) {
          await ensureAgreed(code);
          const report = () => call("/portal/activity/tasks/report", { event_id: randomUUID(), event_code: annualEvent, data: {}, activity_code: code });
          try { await report(); }
          catch (e) {
            if (e.code === 12330 || e.code === 12352) { await agree(code); await report(); }
            else throw e;
          }
        }
      } catch (e) {
        if (e.restricted || dropped(e)) throw e;
        if (e.code !== 12331 && e.status !== 410) result.errors.push(legacy(e.message));
      }
    }

    // Tasks: claim what is already earned (never paid ones), and advance the
    // annual expert chat task. Unknown task kinds are left alone.
    try {
      const data = await readTasks(code);
      const progress = new Map((data?.progress || []).map(p => [p.task_code, p]));
      for (const task of data?.tasks || []) {
        const taskCode = String(task?.task_code || "");
        if (!codePattern.test(taskCode) || taskCode === "annual_report" || task.enabled === 0 || task.enabled === false || isPaid(task)) continue;
        let row = progress.get(taskCode) || {};
        if (row.claimed_at) continue;
        const target = task.target_count || 1;
        const isDone = r => !!r.completed_at || (target > 0 && (Number(r.progress) || 0) >= target);
        if (!isDone(row) && execute && annual && taskCode === "expert_use") {
          const id = /[?&]id=([^&]+)/.exec(String(task.jump_url_mp || ""))?.[1] || "ex_UedcklZPB6PG";
          const name = /「([^」]+)」/.exec(String(task.title || ""))?.[1] || "职场的朋友";
          try {
            if (task.need_view !== false && !row.viewed_at) await view(code, taskCode);
            await client.report(expertEvents({ pageURL: "subpackages/secondary/expert-center/detail", pageName: "expert_detail" }, id, name), "mp");
            for (let attempt = 0; attempt < 5; attempt++) {
              await sleep(poll);
              row = (await readTasks(code))?.progress?.find(p => p.task_code === taskCode) || row;
              if (isDone(row)) break;
            }
          } catch (e) {
            if (e.restricted || dropped(e)) throw e;
            result.errors.push(`${task.title || taskCode}: ${legacy(e.message)}`);
            continue;
          }
        }
        if (!isDone(row)) { result.pending++; continue; }
        try {
          if (task.need_view !== false && !row.viewed_at) await view(code, taskCode);
          await claim(code, taskCode);
          result.claimed++;
          result.earned += Number(task.reward_credit) || 0;
        } catch (e) {
          if (e.restricted || dropped(e)) throw e;
          if (e.code !== 12304 && e.code !== 12333 && e.code !== 12331) result.errors.push(`${task.title || taskCode}: ${legacy(e.message)}`);
        }
      }
    } catch (e) {
      if (e.restricted || dropped(e)) throw e;
      if (e.code !== 12331 && e.status !== 410) result.errors.push(legacy(e.message));
    }

    // Portal wheel: draw earned chances. Campaigns without a wheel fail the
    // profile read and are skipped quietly.
    try {
      let balance = Number((await call(`/portal/activity/lottery/profile${query(code)}`))?.chances?.balance) || 0;
      for (let round = 0; round < 20 && balance > 0; round++) {
        const token = randomUUID();
        let draw = null, agreed = false, busy = false;
        for (;;) {
          try { draw = await call("/portal/activity/lottery/wheel/draw", { client_token: token, activity_code: code }); break; }
          catch (e) {
            if (e.restricted || dropped(e)) throw e;
            if ((e.code === 12330 || e.code === 12352) && !agreed) { agreed = true; await agree(code); continue; }
            if ((e.code === 12337 || e.code === 12338) && !busy) { busy = true; await sleep(2000); continue; }
            if (!drawQuietCodes.has(e.code)) result.errors.push(legacy(e.message));
            draw = null;
            break;
          }
        }
        if (!draw) break;
        result.draws++;
        result.earned += Number(draw.credit_amount) || 0;
        const prize = String(draw.prize_name || draw.prize_code || "").trim();
        if (prize) result.prizes.push(prize);
        balance = Number(draw.balance_after ?? Math.max(0, balance - 1)) || 0;
        if (balance > 0) await sleep(1500);
      }
    } catch (e) {
      if (e.restricted || dropped(e)) throw e;
    }
  }
  return result;
}
