import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// TB-7068: 実際の webhook を手元の D1 相当で動かし、押したボタンごとに LINE へ渡る返事を見る
const line = vi.hoisted(() => ({ getProfile: vi.fn(), replyMessage: vi.fn(), pushMessage: vi.fn(), linkRichMenuToUser: vi.fn() }));
vi.mock('@line-crm/line-sdk', async () => {
  const actual = await vi.importActual<typeof import('@line-crm/line-sdk')>('@line-crm/line-sdk');
  return { ...actual, verifySignature: vi.fn().mockResolvedValue(true), LineClient: vi.fn().mockImplementation(() => line) };
});
vi.mock('@line-crm/db', async () => {
  const actual = await vi.importActual<typeof import('@line-crm/db')>('@line-crm/db');
  return { ...actual, getLineAccounts: vi.fn().mockResolvedValue([]) };
});
vi.mock('../services/event-bus.js', () => ({ fireEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/push-notify.js', () => ({ notifyStaffOfIncomingMessage: vi.fn().mockResolvedValue(undefined) }));

import { KEYCODE_NUDGE_SETTING, KEYCODE_NUDGE_TEXT, KEYCODE_NUDGE_TIMEOUT_MS, buildKeycodeNudge, keycodeNudgeButton } from '../furim/keycode-nudge.js';
import { RICHMENU_COMMANDS } from '../furim/bot-routed-message.js';
import { EXCLUDED_LINE_IDS } from '../furim/segments.js';
import { webhook } from './webhook.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../../../packages/db/${p}`, import.meta.url).href), 'utf8');
const M = '【リッチメニュー】';
const VIDEO = '【ボタン】[簡単解説1分動画]値段変更(ワンバイワン)';
const SURVEY = '【ボタン】アンケート回答:YouTube';
const NUDGE_ALT = KEYCODE_NUDGE_TEXT.altText;

type Msg = { type: string; altText?: string };
type Opts = { customer?: Record<string, unknown> | null; setting?: string | null; lineUserId?: string };

function setup(opts: Opts = {}) {
  const uid = opts.lineUserId ?? 'U1';
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  const schema = read('schema.sql');
  const table = (sql: string, name: string) => sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`))![0];
  const add = (t: string, col: string) => {
    const has = (sqlite.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).some((c) => c.name === col);
    if (!has) sqlite.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`);
  };
  for (const t of ['friends', 'messages_log', 'tags', 'friend_tags', 'account_settings', 'auto_replies']) sqlite.exec(table(schema, t));
  for (const c of ['line_account_id', 'metadata', 'plan_name']) add('friends', c);
  add('messages_log', 'quote_token');
  add('auto_replies', 'line_account_id');
  add('auto_replies', 'template_id');
  sqlite.exec(read('migrations/068_furim_customers.sql'));
  for (const c of ['subscription_id', 'subscription_end_at', 'plan_label', 'survey_answer', 'free30_ticket', 'extend_keyword']) add('furim_customers', c);
  sqlite.exec(table(read('migrations/069_furim_stage2.sql'), 'furim_payments'));
  sqlite.exec(read('migrations/100_furim_keycode_nudges.sql'));

  sqlite.prepare("INSERT INTO friends (id, line_user_id, display_name, is_following, metadata, created_at, updated_at) VALUES ('f1', ?, '名前', 1, '{}', 'x', 'x')").run(uid);
  if (opts.customer !== null) {
    const c: Record<string, unknown> = {
      line_user_id: uid, key_code: '2weektrial_x', key_code_issued: 0, subscription_end_at: '2099-01-01T00:00:00+09:00',
      plan_label: null, subscription_id: null, survey_answer: null, created_at: 'x', updated_at: 'x', ...opts.customer,
    };
    const cols = Object.keys(c);
    sqlite.prepare(`INSERT INTO furim_customers (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(Object.values(c) as never[]));
  }
  if (opts.setting !== null) {
    sqlite.prepare("INSERT INTO account_settings (id, line_account_id, key, value) VALUES ('a', 'system', ?, ?)").run(KEYCODE_NUDGE_SETTING, opts.setting ?? '1');
  }

  const sqls: string[] = [];
  const failOn: RegExp[] = [];
  const hangOn: RegExp[] = [];
  const prepare = (sql: string) => {
    sqls.push(sql);
    const guard = async () => {
      if (failOn.some((r) => r.test(sql))) throw new Error('D1_ERROR: 落とした');
      if (hangOn.some((r) => r.test(sql))) await new Promise(() => {});
    };
    const bound = (args: unknown[]) => ({
      run: async () => { await guard(); return { meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }; },
      first: async () => { await guard(); return (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null; },
      all: async () => { await guard(); return { results: sqlite.prepare(sql).all(...(args as never[])) }; },
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  const db = { prepare } as unknown as D1Database;

  const press = async (text: string) => {
    const app = new Hono();
    app.route('/', webhook);
    const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext;
    const res = await app.request('/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Line-Signature': 'A'.repeat(43) + '=' },
      body: JSON.stringify({
        destination: 'bot',
        events: [{
          type: 'message', replyToken: 'rt', message: { type: 'text', id: 'm', text }, timestamp: Date.now(),
          source: { type: 'user', userId: uid }, webhookEventId: 'ev', deliveryContext: { isRedelivery: false }, mode: 'active',
        }],
      }),
    }, { DB: db, LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't', RICHMENU_DEFAULT_HOME: 'rm-home', RICHMENU_GUIDE: 'rm-guide', RICHMENU_QANDA: 'rm-qa' }, ctx);
    expect(res.status).toBe(200);
    await (vi.mocked(ctx.waitUntil).mock.calls[0]?.[0] as Promise<unknown>);
  };
  const rows = () => sqlite.prepare('SELECT * FROM furim_keycode_nudges').all() as Array<{ friend_id: string; button: string; decided_at: string; sent_at: string | null }>;
  return { press, rows, sqls, failOn, hangOn, sqlite };
}

const replies = () => line.replyMessage.mock.calls.map((c) => c[1] as Msg[]);
const isNudge = (m: Msg) => m.altText === NUDGE_ALT;
const nudgeCount = () => replies().flat().filter(isNudge).length;

beforeEach(() => {
  for (const f of Object.values(line)) f.mockReset().mockResolvedValue({});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const ATTACH: Array<[string, string]> = [
  ...['Q&Aタブ', 'AIチャットボットを終了する', '限定特典GET', 'Youtube動画講座', '簡単解説1分動画', 'Meet予約', 'プラン診断', 'プラン確認', 'クーポンGET', '利用方法説明書', 'ホームページ', 'メルカリ物販Lab', 'アップデート情報']
    .map((n): [string, string] => [M + n, n]),
  [VIDEO, '簡単解説1分動画の動画'],
  [SURVEY, 'アンケート回答'],
];

/** 止まっているときの返事（＝今の返事） */
async function currentReply(text: string, customer?: Record<string, unknown>): Promise<Msg[][]> {
  await setup({ setting: null, customer }).press(text);
  const r = replies();
  line.replyMessage.mockClear();
  line.pushMessage.mockClear();
  return r;
}

describe('付けるボタン', () => {
  it.each(ATTACH)('%s: 今の返事はそのままで、最後に 1 通だけ付く', async (text, button) => {
    const now = await currentReply(text);
    expect(now).toHaveLength(1);
    const t = setup();
    await t.press(text);
    expect(replies()).toEqual([[...now[0], buildKeycodeNudge()]]);
    expect(replies()[0].length).toBeLessThanOrEqual(5);
    expect(line.pushMessage).not.toHaveBeenCalled();
    expect(t.rows()).toEqual([{ friend_id: 'f1', button, decided_at: expect.any(String), sent_at: expect.any(String) }]);
  });

  it.each(['ホームタブ', 'ガイドタブ'])('%s: 今は返事が無い。対象の人にはこの文だけを返し、メニューも切り替わる', async (tab) => {
    expect(await currentReply(M + tab)).toEqual([]);
    line.linkRichMenuToUser.mockClear();
    const t = setup();
    await t.press(M + tab);
    expect(replies()).toEqual([[buildKeycodeNudge()]]);
    expect(line.linkRichMenuToUser).toHaveBeenCalledTimes(1);
    expect(line.pushMessage).not.toHaveBeenCalled();
    expect(t.rows()[0].button).toBe(tab);
  });

  it('ボタンを押すとキーコード発行が送られる', () => {
    expect(JSON.stringify(buildKeycodeNudge())).toContain('"text":"【リッチメニュー】キーコード発行"');
  });

  it('チャット履歴に残る', async () => {
    const t = setup();
    await t.press(M + 'ホームページ');
    const logs = t.sqlite.prepare("SELECT content FROM messages_log WHERE direction = 'outgoing'").all() as Array<{ content: string }>;
    expect(logs.filter((l) => l.content.includes(NUDGE_ALT))).toHaveLength(1);
  });
});

describe('付けないボタン', () => {
  const NONE = ['キーコード発行', 'チケット注文', '月額会員ページ', 'バグ・エラー報告', 'アンバサダー制度', '開発者について'].map((n) => M + n);
  const BUTTONS = ['【ボタン】アンケート開始', '【ボタン】アンケート回答:サブアカウント', '【ボタン】追加サポート', '【ボタン】チケット購入 30', '【ボタン】解約理由:値段が高い', '【ボタン】概要(料金表)', '【プラン申し込み】PB-1', '【プラン変更】PB-1', 'キーコード', 'こんにちは'];
  it.each([...NONE, ...BUTTONS])('%s', (text) => expect(keycodeNudgeButton(text)).toBeNull());

  it('リッチメニューの全部の語が、付ける・付けないのどちらかに入っている', () => {
    const attach = RICHMENU_COMMANDS.filter((n) => keycodeNudgeButton(M + n));
    expect([...attach.map((n) => M + n), ...NONE].sort()).toEqual(RICHMENU_COMMANDS.map((n) => M + n).sort());
  });

  it.each(['【ボタン】アンケート開始', '【ボタン】アンケート回答:サブアカウント', M + 'バグ・エラー報告'])('対象の人が %s を押しても付かず、判定も読まない', async (text) => {
    const t = setup();
    await t.press(text);
    expect(replies()).toHaveLength(1);
    expect(nudgeCount()).toBe(0);
    expect(t.rows()).toEqual([]);
    expect(t.sqls.some((s) => s.includes('account_settings'))).toBe(false);
  });
});

describe('1 人 1 回だけ', () => {
  it('続けて押すと 2 回目からは今の返事だけ', async () => {
    const t = setup();
    await t.press(M + 'ガイドタブ');
    await t.press(M + 'プラン診断');
    await t.press(M + 'ホームタブ');
    expect(nudgeCount()).toBe(1);
    expect(replies()).toHaveLength(2);
    expect(t.rows()).toHaveLength(1);
  });

  it('同時に 5 回押しても 1 回だけ。今の返事は 5 回とも届く', async () => {
    const t = setup();
    await Promise.all(Array.from({ length: 5 }, () => t.press(M + 'プラン診断')));
    expect(replies()).toHaveLength(5);
    expect(nudgeCount()).toBe(1);
  });
});

describe('対象でない人には今の返事だけ', () => {
  const cases: Array<[string, Opts]> = [
    ['受け取り済み', { customer: { key_code_issued: 1 } }],
    ['有料（プランあり）', { customer: { plan_label: '基本プラン' } }],
    ['有料（契約あり）', { customer: { subscription_id: 'sub_x' } }],
    ['お試し切れ', { customer: { subscription_end_at: '2026-01-01T00:00:00+09:00' } }],
    ['キーコード未作成', { customer: { key_code: null } }],
    ['サブアカウント', { customer: { survey_answer: 'サブアカウント' } }],
    ['社内', { lineUserId: [...EXCLUDED_LINE_IDS][0] }],
    ['顧客の行が無い', { customer: null }],
    ['停止中（0）', { setting: '0' }],
    ['停止中（行が無い）', { setting: null }],
  ];
  it.each(cases)('%s', async (_name, opts) => {
    const t = setup(opts);
    await t.press(M + 'プラン診断');
    await t.press(M + 'ガイドタブ');
    expect(replies()).toHaveLength(1);
    expect(replies()[0]).toHaveLength(2);
    expect(nudgeCount()).toBe(0);
    expect(t.rows()).toEqual([]);
  });

  it('支払いの記録がある人', async () => {
    const t = setup();
    const cols = (t.sqlite.prepare('PRAGMA table_info(furim_payments)').all() as Array<{ name: string; notnull: number }>).filter((c) => c.notnull || ['line_user_id', 'actual_paid_amount'].includes(c.name)).map((c) => c.name);
    t.sqlite.prepare(`INSERT INTO furim_payments (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(cols.map((c) => (c === 'line_user_id' ? 'U1' : c === 'actual_paid_amount' ? 980 : '1')) as never[]));
    await t.press(M + 'プラン診断');
    expect(replies()).toHaveLength(1);
    expect(nudgeCount()).toBe(0);
  });
});

