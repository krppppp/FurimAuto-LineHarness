import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LineClient } from '@line-crm/line-sdk';
import { processStepDeliveries } from '../services/step-delivery.js';
import { furimTalk } from '../routes/furim-talk.js';
import { sendTalkReminders } from './talk.js';
import { STAFF_LINE_USER_ID } from './staff-notify.js';
import { TEST_LINE_IDS, EXCLUDED_LINE_IDS } from './segments.js';
// @ts-expect-error 型定義の無い mjs
import { buildSql, PAGE_URLS } from '../../../../scripts/step15-talk-invite-sql.mjs';

vi.mock('../services/liff-auth.js', () => ({ verifyCallerLineUserId: async (h?: string) => h?.replace('Bearer ', '') || null }));
vi.mock('../services/push-notify.js', () => ({ sendPushToAll: async () => {} }));

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../../packages/db/${p}`, import.meta.url).href), 'utf8');

const STEP15 = '80cd8895-3d2e-449e-a889-e8dd889890f6';
const flex = (alt: string, uri = 'https://example.com') => ({ type: 'flex', altText: alt, contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', contents: [{ type: 'button', action: { type: 'uri', label: '選ぶ', uri } }] } } });
const BASE = '今の通';
const INVITE = '誘い';
const MEET = 'https://meet.google.com/aaa-bbbb-ccc';
// 友だち追加 2/1（月）→ 9 日後は 2/10（水）→ 選べるのは 2/11（木）〜2/14（日）。木 20:00 だけが当たる
const ADDED = '2027-02-01T12:00:00.000+09:00';
const NOW = '2027-02-10T09:01:00+09:00';
const THU = '2027-02-11T20:00:00+09:00';

type Person = { customer?: Record<string, unknown> | null; runs?: number; options?: string; added?: string; following?: number; step?: string; order?: number };

function setup(opts: { enabled?: number; settings?: string } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  const schema = read('schema.sql');
  const table = (sql: string, name: string) => sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`))![0];
  for (const t of ['scenarios', 'scenario_steps', 'friend_scenarios', 'messages_log', 'tags', 'friend_tags', 'account_settings']) sqlite.exec(table(schema, t));
  const add = (t: string, col: string) => {
    const has = (sqlite.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((c) => c.name === col);
    if (!has) sqlite.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`);
  };
  for (const c of ['condition_type', 'condition_value', 'next_step_on_false']) add('scenario_steps', c);
  add('scenarios', 'delivery_mode');
  add('friend_scenarios', 'day_zero_at');
  sqlite.exec('CREATE TABLE friends (id TEXT PRIMARY KEY, line_user_id TEXT, display_name TEXT, user_id TEXT, line_account_id TEXT, is_following INTEGER, metadata TEXT)');
  sqlite.exec(read('migrations/068_furim_customers.sql'));
  for (const c of ['subscription_id', 'subscription_end_at', 'plan_label', 'trial_campaign_at']) add('furim_customers', c);
  sqlite.exec(table(read('migrations/069_furim_stage2.sql'), 'furim_payments'));
  sqlite.exec(table(read('migrations/071_furim_ext_api.sql'), 'furim_execution_logs'));
  sqlite.exec(read('migrations/097_furim_step_swap.sql'));
  sqlite.exec(read('migrations/099_furim_talk.sql'));

  sqlite.exec("INSERT INTO scenarios (id, name, trigger_type, is_active, delivery_mode) VALUES ('s', '統合版', 'manual', 1, 'elapsed')");
  const step = sqlite.prepare("INSERT INTO scenario_steps (id, scenario_id, step_order, message_type, message_content, offset_days, delivery_time) VALUES (?, 's', ?, 'flex', ?, ?, '09:00')");
  for (const [id, order, day] of [['st14', 14, 8], [STEP15, 15, 9], ['st16', 16, 10]] as const) step.run(id, order, JSON.stringify(flex(BASE)), day);
  sqlite.exec(buildSql('prod', JSON.stringify(flex(INVITE, '{booking_url}'))));
  sqlite.prepare('UPDATE furim_talk_settings SET enabled = ?, meet_url = ?').run(opts.enabled ?? 1, MEET);
  if (opts.settings) sqlite.exec(`UPDATE furim_talk_settings SET ${opts.settings}`);

  const failOn: RegExp[] = [];
  const prepare = (sql: string) => {
    const guard = () => { if (failOn.some((r) => r.test(sql))) throw new Error('D1_ERROR: 落とした'); };
    const bound = (args: unknown[]) => ({
      run: async () => { guard(); return { meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }; },
      first: async () => { guard(); return (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null; },
      all: async () => { guard(); return { results: sqlite.prepare(sql).all(...(args as never[])) }; },
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  const db = { prepare } as unknown as D1Database;

  // LINE の送信口。同じ再送キーは 1 回しか届かない
  const delivered: Array<{ to: string; text: string }> = [];
  const keys = new Set<string>();
  const line = { fail: undefined as undefined | ((text: string) => void), after: undefined as undefined | (() => void) };
  vi.spyOn(LineClient.prototype, 'pushMessage').mockImplementation((async (to: string, messages: Array<{ altText?: string; text?: string }>, o?: { retryKey?: string }) => {
    expect(messages).toHaveLength(1);
    const text = messages[0].altText ?? messages[0].text ?? '';
    line.fail?.(text);
    if (o?.retryKey && keys.has(o.retryKey)) return;
    if (o?.retryKey) keys.add(o.retryKey);
    delivered.push({ to, text });
    line.after?.();
  }) as never);
  const client = new LineClient('x');

  const person = (u: string, p: Person = {}) => {
    const added = p.added ?? ADDED;
    sqlite.prepare("INSERT INTO friends VALUES (?, ?, '名前', NULL, NULL, ?, '{}')").run(`f-${u}`, u, p.following ?? 1);
    sqlite
      .prepare("INSERT INTO friend_scenarios (id, friend_id, scenario_id, current_step_order, status, started_at, next_delivery_at) VALUES (?, ?, 's', ?, 'active', ?, '2027-02-10T09:00:00.000+09:00')")
      .run(`fs-${u}`, `f-${u}`, p.order ?? 14, added);
    if (p.customer !== null) {
      const c = { key_code: '2weektrial_x', device_activated: 1, subscription_end_at: '2027-02-16T12:00:00+09:00', plan_label: null, subscription_id: null, survey_answer: 'YouTube', stripe_customer_id: null, trial_campaign_at: null, ...p.customer };
      sqlite.prepare(`INSERT INTO furim_customers (line_user_id, ${Object.keys(c).join(',')}, created_at, updated_at) VALUES (?, ${Object.keys(c).map(() => '?').join(',')}, 'x', 'x')`).run(u, ...(Object.values(c) as never[]));
    }
    for (let i = 0; i < (p.runs ?? 0); i++) sqlite.prepare("INSERT INTO furim_execution_logs (id, line_user_id, options, dedupe_key, payload, created_at) VALUES (?, ?, ?, ?, '{}', 'x')").run(crypto.randomUUID(), u, p.options ?? '{"m_relist":true}', crypto.randomUUID());
  };
  const run = () => processStepDeliveries(db, client);
  const got = (u: string) => delivered.filter((d) => d.to === u).map((d) => d.text);
  const reason = (u: string) => (sqlite.prepare('SELECT variant, reason FROM furim_step_swap_sends WHERE friend_id = ?').get(`f-${u}`) as { variant: string; reason: string } | undefined)?.reason;
  const req = async (u: string | null, path: string, body?: unknown) => {
    const res = await furimTalk.request(path, { method: body ? 'POST' : 'GET', headers: { ...(u ? { Authorization: `Bearer ${u}` } : {}), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, { DB: db, LIFF_URL: PAGE_URLS.prod, LINE_CHANNEL_ACCESS_TOKEN: 'x' });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const view = async (u: string) => (await req(u, '/api/liff/talk')).body;
  const book = (u: string, startsAt = THU) => req(u, '/api/liff/talk/book', { startsAt });
  const cancel = (u: string) => req(u, '/api/liff/talk/cancel', {});
  const invited = async (...us: string[]) => { for (const u of us) person(u); await run(); };
  const fillMonth = (n: number, month = '2027-02') => {
    for (let i = 0; i < n; i++) sqlite.prepare("INSERT INTO furim_talk_bookings (id, invite_no, starts_at, booked_at) VALUES (?, ?, ?, 'x')").run(`x${month}${i}`, Number(month.slice(5)) * 1000 + i, `${month}-${String(i + 15).padStart(2, '0')}T07:00:00+09:00`);
  };
  const active = () => (sqlite.prepare("SELECT COUNT(*) n FROM furim_talk_bookings WHERE status <> 'cancelled'").get() as { n: number }).n;
  return { sqlite, db, client, failOn, line, delivered, person, run, got, reason, req, view, book, cancel, invited, fillMonth, active };
}

const at = (s: string) => vi.setSystemTime(new Date(s));
beforeEach(() => {
  vi.stubEnv('TZ', 'UTC');
  vi.useFakeTimers({ toFake: ['Date'] });
  at(NOW);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('誘う相手', () => {
  it.each([
    ['0 回', {}],
    ['2 回', { runs: 2 }],
    ['予約で 2 回動かした', { runs: 2, options: '{"isReservation":true}' }],
  ])('合う人（%s）には誘いだけが 1 通届く', async (_n, p) => {
    const t = setup();
    t.person('U1', p);
    await t.run();
    expect(t.got('U1')).toEqual([INVITE]);
    expect(t.reason('U1')).toBe('match');
    const next = t.sqlite.prepare('SELECT current_step_order o, substr(next_delivery_at, 1, 13) h FROM friend_scenarios').get() as { o: number; h: string };
    expect({ ...next }).toEqual({ o: 15, h: '2027-02-11T09' });
  });

  it.each<[string, Person, string]>([
    ['有料プランの人', { customer: { plan_label: 'PBプラン:x' } }, 'paid'],
    ['定期契約の人', { customer: { subscription_id: 'sub_1' } }, 'paid'],
    ['3 回以上の人', { runs: 3 }, 'used'],
    ['予約で 3 回動かした人', { runs: 3, options: '{"isReservation":true}' }, 'used'],
    ['キーコードを使い始めていない人', { customer: { device_activated: 0 } }, 'key_inactive'],
    ['お試しが切れた人', { customer: { subscription_end_at: '2027-02-10T09:00:00+09:00' } }, 'expired'],
    ['14 日のお試しでない人', { customer: { key_code: '1weektrial_x' } }, 'other_trial'],
    ['サブアカウント', { customer: { survey_answer: 'サブアカウント' } }, 'internal'],
    ['顧客の行が無い人', { customer: null }, 'no_customer'],
    ['友だち追加から 8 日目の人', { added: '2027-02-02T12:00:00.000+09:00' }, 'not_day'],
    ['友だち追加から 10 日目の人', { added: '2027-01-31T12:00:00.000+09:00' }, 'not_day'],
    ['お試しが枠より先に終わる人', { customer: { subscription_end_at: '2027-02-11T20:29:00+09:00' } }, 'no_slot'],
  ])('%sには今の通だけが 1 通届き、予約もできない', async (_n, p, reason) => {
    const t = setup();
    t.person('U1', p);
    await t.run();
    expect(t.got('U1')).toEqual([BASE]);
    expect(t.reason('U1')).toBe(reason);
    expect(await t.view('U1')).toEqual({ state: 'not_invited' });
    expect((await t.book('U1')).status).toBe(403);
    expect(t.active()).toBe(0);
  });

  it('支払いの記録がある人には今の通だけが届く（LINE の番号・Stripe の番号のどちらで付いていても）', async () => {
    const t = setup();
    t.person('U1');
    t.person('U2', { customer: { stripe_customer_id: 'cus_2' } });
    t.sqlite.exec("INSERT INTO furim_payments (invoice_id, line_user_id, stripe_customer_id, actual_paid_amount, created_at) VALUES ('a', 'U1', NULL, 500, 'x'), ('b', NULL, 'cus_2', 500, 'x')");
    await t.run();
    expect([t.got('U1'), t.got('U2'), t.reason('U1'), t.reason('U2')]).toEqual([[BASE], [BASE], 'paid', 'paid']);
  });

  it('社内用・検証用のアカウントには今の通が届く', async () => {
    const t = setup();
    const ids = [[...EXCLUDED_LINE_IDS][0], [...TEST_LINE_IDS][0]];
    ids.forEach((u) => t.person(u));
    await t.run();
    expect(ids.map((u) => [t.got(u), t.reason(u)])).toEqual([[[BASE], 'internal'], [[BASE], 'internal']]);
  });

  it('ブロックした人には何も届かない', async () => {
    const t = setup();
    t.person('U1', { following: 0 });
    await t.run();
    expect(t.delivered).toEqual([]);
  });

  it.each([
    ['空き枠が埋まっている', "INSERT INTO furim_talk_bookings (id, invite_no, starts_at, booked_at) VALUES ('x', 99, '2027-02-11T20:00:00+09:00', 'x')"],
    ['その日を休みにした', `UPDATE furim_talk_settings SET closed_dates = '["2027-02-11"]'`],
    ['枠の曜日が 10〜13 日目に当たらない', `UPDATE furim_talk_settings SET slots = '[{"dow":1,"time":"20:00"}]'`],
  ])('%sときは今の通だけが届く', async (_n, sql) => {
    const t = setup();
    t.sqlite.exec(sql);
    t.person('U1');
    await t.run();
    expect([t.got('U1'), t.reason('U1')]).toEqual([[BASE], 'no_slot']);
  });

  it('月 8 枠が埋まっているときは今の通だけが届く', async () => {
    const t = setup();
    t.fillMonth(8);
    t.person('U1');
    await t.run();
    expect([t.got('U1'), t.reason('U1')]).toEqual([[BASE], 'no_slot']);
  });

  it.each([
    ['顧客', /FROM furim_customers/], ['支払い', /FROM furim_payments/], ['自動化', /FROM furim_execution_logs/], ['設定', /FROM furim_talk_settings/],
    ['予約', /FROM furim_talk_bookings/], ['誘いの記録', /INTO furim_talk_invites/], ['入れ替えの記録', /furim_step_swap_sends/],
  ])('%sの読み書きに失敗した人にも今の通が 1 通届き、誘った人に数えない', async (_n, re) => {
    const t = setup();
    t.person('U1');
    t.failOn.push(re);
    await t.run();
    expect(t.got('U1')).toEqual([BASE]);
    t.failOn.length = 0;
    expect(await t.view('U1')).toEqual({ state: 'not_invited' });
    expect((await t.req(null, '/api/furim/talk')).body.counts.invited).toBe(0);
  });

  it.each([['止めている', 'enabled = 0'], ['Meet の URL が空', 'meet_url = NULL'], ['誘いの文が空', 'message_content = NULL'], ['誘いの文が壊れている', "message_content = '{'"], ['枠の設定が壊れている', "slots = 'x'"]])('%sときは合う人にも今の通だけが届く', async (_n, settings) => {
    const t = setup({ settings });
    t.person('U1');
    await t.run();
    expect(t.got('U1')).toEqual([BASE]);
    expect(t.sqlite.prepare('SELECT COUNT(*) n FROM furim_talk_invites').get()).toMatchObject({ n: 0 });
  });

  it('migration を入れただけなら止まっていて、文を入れ直しても開始・停止は変わらない', async () => {
    const t = setup();
    t.sqlite.exec('DROP TABLE furim_talk_settings');
    t.sqlite.exec(read('migrations/099_furim_talk.sql'));
    const row = () => t.sqlite.prepare('SELECT enabled, meet_url, message_content, monthly_cap FROM furim_talk_settings').get();
    expect(row()).toMatchObject({ enabled: 0, meet_url: null, message_content: null, monthly_cap: 8 });
    t.sqlite.exec(buildSql('prod', JSON.stringify(flex(INVITE, '{booking_url}'))));
    expect(row()).toMatchObject({ enabled: 0 });
  });
});

describe('1 人 1 回', () => {
  it('2 回走らせても・同時に走らせても 1 通だけ', async () => {
    const t = setup();
    t.person('U1');
    await Promise.all([t.run(), t.run()]);
    await t.run();
    expect(t.got('U1')).toEqual([INVITE]);
  });

  it.each([['条件が変わっても', "UPDATE furim_customers SET plan_label = 'PBプラン:x'"], ['止めても', 'UPDATE furim_talk_settings SET enabled = 0']])('届いた直後に落ちて送り直しても、%s 2 通目は届かない', async (_n, sql) => {
    const t = setup();
    t.person('U1');
    t.line.after = () => { t.line.after = undefined; throw new Error('network'); };
    await t.run();
    t.sqlite.exec(sql);
    t.sqlite.exec("UPDATE friend_scenarios SET status = 'active'");
    await t.run();
    expect(t.got('U1')).toEqual([INVITE]);
  });

  it('届く前に落ちたら、送り直しで誘いが 1 通だけ届く', async () => {
    const t = setup();
    t.person('U1');
    t.line.fail = () => { t.line.fail = undefined; throw new Error('LINE API error: 500 x — '); };
    await t.run();
    expect([t.got('U1'), await t.view('U1')]).toEqual([[], { state: 'not_invited' }]);
    t.sqlite.exec("UPDATE friend_scenarios SET status = 'active'");
    await t.run();
    expect(t.got('U1')).toEqual([INVITE]);
    expect(await t.view('U1')).toEqual({ state: 'open', slots: [THU] });
  });

  it('LINE が誘いを 400 で断ったら今の通が届き、予約はできない', async () => {
    const t = setup();
    t.person('U1');
    t.line.fail = (x) => { if (x === INVITE) throw new Error('LINE API error: 400 Bad Request — '); };
    await t.run();
    expect([t.got('U1'), t.reason('U1'), (await t.book('U1')).status]).toEqual([[BASE], 'rejected', 403]);
  });

  it('友だち追加し直してシナリオが最初から始まっても、2 回目の誘いは届かない', async () => {
    const t = setup();
    await t.invited('U1');
    t.sqlite.exec("INSERT INTO friend_scenarios (id, friend_id, scenario_id, current_step_order, status, started_at, next_delivery_at) SELECT 'again', friend_id, scenario_id, 14, 'active', started_at, '2027-02-10T09:00:00.000+09:00' FROM friend_scenarios");
    t.sqlite.exec("DELETE FROM friend_scenarios WHERE id <> 'again'");
    await t.run();
    expect(t.got('U1')).toEqual([INVITE, BASE]);
  });
});

describe('予約', () => {
  it('誘われた人だけが予約でき、本人と社内に 1 通ずつ知らせる。社内の知らせは番号だけ', async () => {
    const t = setup();
    await t.invited('U1');
    expect((await t.req(null, '/api/liff/talk')).status).toBe(401);
    expect((await t.book('U9')).status).toBe(403);
    expect((await t.book('U1')).body).toEqual({ state: 'booked', startsAt: THU, meetUrl: MEET });
    await t.book('U1');
    expect(t.active()).toBe(1);
    expect(t.got('U1')).toHaveLength(2);
    expect(t.got('U1')[1]).toContain('2月11日（木）20:00から30分');
    expect(t.got(STAFF_LINE_USER_ID)).toEqual([`30分の予約が入りました\n番号 1\n2月11日（木）20:00から30分\n${MEET}`]);
  });

  it('同じ枠を 2 人が同時に押しても 1 人だけ入り、もう 1 人には埋まったと返る', async () => {
    const t = setup();
    await t.invited('U1', 'U2');
    const r = await Promise.all([t.book('U1'), t.book('U2')]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(r.find((x) => x.status === 409)!.body).toEqual({ error: 'unavailable' });
    expect(t.active()).toBe(1);
    const loser = r[0].status === 409 ? 'U1' : 'U2';
    expect(await t.view(loser)).toEqual({ state: 'open', slots: [] });
  });

  it('1 人が 2 枠を同時に押しても 1 枠だけ', async () => {
    const t = setup({ settings: `slots = '[{"dow":4,"time":"20:00"},{"dow":6,"time":"15:00"}]'` });
    await t.invited('U1');
    const r = await Promise.all([t.book('U1'), t.book('U1', '2027-02-13T15:00:00+09:00')]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(t.active()).toBe(1);
  });

  it('月 7 枠のとき 2 人が別の枠を同時に押しても 8 枠を超えない。翌月は別に数える', async () => {
    const t = setup({ settings: `slots = '[{"dow":4,"time":"20:00"},{"dow":6,"time":"15:00"}]'` });
    t.fillMonth(7);
    t.fillMonth(8, '2027-03');
    await t.invited('U1', 'U2');
    const r = await Promise.all([t.book('U1'), t.book('U2', '2027-02-13T15:00:00+09:00')]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((t.sqlite.prepare("SELECT COUNT(*) n FROM furim_talk_bookings WHERE starts_at LIKE '2027-02%'").get() as { n: number }).n).toBe(8);
    expect(() => t.sqlite.exec('UPDATE furim_talk_settings SET monthly_cap = 9')).toThrow();
  });

  it('当日 11:59 までは予約でき、12:00 からはできない。範囲の外・枠に無い時刻もできない', async () => {
    const t = setup();
    await t.invited('U1');
    for (const x of ['2027-02-15T20:00:00+09:00', '2027-02-18T20:00:00+09:00', '2027-02-11T21:00:00+09:00', 'x']) expect((await t.book('U1', x)).status).toBe(409);
    at('2027-02-11T12:00:00+09:00');
    expect((await t.book('U1')).body).toEqual({ error: 'unavailable' });
    at('2027-02-11T11:59:59+09:00');
    expect((await t.book('U1')).status).toBe(200);
  });

  it('本人が取り消すと枠が空き、別の人が入れる。月の数にも数えない。始まった後は取り消せない', async () => {
    const t = setup();
    t.fillMonth(7);
    await t.invited('U1', 'U2');
    await t.book('U1');
    expect((await t.cancel('U2')).status).toBe(409);
    expect((await t.cancel('U1')).body).toEqual({ state: 'open', slots: [THU] });
    expect(t.got(STAFF_LINE_USER_ID)[1]).toContain('取り消されました\n番号 1');
    expect(t.got('U1')[2]).toContain('の予約を取り消しました');
    expect((await t.book('U2')).status).toBe(200);
    at(THU);
    expect((await t.cancel('U2')).status).toBe(409);
  });

  it('知らせの LINE が送れなくても予約は残る', async () => {
    const t = setup();
    await t.invited('U1');
    t.line.fail = () => { throw new Error('LINE API error: 500'); };
    expect((await t.book('U1')).status).toBe(200);
    expect(t.active()).toBe(1);
  });

  it('止めると新しい予約は止まり、入っている予約は見えて取り消せる', async () => {
    const t = setup();
    await t.invited('U1', 'U2');
    await t.book('U1');
    t.sqlite.exec('UPDATE furim_talk_settings SET enabled = 0');
    expect((await t.book('U2')).body).toEqual({ error: 'closed' });
    expect(await t.view('U2')).toEqual({ state: 'closed' });
    expect((await t.view('U1')).state).toBe('booked');
    expect((await t.cancel('U1')).body).toEqual({ state: 'closed' });
  });
});

describe('前日の知らせと数え方', () => {
  it('前日 18 時台に 1 通だけ。取り消した人・前日 18 時より後に予約した人には送らない', async () => {
    const t = setup({ settings: `slots = '[{"dow":4,"time":"19:00"},{"dow":4,"time":"20:00"},{"dow":4,"time":"21:00"}]'` });
    await t.invited('U1', 'U2', 'U3');
    await t.book('U1', '2027-02-11T19:00:00+09:00');
    await t.book('U2', '2027-02-11T20:00:00+09:00');
    await t.cancel('U2');
    const remind = () => sendTalkReminders(t.db, t.client, PAGE_URLS.prod);
    expect(await remind()).toBe(0);
    at('2027-02-10T18:01:00+09:00');
    await t.book('U3', '2027-02-11T21:00:00+09:00');
    expect((await Promise.all([remind(), remind()])).sort()).toEqual([0, 1]);
    at('2027-02-10T18:10:00+09:00');
    expect(await remind()).toBe(0);
    expect(t.delivered.filter((d) => d.text.startsWith('明日は')).map((d) => d.to)).toEqual(['U1']);
  });

  it('誘いが届いた日時・話し始めた日時・人数が番号で出る。LINE の番号や名前は出ない', async () => {
    const t = setup({ settings: `slots = '[{"dow":4,"time":"19:00"},{"dow":4,"time":"20:00"}]'` });
    await t.invited('U1', 'U2', 'U3');
    await t.book('U1');
    await t.book('U2', '2027-02-11T19:00:00+09:00');
    const app = async (id: string, body: unknown) => furimTalkAsOwner(t.db, id, body);
    const id = (no: number) => (t.sqlite.prepare('SELECT id FROM furim_talk_bookings WHERE invite_no = ?').get(no) as { id: string }).id;
    expect((await app(id(1), { status: 'attended', talkedAt: '2027-02-11T20:03:00+09:00' })).status).toBe(200);
    expect((await app(id(2), { status: 'no_show' })).status).toBe(200);
    expect((await app(id(2), { status: 'x' })).status).toBe(400);
    const { body } = await t.req(null, '/api/furim/talk');
    expect(body.counts).toEqual({ invited: 3, booked: 2, attended: 1, noShow: 1 });
    expect(body.items[0]).toMatchObject({ no: 1, status: 'attended' });
    expect(Date.parse(body.items[0].talked_at)).toBe(Date.parse('2027-02-11T20:03:00+09:00'));
    expect(body.items[0].invited_at).toMatch(/^2027-02-10T09:01/);
    expect(JSON.stringify(body)).not.toMatch(/"U\d|名前|line_user_id/);
  });
});

async function furimTalkAsOwner(db: D1Database, id: string, body: unknown) {
  const { Hono } = await import('hono');
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('staff' as never, { id: 's', name: 's', role: 'owner' } as never); await next(); });
  app.route('/', furimTalk as never);
  return app.request(`/api/furim/talk/bookings/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { DB: db });
}
