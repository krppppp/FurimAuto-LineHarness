#!/usr/bin/env node
// 「料金を下げて続ける」（TB-5779）の月ごとの数。読み取りだけ（本番 D1 の SELECT と Stripe の GET）。
//   node scripts/furimauto/plan-down-monthly.mjs [開始月 例 2026-10]
// 鍵: ~/.config/furimauto/prod.env の STRIPE_LIVE_RESTRICTED_KEY（読むだけ）。名前や ID は出さない
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const from = process.argv[2] ?? '2026-10';
if (!/^\d{4}-\d{2}$/.test(from)) throw new Error('開始月は YYYY-MM');
const worker = fileURLToPath(new URL('../../apps/worker', import.meta.url));
const key = readFileSync(`${process.env.HOME}/.config/furimauto/prod.env`, 'utf8').match(/^STRIPE_LIVE_RESTRICTED_KEY=["']?([^"'\n]+)/m)[1];
const q = async (sql) => {
  const { stdout } = await run('npx', ['wrangler', 'd1', 'execute', 'line-crm-prod', '--env', 'prod', '--remote', '--json', '--command', sql], { cwd: worker, maxBuffer: 5e7 });
  return JSON.parse(stdout)[0].results;
};

const [taps, intents, cancels] = await Promise.all([
  q(`SELECT f.line_user_id u, m.content c, m.created_at t FROM messages_log m JOIN friends f ON f.id = m.friend_id WHERE m.direction='incoming' AND m.content IN ('【ボタン】料金を下げて続ける','【リッチメニュー】月額会員ページ') AND m.created_at >= '${from}-01'`),
  q(`SELECT line_user_id u, payload, used_at t FROM plan_builder_intents WHERE used_at >= '${from}-01' AND json_extract(payload,'$.kind')='downgrade'`),
  q(`SELECT line_user_id u, subscription_id s, canceled_at t, reason_code r FROM furim_cancellations WHERE canceled_at >= '${from}-01'`),
]);

const feedback = new Map();
let unreadable = 0;
for (let i = 0; i < cancels.length; i += 5) {
  await Promise.all(cancels.slice(i, i + 5).map(async (c) => {
    const res = await fetch(`https://api.stripe.com/v1/subscriptions/${c.s}`, { headers: { Authorization: `Bearer ${key}` } });
    if (res.status === 404) { unreadable++; return; } // 検証用など、本番 Stripe に無い契約
    if (!res.ok) throw new Error(`Stripe ${res.status}: 解約理由が読めない`);
    feedback.set(c.s, (await res.json()).cancellation_details?.feedback ?? null);
  }));
}
const isPrice = (c) => ['price', 'switched_tool'].includes(c.r) || ['too_expensive', 'switched_service'].includes(feedback.get(c.s));
const DAY = 86400000;
const opens = taps.filter((x) => x.c.startsWith('【ボタン】'));
// 案内から直接予約した人と、案内を開いて 7 日以内にプラン診断で下げた人
const viaPlanDown = (i) => JSON.parse(i.payload).source === 'plan-down' || opens.some((o) => o.u === i.u && Date.parse(i.t) >= Date.parse(o.t) && Date.parse(i.t) - Date.parse(o.t) <= 7 * DAY);
const uniq = (rows) => new Set(rows.map((r) => r.u)).size;
const now = Date.now();
const months = [...new Set([...taps, ...intents, ...cancels].map((r) => r.t.slice(0, 7)))].sort();
console.table(months.map((m) => {
  const inM = (rows) => rows.filter((r) => r.t.startsWith(m));
  const via = inM(intents).filter(viaPlanDown);
  const switched = via.filter((i) => JSON.parse(i.payload).effectiveDate * 1000 <= now);
  const stayed = switched.filter((i) => !cancels.some((c) => c.s === JSON.parse(i.payload).subscriptionId));
  return {
    月: m,
    会員ページを押した人: uniq(inM(taps).filter((t) => !t.c.startsWith('【ボタン】'))),
    案内を開いた人: uniq(inM(opens)),
    案内から下げる予約: uniq(via),
    替えて残っている人: uniq(stayed),
    切り替わり待ち: uniq(via.filter((i) => !switched.includes(i) && !cancels.some((c) => c.s === JSON.parse(i.payload).subscriptionId))),
    案内と関係なく下げた人: uniq(inM(intents).filter((i) => !viaPlanDown(i))),
    解約: inM(cancels).length,
    うち料金か乗り換え: inM(cancels).filter(isPrice).length,
  };
}));
if (unreadable) console.log(`Stripe に契約が無く、LINE のアンケートだけで見た解約: ${unreadable} 件`);