describe('失敗しても今の返事が届く', () => {
  it.each([
    ['設定が読めない', /account_settings/],
    ['顧客が読めない', /FROM furim_customers/],
    ['支払いが読めない', /furim_payments/],
    ['記録できない（表が無い）', /INSERT INTO furim_keycode_nudges/],
  ])('%s', async (_name, re) => {
    const t = setup();
    t.failOn.push(re);
    await t.press(M + 'プラン診断');
    expect(replies()).toHaveLength(1);
    expect(replies()[0]).toHaveLength(2);
    expect(nudgeCount()).toBe(0);
    expect(line.pushMessage).not.toHaveBeenCalled();
    expect(t.rows()).toEqual([]);
  });

  it.each([['判定', /account_settings/], ['記録', /INSERT INTO furim_keycode_nudges/]])('%sが返ってこなくても、決めた時間で今の返事を送る', async (_name, re) => {
    const t = setup();
    t.hangOn.push(re);
    const start = Date.now();
    await t.press(M + 'プラン診断');
    expect(Date.now() - start).toBeLessThan(KEYCODE_NUDGE_TIMEOUT_MS + 500);
    expect(replies()).toHaveLength(1);
    expect(nudgeCount()).toBe(0);
  });

  it('送信済みの記録だけ失敗: 返事は 1 回で、次に押しても付かない', async () => {
    const t = setup();
    t.failOn.push(/UPDATE furim_keycode_nudges/);
    await t.press(M + 'プラン診断');
    await t.press(M + 'プラン診断');
    expect(replies()).toHaveLength(2);
    expect(nudgeCount()).toBe(1);
    expect(t.rows()[0].sent_at).toBeNull();
  });

  it('付けた返事を LINE が断ったら、今の返事だけで送り直す', async () => {
    const t = setup();
    line.replyMessage.mockRejectedValueOnce(new Error('LINE API error: 400'));
    await t.press(M + 'プラン診断');
    expect(replies().map((r) => r.length)).toEqual([3, 2]);
    expect(line.pushMessage).not.toHaveBeenCalled();
    expect(t.rows()[0].sent_at).toBeNull();
  });

  it('replyToken が使えないとき: 限定特典は今までどおり push で届き、この文は push しない', async () => {
    const t = setup();
    line.replyMessage.mockRejectedValue(new Error('LINE API error: 400 Invalid reply token'));
    await t.press(M + 'ガイドタブ');
    expect(line.pushMessage).not.toHaveBeenCalled();
    const t2 = setup({ customer: { survey_answer: 'YouTube' } });
    await t2.press(M + '限定特典GET');
    expect(line.pushMessage).toHaveBeenCalledTimes(1);
    expect((line.pushMessage.mock.calls[0][1] as Msg[]).some(isNudge)).toBe(false);
    expect(t.rows()[0].sent_at).toBeNull();
  });

  it('今の返事がもう 5 通のとき（アンケート回答後の限定特典）は付けず、次のボタンで付く', async () => {
    const customer = { survey_answer: 'YouTube' };
    const now = await currentReply(M + '限定特典GET', customer);
    expect(now[0]).toHaveLength(5);
    const t = setup({ customer });
    await t.press(M + '限定特典GET');
    expect(replies()).toEqual(now);
    expect(t.rows()).toEqual([]);
    await t.press(M + 'ホームページ');
    expect(nudgeCount()).toBe(1);
  });
});
