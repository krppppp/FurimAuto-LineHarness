import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { LineClient } from '@line-crm/line-sdk';
import { processStepDeliveries } from '../services/step-delivery.js';
// @ts-expect-error 型定義の無い mjs
import { buildSql, TEXT } from '../../../../scripts/step14-price-reserve-sql.mjs';
// @ts-expect-error 型定義の無い mjs
import { buildSql as buildDay1Sql, IMAGE, TEXT as DAY1_TEXT } from '../../../../scripts/step2-first-run-sql.mjs';

// @ts-expect-error 型定義の無い mjs
import { buildSql as buildKeySql, BUTTON_MESSAGE, TEXT as KEY_TEXT } from '../../../../scripts/step0-keycode-sql.mjs';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../../packages/db/${p}`, import.meta.url).href), 'utf8');

const STEP = '28b01035-9411-43d9-a0e0-6f02b80b2d22';
const DAY1_STEP = '4891d8a3-5726-41fa-8849-3fa69ffec0e6';
const KEY_STEP = 'b34b4c32-0af5-4ad4-aa91-ba7e47dfc0da';
const WORKER_URL = 'https://line-harness-prod.furimuato.workers.dev';
const NOW = new Date('2027-01-10T09:01:00+09:00');
const BASE = { type: 'flex', altText: '今の通', contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '今の通' }] } } };
const SWAP_ALT = TEXT.altText as string;

function setup(opts: { enabled?: number | null; content?: string; customer?: Record<string, unknown> | null; stepId?: string; day1?: boolean; min30?: boolean } = {}) {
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
  sqlite.exec('CREATE TABLE friends (id TEXT PRIMARY KEY, line_user_id TEXT, display_name TEXT, user_id TEXT, line_account_id TEXT, is_following INTEGER, metadata TEXT)');
  sqlite.exec(read('migrations/068_furim_customers.sql'));
  for (const c of ['subscription_id', 'subscription_end_at', 'plan_label']) add('furim_customers', c);
  sqlite.exec(table(read('migrations/069_furim_stage2.sql'), 'furim_payments'));
  sqlite.exec(table(read('migrations/071_furim_ext_api.sql'), 'furim_execution_logs'));
  sqlite.exec(read('migrations/097_furim_step_swap.sql'));

  sqlite.exec("INSERT INTO scenarios (id, name, trigger_type, is_active, delivery_mode) VALUES ('s', '統合版', 'manual', 1, 'elapsed')");
  const step = sqlite.prepare("INSERT INTO scenario_steps (id, scenario_id, step_order, message_type, message_content, offset_days, delivery_time) VALUES (?, 's', ?, 'flex', ?, ?, ?)");
  const base = JSON.stringify(BASE);
  if (opts.min30) sqlite.prepare("INSERT INTO scenario_steps (id, scenario_id, step_order, message_type, message_content, offset_days, offset_minutes) VALUES (?, 's', 0, 'flex', ?, 0, 30)").run(KEY_STEP, base);
  step.run('st1', 1, base, 1, '09:00');
  step.run(DAY1_STEP, 2, base, 1, '13:00');
  step.run('st3', 3, base, 2, '09:00');
  step.run('st13', 13, base, 7, '09:00');
  step.run(opts.stepId ?? STEP, 14, base, 8, '09:00');
  step.run('st15', 15, base, 9, '09:00');
  sqlite.exec("INSERT INTO friends VALUES ('f1', 'U1', '名前', NULL, NULL, 1, '{}')");
  sqlite.exec("INSERT INTO friend_scenarios (id, friend_id, scenario_id, current_step_order, status, started_at, next_delivery_at) VALUES ('fs1', 'f1', 's', 13, 'active', '2027-01-02T12:00:00.000+09:00', '2027-01-10T09:00:00.000+09:00')");
  if (opts.day1) sqlite.exec("UPDATE friend_scenarios SET current_step_order = 1, started_at = '2027-01-09T12:00:00.000+09:00', next_delivery_at = '2027-01-10T13:00:00.000+09:00'");
  if (opts.min30) sqlite.exec("UPDATE friend_scenarios SET current_step_order = -1, started_at = '2027-01-10T12:30:00.000+09:00', next_delivery_at = '2027-01-10T13:00:00.000+09:00'");
  if (opts.customer !== null) {
    const c = { key_code: '2weektrial_x', device_activated: 1, subscription_end_at: '2027-01-16T12:00:00+09:00', plan_label: null, subscription_id: null, survey_answer: 'YouTube', key_code_issued: 0, ...opts.customer };
    sqlite.prepare("INSERT INTO furim_customers (line_user_id, key_code, device_activated, subscription_end_at, plan_label, subscription_id, survey_answer, key_code_issued, created_at, updated_at) VALUES ('U1', ?, ?, ?, ?, ?, ?, ?, 'x', 'x')").run(...(Object.values(c) as never[]));
  }
  if (opts.enabled !== null) {
    sqlite.exec(opts.min30 ? buildKeySql('prod') : opts.day1 ? buildDay1Sql('prod', 'abc1234') : buildSql('prod', 'abc1234'));
    sqlite.prepare('UPDATE furim_step_swaps SET enabled = ?').run(opts.enabled ?? 1);
    if (opts.content !== undefined) sqlite.prepare('UPDATE furim_step_swaps SET message_content = ?').run(opts.content);
  }

  const sqls: string[] = [];
  const failOn: RegExp[] = [];
  const prepare = (sql: string) => {
    sqls.push(sql);
    const guard = () => { if (failOn.some((r) => r.test(sql))) throw new Error('D1_ERROR: 落とした'); };
    const bound = (args: unknown[]) => ({
      run: async () => { guard(); return { meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }; },
      first: async () => { guard(); return (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null; },
      all: async () => { guard(); return { results: sqlite.prepare(sql).all(...(args as never[])) }; },
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  // LINE 側: 同じ再送キーは 1 回しか届かない（2 回目は 409 を成功扱い）
  const delivered: string[] = [];
  const keys = new Set<string>();
  const calls: Array<{ alt: string; key?: string }> = [];
  const line = { before: undefined as undefined | ((alt: string) => void), after: undefined as undefined | (() => void) };
  const client = {
    pushMessage: async (_to: string, messages: Array<{ altText: string }>, o?: { retryKey?: string }) => {
      expect(messages).toHaveLength(1);
      calls.push({ alt: messages[0].altText, key: o?.retryKey });
      line.before?.(messages[0].altText);
      if (o?.retryKey && keys.has(o.retryKey)) return;
      if (o?.retryKey) keys.add(o.retryKey);
      delivered.push(messages[0].altText);
      line.after?.();
    },
  } as unknown as LineClient;
  const run = () => processStepDeliveries({ prepare } as unknown as D1Database, client, opts.day1 || opts.min30 ? WORKER_URL : undefined);
  const log = (n: number, options: string | null = '{"m_relist":true}') => {
    for (let i = 0; i < n; i++) sqlite.prepare("INSERT INTO furim_execution_logs (id, line_user_id, options, dedupe_key, payload, created_at) VALUES (?, 'U1', ?, ?, '{}', 'x')").run(crypto.randomUUID(), options, crypto.randomUUID());
  };
  const progress = () => sqlite.prepare("SELECT current_step_order o, status, substr(next_delivery_at, 1, 13) h FROM friend_scenarios").get() as { o: number; status: string; h: string };
  const record = () => sqlite.prepare('SELECT variant, reason, sent_at IS NOT NULL AS sent FROM furim_step_swap_sends').all().map((r) => ({ ...(r as object) }));
  const unstick = () => sqlite.exec("UPDATE friend_scenarios SET status = 'active'");
  return { sqlite, sqls, failOn, delivered, calls, line, run, log, progress, record, unstick };
}

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC'); // 配信日時の計算は Worker（UTC）で動く前提
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const NEXT = { o: 14, status: 'active', h: '2027-01-11T09' };

describe('8 日後の通の入れ替え', () => {
  it('条件に合う人には入れ替えた文だけが届き、次の日へ進む', async () => {
    const t = setup();
    t.log(2);
    await t.run();
    expect(t.delivered).toEqual([SWAP_ALT]);
    expect(t.record()).toEqual([{ variant: 'swap', reason: 'match', sent: 1 }]);
    expect(t.progress()).toEqual(NEXT);
    const logged = t.sqlite.prepare('SELECT scenario_step_id s, content c FROM messages_log').all() as Array<{ s: string; c: string }>;
    expect(logged).toHaveLength(1);
    expect(logged[0].s).toBe(STEP);
    expect(logged[0].c).toContain('チェックボックスで選択');
    expect(logged[0].c).toContain('/t/abc1234?f=f1');
  });

  it.each([
    ['顧客の行が無い', null, 'no_customer'],
    ['キーコードを有効にしていない', { device_activated: 0 }, 'key_inactive'],
    ['キーコードが無い', { key_code: '' }, 'key_inactive'],
    ['お試しが切れている', { subscription_end_at: '2027-01-10T09:00:00+09:00' }, 'expired'],
    ['有料プランに入っている', { plan_label: 'PBプラン:メルカリ 基本プラン' }, 'paid'],
    ['定期契約がある', { subscription_id: 'sub_1' }, 'paid'],
    ['サブアカウント', { survey_answer: 'サブアカウント' }, 'internal'],
  ])('%s人には今の通だけが届く', async (_n, customer, reason) => {
    const t = setup({ customer });
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason, sent: 1 }]);
    expect(t.progress()).toEqual(NEXT);
  });

  it('自動化 3 回・予約の実行 1 回・支払い済みの人には今の通だけが届く', async () => {
    const used = setup();
    used.log(3);
    await used.run();
    expect([used.delivered, used.record()]).toEqual([['今の通'], [{ variant: 'base', reason: 'used', sent: 1 }]]);
    const reserved = setup();
    reserved.log(1, '{"isReservation":true,"m_changePrice":["-100","円","300","0"]}');
    await reserved.run();
    expect([reserved.delivered, reserved.record()]).toEqual([['今の通'], [{ variant: 'base', reason: 'reserved', sent: 1 }]]);
    const paid = setup();
    paid.sqlite.exec("INSERT INTO furim_payments (invoice_id, line_user_id, actual_paid_amount, created_at) VALUES ('in', 'U1', 500, 'x')");
    await paid.run();
    expect([paid.delivered, paid.record()]).toEqual([['今の通'], [{ variant: 'base', reason: 'paid', sent: 1 }]]);
  });

  it.each([['顧客', /FROM furim_customers/], ['支払い', /FROM furim_payments/], ['自動化', /FROM furim_execution_logs/]])('%sの読み取りに失敗したら今の通だけが届く', async (_n, re) => {
    const t = setup();
    t.failOn.push(re);
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'error', sent: 1 }]);
    expect(t.progress()).toEqual(NEXT);
  });

  it('表が無い（migration 前）・記録できないときも今の通だけが届く', async () => {
    for (const re of [/furim_step_swap/, /furim_step_swap_sends/]) {
      const t = setup();
      t.failOn.push(re);
      await t.run();
      expect(t.delivered).toEqual(['今の通']);
      expect(t.progress()).toEqual(NEXT);
    }
  });

  it.each([['壊れた JSON', '{'], ['Flex でない', '{"type":"text"}'], ['名前の差し込みで壊れる', '{"type":"flex","altText":"x","contents":{"type":"bubble","body":"{{name}}"}}']])('入れ替える文が%sなら今の通だけが届く', async (_n, content) => {
    const t = setup({ content });
    if (content.includes('{{name}}')) t.sqlite.exec(`UPDATE friends SET display_name = 'a"b'`);
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'error', sent: 1 }]);
  });

  it.each([['止めている', 0], ['まだ行が無い', null]])('%sときは条件に合う人にも今の通だけが届き、判定も記録もしない', async (_n, enabled) => {
    const t = setup({ enabled });
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([]);
    expect(t.sqls.some((s) => /furim_customers|furim_execution_logs/.test(s))).toBe(false);
    expect(t.progress()).toEqual(NEXT);
  });

  it('差し込む SQL は止めた状態で入り、入れ直しても開始・停止を変えない', () => {
    const t = setup({ enabled: null });
    const enabled = () => (t.sqlite.prepare('SELECT enabled FROM furim_step_swaps').get() as { enabled: number }).enabled;
    t.sqlite.exec(buildSql('prod', 'abc1234'));
    expect(enabled()).toBe(0);
    t.sqlite.exec('UPDATE furim_step_swaps SET enabled = 1');
    t.sqlite.exec(buildSql('prod', 'zzz9999'));
    expect(enabled()).toBe(1);
  });

  it('ほかの日の通では何も読まず、再送キーも付けない', async () => {
    const t = setup({ stepId: 'other' });
    await t.run();
    expect(t.calls).toEqual([{ alt: '今の通', key: undefined }]);
    expect(t.sqls.some((s) => s.includes('furim_step_swap'))).toBe(false);
  });
});

describe('翌日 13:00 の通の入れ替え', () => {
  const NEXT_DAY1 = { o: 2, status: 'active', h: '2027-01-11T09' };
  beforeEach(() => vi.setSystemTime(new Date('2027-01-10T13:01:00+09:00')));

  it('まだ 0 回の人には新しい文だけが届き、画像の URL は書き換わらず、次の日へ進む', async () => {
    const t = setup({ day1: true });
    await t.run();
    expect(t.delivered).toEqual([DAY1_TEXT.altText]);
    expect(t.record()).toEqual([{ variant: 'swap', reason: 'match', sent: 1 }]);
    expect(t.progress()).toEqual(NEXT_DAY1);
    const logged = t.sqlite.prepare('SELECT scenario_step_id s, content c FROM messages_log').all() as Array<{ s: string; c: string }>;
    expect(logged.map((l) => l.s)).toEqual([DAY1_STEP]);
    expect(logged[0].c.split(IMAGE)).toHaveLength(3);
    expect(logged[0].c.match(/\/t\/[^"]*/g)).toEqual(['/t/abc1234?f=f1']);
    await t.run();
    expect(t.delivered).toHaveLength(1);
  });

  it('1 回でも動かした人には今の通だけが届く', async () => {
    const t = setup({ day1: true });
    t.log(1);
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'used', sent: 1 }]);
    expect(t.progress()).toEqual(NEXT_DAY1);
  });

  it.each([
    ['読み取りに失敗した', {}, /FROM furim_execution_logs/, 'error'],
    ['顧客の行が無い', { customer: null }, null, 'no_customer'],
    ['キーコードを有効にしていない', { customer: { device_activated: 0 } }, null, 'key_inactive'],
    ['有料プランに入っている', { customer: { plan_label: 'PBプラン:x' } }, null, 'paid'],
  ])('%s人には今の通だけが届く', async (_n, opts, fail, reason) => {
    const t = setup({ day1: true, ...opts });
    if (fail) t.failOn.push(fail);
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason, sent: 1 }]);
    expect(t.progress()).toEqual(NEXT_DAY1);
  });

  it('止めているときは 0 回の人にも今の通だけが届く', async () => {
    const t = setup({ day1: true, enabled: 0 });
    await t.run();
    expect([t.delivered, t.record(), t.progress()]).toEqual([['今の通'], [], NEXT_DAY1]);
  });
});

describe('友だち追加の 30 分後の通の入れ替え', () => {
  const NEXT_KEY = { o: 0, status: 'active', h: '2027-01-11T09' };
  const min30 = (customer?: Record<string, unknown> | null, enabled?: number) =>
    setup({ min30: true, enabled, customer: customer === null ? null : { device_activated: 0, ...customer } });
  beforeEach(() => vi.setSystemTime(new Date('2027-01-10T13:01:00+09:00')));

  it('未発行の人には新しい文だけが 1 通届き、ボタンはキーコード発行を送り、次の日へ進む', async () => {
    const t = min30();
    await t.run();
    expect(t.delivered).toEqual([KEY_TEXT.altText]);
    expect(t.record()).toEqual([{ variant: 'swap', reason: 'match', sent: 1 }]);
    expect(t.progress()).toEqual(NEXT_KEY);
    const logged = t.sqlite.prepare('SELECT scenario_step_id s, content c FROM messages_log').all() as Array<{ s: string; c: string }>;
    expect(logged.map((l) => l.s)).toEqual([KEY_STEP]);
    expect(logged[0].c).toContain(BUTTON_MESSAGE);
    expect(logged[0].c).not.toContain('アンケート');
    await t.run();
    expect(t.delivered).toHaveLength(1);
  });

  it.each([
    ['発行済みの', { key_code_issued: 1 }, 'issued'],
    ['発行して使い始めた', { key_code_issued: 1, device_activated: 1 }, 'issued'],
    ['顧客の行が無い', null, 'no_customer'],
    ['キーコードがまだ作られていない', { key_code: '' }, 'key_inactive'],
    ['お試しが切れている', { subscription_end_at: '2027-01-10T09:00:00+09:00' }, 'expired'],
    ['有料プランに入っている', { plan_label: 'PBプラン:x' }, 'paid'],
    ['サブアカウントの', { survey_answer: 'サブアカウント' }, 'internal'],
  ])('%s人には今の通だけが 1 通届く', async (_n, customer, reason) => {
    const t = min30(customer);
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason, sent: 1 }]);
    expect(t.progress()).toEqual(NEXT_KEY);
  });

  it('読み取りに失敗したら今の通だけが届く', async () => {
    const t = min30();
    t.failOn.push(/FROM furim_customers/);
    await t.run();
    expect([t.delivered, t.record(), t.progress()]).toEqual([['今の通'], [{ variant: 'base', reason: 'error', sent: 1 }], NEXT_KEY]);
  });

  it('止めているときは未発行の人にも今の通だけが届く', async () => {
    const t = min30({}, 0);
    await t.run();
    expect([t.delivered, t.record(), t.progress()]).toEqual([['今の通'], [], NEXT_KEY]);
  });

  it('ブロックしている人には何も届かない', async () => {
    const t = min30();
    t.sqlite.exec('UPDATE friends SET is_following = 0');
    await t.run();
    expect([t.delivered, t.record()]).toEqual([[], []]);
  });
});

describe('送り直し', () => {
  it('届いた直後に落ちても、送り直しで 2 通目は届かない（条件が変わっても・止めても）', async () => {
    for (const change of ["UPDATE furim_customers SET plan_label = 'PBプラン:x'", 'UPDATE furim_step_swaps SET enabled = 0']) {
      const t = setup();
      t.line.after = () => { t.line.after = undefined; throw new Error('network'); };
      await t.run();
      expect(t.progress().status).toBe('delivering');
      t.sqlite.exec(change);
      t.unstick();
      await t.run();
      expect(t.calls).toHaveLength(2);
      expect(t.delivered).toEqual([SWAP_ALT]);
      expect(t.progress()).toEqual(NEXT);
    }
  });

  it('届く前に落ちたら、次の回に決めた方が 1 通だけ届く', async () => {
    const t = setup();
    t.line.before = () => { t.line.before = undefined; throw new Error('LINE API error: 500 x — '); };
    await t.run();
    expect([t.delivered, t.record()]).toEqual([[], [{ variant: 'swap', reason: 'match', sent: 0 }]]);
    t.unstick();
    await t.run();
    expect([t.delivered, t.record()]).toEqual([[SWAP_ALT], [{ variant: 'swap', reason: 'match', sent: 1 }]]);
  });

  it('入れ替えた文を LINE が 400 で断ったら、その場で今の通を送る', async () => {
    const t = setup();
    t.line.before = (alt) => { if (alt === SWAP_ALT) throw new Error('LINE API error: 400 Bad Request — '); };
    await t.run();
    expect(t.delivered).toEqual(['今の通']);
    expect(t.record()).toEqual([{ variant: 'base', reason: 'rejected', sent: 1 }]);
    expect(t.progress()).toEqual(NEXT);
  });
});
