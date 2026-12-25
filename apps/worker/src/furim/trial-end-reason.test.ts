import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const line = vi.hoisted(() => ({ pushMessage: vi.fn(), replyMessage: vi.fn(), getProfile: vi.fn() }));
vi.mock('@line-crm/line-sdk', async () => ({
  ...(await vi.importActual<object>('@line-crm/line-sdk')),
  verifySignature: vi.fn().mockResolvedValue(true),
  LineClient: vi.fn().mockImplementation(() => line),
}));
vi.mock('../services/event-bus.js', () => ({ fireEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/push-notify.js', () => ({ notifyStaffOfIncomingMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./ai-chat.js', () => ({ handleAIChat: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./firebase-client.js', async () => ({ ...(await vi.importActual<object>('./firebase-client.js')), getAiMode: vi.fn().mockResolvedValue(true) }));

import type { LineClient } from '@line-crm/line-sdk';
import { webhook } from '../routes/webhook.js';
import { notifyStaffOfIncomingMessage } from '../services/push-notify.js';
import { handleAIChat } from './ai-chat.js';
import { evaluateKeyCodeSet, KEY_CODE_ERROR } from './ext-auth.js';
import { getFurimCustomer } from './customer-store.js';
import { EXCLUDED_LINE_IDS, TEST_LINE_IDS } from './segments.js';
import { sendTrialEndQuestions } from './trial-end-reason.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dir = fileURLToPath(new URL('../../../../packages/db/', import.meta.url).href);
const migrations = readdirSync(`${dir}migrations`).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(`${dir}migrations/${f}`, 'utf8'));
const schema = readFileSync(`${dir}schema.sql`, 'utf8');
const measure = readFileSync(fileURLToPath(new URL('../../../../scripts/sql/tb6004-trial-end-reason-measure.sql', import.meta.url).href), 'utf8');

const at = (s: string) => Date.parse(`${s}+09:00`);
const SEND = at('2027-02-10T19:00:00');
const ASK_ALT = '無料のお試しが終わりました。続けなかった理由を1つだけ教えてください';
const PC = '【ボタン】続けなかった理由:パソコンの準備ができなかった';
const TIME = '【ボタン】続けなかった理由:使う時間がなかった';
const PRICE = '【ボタン】続けなかった理由:料金が高いと感じた';
const OTHER = '【ボタン】続けなかった理由:合わなかった・ほかの理由';
const RETRY = '【ボタン】もう1週間試す';
const ALT = {
  pc: 'もう1週間、無料で試せます。準備の手順もご案内します', pcStarted: '準備の手順のご案内です', time: 'もう1週間、無料で試せます',
  timeUsed: '自動化処理の予約のご案内です', price: '使う機能だけを選んだときの料金です', other: '続けなかった理由を、ひとことで教えてください',
};
const PAID_TEXT = 'いつもFurimAutoをご利用いただき、ありがとうございます。\n\nいただいた回答は、これからの改善に使います。';

function setup(setting: { enabled: number; start_on: string | null } | null = { enabled: 1, start_on: '2027-02-01' }) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  // schema.sql に入っている列を足し直す古い migration は失敗するので、1 文ずつ流して読み飛ばす
  for (const sql of [schema, ...migrations]) {
    try { sqlite.exec(sql); } catch {
      for (const stmt of sql.replace(/--.*$/gm, '').split(';')) { try { sqlite.exec(stmt); } catch { /* 既にある */ } }
    }
  }
  if (setting) sqlite.prepare('UPDATE furim_trial_end_survey SET enabled = ?, start_on = ?').run(setting.enabled, setting.start_on);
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
  const person = (id: string, customer: Record<string, unknown> = {}, friend: Record<string, unknown> = {}) => {
    const insert = (table: string, v: Record<string, unknown>) =>
      sqlite.prepare(`INSERT INTO ${table} (${Object.keys(v).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`).run(...(Object.values(v) as never[]));
    insert('friends', { id: `f-${id}`, line_user_id: id, display_name: id, is_following: 1, metadata: '{}', ...friend });
    insert('furim_customers', {
      line_user_id: id, key_code: '2weektrial_abcdefgh', stripe_customer_id: `cus_${id}`, survey_answer: 'YouTube',
      subscription_start_at: '2027-01-26T14:00:00.000+09:00', subscription_end_at: '2027-02-09T14:00:00.000+09:00', created_at: 'x', updated_at: 'x', ...customer,
    });
  };
  const pay = (over: Record<string, unknown>) => {
    const v = { invoice_id: crypto.randomUUID(), billing_reason: 'subscription_create', actual_paid_amount: 1078, paid_at: '2026-12-01T10:00:00.000+09:00', created_at: 'x', ...over };
    sqlite.prepare(`INSERT INTO furim_payments (${Object.keys(v).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`).run(...(Object.values(v) as never[]));
  };
  const ran = (id: string) => sqlite.prepare("INSERT INTO furim_execution_logs (id, line_user_id, dedupe_key, payload, created_at) VALUES (?, ?, ?, '{}', 'x')").run(crypto.randomUUID(), id, crypto.randomUUID());
  const send = (nowMs = SEND) => { vi.setSystemTime(nowMs); return sendTrialEndQuestions(db, line as unknown as LineClient, nowMs); };
  const app = new Hono();
  app.route('/', webhook);
  /** 本物の webhook に文を 1 通入れ、返信を返す */
  const say = async (id: string, text: string, nowMs: number) => {
    vi.setSystemTime(nowMs);
    line.replyMessage.mockClear();
    const waits: Promise<unknown>[] = [];
    await app.request('/webhook', {
      method: 'POST', headers: { 'X-Line-Signature': `${'a'.repeat(43)}=`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ destination: 'd', events: [{ type: 'message', mode: 'active', timestamp: nowMs, webhookEventId: crypto.randomUUID(), deliveryContext: { isRedelivery: false }, replyToken: 'r', source: { type: 'user', userId: id }, message: { type: 'text', id: '1', text } }] }),
    }, {
      DB: db, LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't', WORKER_URL: 'https://origin.example', WORKER_PUBLIC_URL: 'https://w.example',
      FIREBASE_DATABASE_URL: 'https://f.example', AI: {}, PLAN_BUILDER_LIFF_URL: 'https://liff.line.me/dev-plan',
    }, { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext);
    await Promise.all(waits);
    return line.replyMessage.mock.calls.flatMap((c) => c[1] as Array<{ altText?: string; text?: string }>);
  };
  const row = (id: string) => sqlite.prepare('SELECT * FROM furim_trial_end_reasons WHERE line_user_id = ?').get(id) as Record<string, unknown> | undefined;
  return { sqlite, db, failOn, person, pay, ran, send, say, row };
}

const sentTo = () => line.pushMessage.mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const f of Object.values(line)) f.mockReset().mockResolvedValue(undefined);
  vi.mocked(handleAIChat).mockClear();
  vi.mocked(notifyStaffOfIncomingMessage).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('聞く文を送る条件', () => {
  it('前の日にお試しが終わった未払いの人へ 1 通だけ届き、19 時台の次の cron でも翌日でも 2 通目は届かない', async () => {
    const t = setup();
    t.person('U1');
    expect(await t.send()).toMatchObject({ sent: 1 });
    await t.send(SEND + 5 * 60_000);
    await t.send(SEND + 24 * 60 * 60_000);
    expect(sentTo()).toEqual(['U1']);
    expect(line.pushMessage.mock.calls[0][1]).toHaveLength(1);
    expect(line.pushMessage.mock.calls[0][1][0].altText).toBe(ASK_ALT);
    expect(t.sqlite.prepare("SELECT source FROM messages_log WHERE friend_id = 'f-U1'").all()).toHaveLength(1);
  });

  it('お試しがもう一度終わっても、同じ人には送らない', async () => {
    const t = setup();
    t.person('U1');
    await t.send();
    t.sqlite.exec("UPDATE furim_customers SET subscription_end_at = '2027-03-01T14:00:00.000+09:00'");
    await t.send(at('2027-03-02T19:00:00'));
    expect(sentTo()).toEqual(['U1']);
  });

  it.each([
    ['有料プランの人', { plan_label: 'PBプラン:メルカリ 基本プラン' }],
    ['解約した人', { plan_label: 'キャンセル済み' }],
    ['定期契約がある人', { subscription_id: 'sub_1' }],
    ['もう1週間の無料を使った人', { trial_campaign_at: '2026-11-01T00:00:00.000+09:00' }],
    ['10/6 の無料配布を使った人', { key_code: 'gift1006_abcdefgh' }],
    ['8 月の無料配布を使った人', { key_code: '1wtrial423_abcdefgh' }],
    ['サブアカウント', { survey_answer: 'サブアカウント' }],
    ['お試しが今日終わった人', { subscription_end_at: '2027-02-10T00:00:00.000+09:00' }],
    ['お試しが一昨日終わった人', { subscription_end_at: '2027-02-08T23:59:59.000+09:00' }],
    ['お試し中の人', { subscription_end_at: '2027-02-11T14:00:00.000+09:00' }],
    ['期限の無い人', { subscription_end_at: null }],
  ])('%sには送らない', async (_n, customer) => {
    const t = setup();
    t.person('U1', customer);
    expect(await t.send()).toEqual({ sent: 0, rejected: 0, failed: 0 });
    expect(sentTo()).toEqual([]);
    expect(t.row('U1')).toBeUndefined();
  });

  it('払ったことがある人には送らない（LINE の ID が無く Stripe の顧客だけで残っている支払いも見る）', async () => {
    const t = setup();
    t.person('U1');
    t.person('U2');
    t.pay({ line_user_id: 'U1' });
    t.pay({ line_user_id: null, stripe_customer_id: 'cus_U2' });
    await t.send();
    expect(sentTo()).toEqual([]);
  });

  it('社内・検証用・ブロック中・「対応しない」の人には送らない', async () => {
    const t = setup();
    t.person([...EXCLUDED_LINE_IDS][0]);
    t.person([...TEST_LINE_IDS][0]);
    t.person('U-block', {}, { is_following: 0 });
    t.person('U-ignore');
    t.sqlite.exec("INSERT INTO tags (id, name) VALUES ('ig', '対応しない'); INSERT INTO friend_tags (friend_id, tag_id) VALUES ('f-U-ignore', 'ig')");
    await t.send();
    expect(sentTo()).toEqual([]);
  });

  it('日時の書き方が違っても、日本時間の前の日で見る', async () => {
    const t = setup();
    t.person('U-z', { subscription_end_at: '2027-02-08T15:00:00.000Z' }); // 2/9 0:00 JST
    t.person('U-z2', { subscription_end_at: '2027-02-09T15:00:00.000Z' }); // 2/10 0:00 JST
    t.person('U-plain', { subscription_end_at: '2027-02-09 23:59:59' });
    await t.send();
    expect(sentTo().sort()).toEqual(['U-plain', 'U-z']);
  });

  it('始めた日より前に終わった人へはさかのぼって送らない', async () => {
    const t = setup({ enabled: 1, start_on: '2027-02-10' });
    t.person('U-before');
    t.person('U-old', { subscription_end_at: '2026-10-01T00:00:00.000+09:00' });
    t.person('U-startday', { subscription_end_at: '2027-02-10T09:00:00.000+09:00' });
    await t.send();
    expect(sentTo()).toEqual([]);
    await t.send(SEND + 24 * 60 * 60_000);
    expect(sentTo()).toEqual(['U-startday']);
  });

  it('migration を当てただけの状態・止めた状態・開始日が無い状態では送らない', async () => {
    for (const s of [null, { enabled: 0, start_on: '2027-02-01' }, { enabled: 1, start_on: null }]) {
      const t = setup(s);
      t.person('U1');
      expect(await t.send()).toMatchObject({ skipped: 'disabled', sent: 0 });
    }
    expect(sentTo()).toEqual([]);
  });

  it('19 時台だけ動く', async () => {
    const t = setup();
    t.person('U1');
    await t.send(SEND - 1);
    await t.send(at('2027-02-10T20:00:00'));
    expect(sentTo()).toEqual([]);
    await t.send(at('2027-02-10T19:55:00'));
    expect(sentTo()).toEqual(['U1']);
  });

  it.each([[/FROM furim_trial_end_survey/], [/FROM furim_customers c/], [/FROM furim_payments/], [/INSERT INTO furim_trial_end_reasons/]])('読み取り・記録に失敗したら送らない: %s', async (re) => {
    const t = setup();
    t.person('U1');
    t.failOn.push(re);
    await t.send().catch(() => {});
    expect(sentTo()).toEqual([]);
  });

  it('LINE に断られた人には送り直さない。通信の失敗は同じ再送キーで送り直し、ほかの人は止めない', async () => {
    const t = setup();
    t.person('U-400');
    t.person('U-500');
    t.person('U-ok');
    line.pushMessage.mockImplementation(async (to: string) => {
      if (to === 'U-400') throw new Error('LINE API error: 400 Bad Request');
      if (to === 'U-500') throw new Error('LINE API error: 500 Internal Server Error');
    });
    expect(await t.send()).toEqual({ sent: 1, rejected: 1, failed: 1 });
    line.pushMessage.mockResolvedValue(undefined);
    await t.send(SEND + 5 * 60_000);
    expect(sentTo().filter((x) => x === 'U-400')).toHaveLength(1);
    expect(sentTo().filter((x) => x === 'U-ok')).toHaveLength(1);
    const keys = line.pushMessage.mock.calls.filter((c) => c[0] === 'U-500').map((c) => c[2].retryKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('送った後の記録に失敗しても、送り直しは同じ再送キーになる（LINE 側で 1 通のまま）', async () => {
    const t = setup();
    t.person('U1');
    t.failOn.push(/SET sent_at/);
    await t.send();
    t.failOn.length = 0;
    await t.send(SEND + 5 * 60_000);
    expect(new Set(line.pushMessage.mock.calls.map((c) => c[2].retryKey)).size).toBe(1);
    expect(t.row('U1')?.sent_at).toBeTruthy();
  });
});

describe('答えごとの返信（webhook から通す）', () => {
  const ANSWER = SEND + 60 * 60_000;
  async function asked(customer: Record<string, unknown> = {}) {
    const t = setup();
    t.person('U1');
    await t.send();
    const set = Object.keys(customer);
    if (set.length) t.sqlite.prepare(`UPDATE furim_customers SET ${set.map((k) => `${k} = ?`).join(', ')}`).run(...(Object.values(customer) as never[]));
    return t;
  }
  const STARTED = { trial_campaign_at: '2027-02-10T19:30:00.000+09:00', subscription_end_at: '2027-02-17T19:30:00.000+09:00' };
  const OVER = { trial_campaign_at: '2027-02-01T00:00:00.000+09:00' };

  it.each([
    ['準備・無料をまだ使っていない', PC, {}, false, ALT.pc],
    ['準備・もう1週間の途中', PC, STARTED, false, ALT.pcStarted],
    ['準備・もう1週間も過ぎた', PC, OVER, false, ALT.price],
    ['時間・0 回で無料をまだ使っていない', TIME, {}, false, ALT.time],
    ['時間・1 回以上動かした', TIME, {}, true, ALT.timeUsed],
    ['時間・1 回以上動かした人は無料の途中でも予約の案内', TIME, STARTED, true, ALT.timeUsed],
    ['時間・0 回でもう1週間の途中', TIME, STARTED, false, ALT.pcStarted],
    ['時間・0 回でもう1週間も過ぎた', TIME, OVER, false, ALT.price],
    ['料金', PRICE, {}, false, ALT.price],
    ['合わなかった', OTHER, {}, false, ALT.other],
    ['解約した人は有料として扱わない', PRICE, { plan_label: 'キャンセル済み' }, false, ALT.price],
  ])('%s', async (_n, press, customer, ran, alt) => {
    const t = await asked(customer);
    if (ran) t.ran('U1');
    expect((await t.say('U1', press, ANSWER)).map((m) => m.altText)).toEqual([alt]);
  });

  it('自動化の記録が読み取れないときは、無料を付けない側の返信にする', async () => {
    const t = await asked();
    t.failOn.push(/furim_execution_logs/);
    expect((await t.say('U1', TIME, ANSWER))[0].altText).toBe(ALT.timeUsed);
  });

  it.each([PC, TIME, PRICE, OTHER, RETRY])('押したときに有料の人には、無料も料金も案内しない: %s', async (press) => {
    const t = await asked({ plan_label: 'PBプラン:メルカリ 基本プラン', subscription_id: 'sub_1', subscription_end_at: '2027-03-12T00:00:00.000+09:00', key_code: 'pb_x' });
    expect(await t.say('U1', press, ANSWER)).toEqual([{ type: 'text', text: PAID_TEXT }]);
    expect(await getFurimCustomer(t.db, 'U1')).toMatchObject({ key_code: 'pb_x', subscription_end_at: '2027-03-12T00:00:00.000+09:00', trial_campaign_at: null });
  });

  it('押し直しは最後の答えを正とし、最初の答えも残す', async () => {
    const t = await asked();
    await t.say('U1', PRICE, ANSWER);
    await t.say('U1', PC, ANSWER + 60_000);
    expect(t.row('U1')).toMatchObject({ first_reason: 'price', first_answered_at: '2027-02-10T20:00:00.000+09:00', reason: 'pc', answered_at: '2027-02-10T20:01:00.000+09:00', reply_variant: 'pc' });
  });

  it('聞く文を送っていない人がボタンの文を手で打っても、無料は付かない', async () => {
    const t = setup();
    t.person('U1');
    await t.say('U1', RETRY, ANSWER);
    expect(await getFurimCustomer(t.db, 'U1')).toMatchObject({ trial_campaign_at: null, subscription_end_at: '2027-02-09T14:00:00.000+09:00' });
  });

  it('止めた後でも、もう届いた人のボタンには返事をする', async () => {
    const t = await asked();
    t.sqlite.exec('UPDATE furim_trial_end_survey SET enabled = 0');
    expect((await t.say('U1', PRICE, ANSWER))[0].altText).toBe(ALT.price);
  });

  it('計測リンクがあればそれを、無ければ飛び先をそのまま使う', async () => {
    const t = await asked();
    expect(JSON.stringify(await t.say('U1', PC, ANSWER))).toContain('"uri":"https://furimauto.com/howto/install-guide/"');
    expect(JSON.stringify(await t.say('U1', PRICE, ANSWER))).toContain('"uri":"https://liff.line.me/dev-plan"');
    for (const k of ['pc', 'price', 'time']) t.sqlite.prepare('INSERT INTO tracked_links (id, name, original_url, short_code) VALUES (?, ?, ?, ?)').run(k, `trial_end_reason_${k}`, 'https://x', `code${k}`);
    expect(JSON.stringify(await t.say('U1', PC, ANSWER))).toContain('"uri":"https://w.example/t/codepc?f=f-U1"');
    expect(JSON.stringify(await t.say('U1', PRICE, ANSWER))).toContain('"uri":"https://w.example/t/codeprice?f=f-U1"');
    t.ran('U1');
    expect(JSON.stringify(await t.say('U1', TIME, ANSWER))).toContain('"uri":"https://w.example/t/codetime?f=f-U1"');
  });

  describe('もう1週間、無料で試す', () => {
    it('最近登録した人が押すと無料が 7 日付き、拡張の認証が通る。2 回目は付かない', async () => {
      const t = await asked();
      const auth = async (nowMs: number) =>
        evaluateKeyCodeSet({ customer: (await getFurimCustomer(t.db, 'U1'))!, flags: {} } as never, { mercariUrl: 'https://jp.mercari.com/user/profile/1' } as never, { nowMs, mercariUrlOwnedByOther: false });
      expect(await auth(ANSWER)).toMatchObject({ ok: false, error: KEY_CODE_ERROR.TRIAL_ENDED });
      const got = await t.say('U1', RETRY, ANSWER);
      expect(got).toHaveLength(4);
      expect(got[0].text).toContain('FurimAutoを1週間無料でお試しいただけます！');
      const c = (await getFurimCustomer(t.db, 'U1'))!;
      expect(c).toMatchObject({ subscription_start_at: '2027-02-10T20:00:00.000+09:00', subscription_end_at: '2027-02-17T20:00:00.000+09:00', trial_campaign_at: '2027-02-10T20:00:00.000+09:00' });
      expect(t.row('U1')).toMatchObject({ trial_pressed_at: '2027-02-10T20:00:00.000+09:00', trial_granted_at: '2027-02-10T20:00:00.000+09:00' });

      expect(await auth(ANSWER + 7 * 24 * 60 * 60_000 - 1000)).toMatchObject({ ok: true });
      expect(await auth(ANSWER + 7 * 24 * 60 * 60_000 + 1000)).toMatchObject({ ok: false, error: KEY_CODE_ERROR.TRIAL_ENDED });

      const during = await t.say('U1', RETRY, ANSWER + 24 * 60 * 60_000);
      expect(during.map((m) => m.altText)).toEqual([ALT.pcStarted]);
      const again = await t.say('U1', RETRY, ANSWER + 8 * 24 * 60 * 60_000);
      expect(again).toHaveLength(1);
      expect(again[0].text).toContain('既にご利用いただいているか');
      expect((await getFurimCustomer(t.db, 'U1'))!.subscription_end_at).toBe('2027-02-17T20:00:00.000+09:00');
      expect(t.row('U1')!.trial_granted_at).toBe('2027-02-10T20:00:00.000+09:00');
    });

    it('何日も後に押しても、日付が変わる直前・直後でも 7 日付く', async () => {
      for (const [now, end] of [['2027-03-20T12:00:00', '2027-03-27T12:00:00'], ['2027-02-10T23:59:59', '2027-02-17T23:59:59'], ['2027-02-11T00:00:00', '2027-02-18T00:00:00']]) {
        const t = await asked();
        await t.say('U1', RETRY, at(now));
        expect((await getFurimCustomer(t.db, 'U1'))!.subscription_end_at).toBe(`${end}.000+09:00`);
      }
    });

    it('無料の 1 週間が終わっても、もう一度は聞かない', async () => {
      const t = await asked();
      await t.say('U1', RETRY, ANSWER);
      await t.send(at('2027-02-18T19:00:00'));
      expect(sentTo()).toEqual(['U1']);
    });
  });

  describe('ひとことの理由', () => {
    const NOTE = '設定が難しかった';
    it('24 時間以内の最初の 1 通を残してお礼を返す。AI には流さず、受信箱は未読で残す。2 通目はいつもの流れ', async () => {
      const t = await asked();
      await t.say('U1', OTHER, ANSWER);
      expect(await t.say('U1', NOTE, ANSWER + 60_000)).toEqual([{ type: 'text', text: 'ありがとうございます。いただいたご意見は今後の改善に活用させていただきます。' }]);
      expect(t.row('U1')).toMatchObject({ reason_text: NOTE });
      expect(handleAIChat).not.toHaveBeenCalled();
      expect(notifyStaffOfIncomingMessage).toHaveBeenCalledTimes(1);
      expect(t.sqlite.prepare("SELECT status FROM chats WHERE friend_id = 'f-U1'").get()).toMatchObject({ status: 'unread' });
      await t.say('U1', '別の質問です', ANSWER + 120_000);
      expect(t.row('U1')).toMatchObject({ reason_text: NOTE });
      expect(handleAIChat).toHaveBeenCalledTimes(1);
    });

    it('メニュー・ボタン・自動応答のキーワードは理由として拾わず、その後のひとことは拾う', async () => {
      const t = await asked();
      t.sqlite.exec("INSERT INTO auto_replies (id, keyword, match_type, response_type, response_content, is_active) VALUES ('a', '年末年始の営業', 'exact', 'text', '案内', 1)");
      await t.say('U1', OTHER, ANSWER);
      for (const cmd of ['【リッチメニュー】ホームタブ', '【キーワード】無料お試し1週間', '【ボタン】アンケート開始', '年末年始の営業', 'キーコード発行', '「キーコード発行」', 'プラン診断']) {
        await t.say('U1', cmd, ANSWER + 60_000);
        expect(t.row('U1')!.reason_text).toBeNull();
      }
      await t.say('U1', NOTE, ANSWER + 120_000);
      expect(t.row('U1')!.reason_text).toBe(NOTE);
    });

    it.each([
      ['24 時間を過ぎた', [OTHER], 24 * 60 * 60_000 + 1, {}],
      ['ほかの理由を押した', [PRICE], 60_000, {}],
      ['押し直してほかの理由にした', [OTHER, PRICE], 60_000, {}],
      ['有料の人', [OTHER], 60_000, { plan_label: 'PBプラン:x' }],
      ['まだ答えていない', [], 60_000, {}],
    ])('%sときは拾わない', async (_n, presses, after, customer) => {
      const t = await asked(customer);
      for (const p of presses) await t.say('U1', p, ANSWER);
      await t.say('U1', NOTE, ANSWER + after);
      expect(t.row('U1')!.reason_text).toBeNull();
      expect(handleAIChat).toHaveBeenCalledTimes(1);
    });
  });

  it('数える SQL が、答えの分かっている 5 人で合う', async () => {
    const t = setup();
    for (const id of ['U1', 'U2', 'U3', 'U4', 'U5']) t.person(id);
    t.sqlite.exec("INSERT INTO tracked_links (id, name, original_url, short_code) VALUES ('lp', 'trial_end_reason_price', 'https://x', 'cp'), ('other', 'ほか', 'https://x', 'co')");
    await t.send();
    await t.say('U1', PC, ANSWER);
    await t.say('U1', RETRY, ANSWER);
    await t.say('U2', PRICE, ANSWER);
    await t.say('U3', PC, ANSWER);
    await t.say('U3', PRICE, ANSWER);
    await t.say('U4', OTHER, ANSWER);
    await t.say('U4', '合わない', ANSWER);
    const click = t.sqlite.prepare("INSERT INTO link_clicks (id, tracked_link_id, friend_id, clicked_at) VALUES (?, ?, ?, '2027-02-11T00:00:00.000+09:00')");
    click.run('1', 'lp', 'f-U2'); click.run('2', 'lp', 'f-U2'); click.run('3', 'other', 'f-U3');
    t.pay({ line_user_id: 'U2', paid_at: '2027-02-20T10:00:00.000+09:00' });
    t.pay({ line_user_id: 'U3', paid_at: '2027-02-24T19:00:01.000+09:00' });
    t.sqlite.exec("UPDATE friends SET is_following = 0 WHERE id = 'f-U5'");
    // 検証用の行（sent_at なし）は数に入らない
    t.sqlite.exec("INSERT INTO furim_trial_end_reasons (line_user_id, friend_id, claimed_at, reason) VALUES ('T', 'f-T', 'x', 'pc')");
    expect({ ...(t.sqlite.prepare(measure).get() as object) }).toEqual({
      delivered: 5, answered: 4, reason_pc: 1, reason_time: 0, reason_price: 2, reason_other: 1, wrote_text: 1,
      trial_pressed: 1, trial_granted: 1, price_viewed: 1, paid_14d: 1, blocked: 1,
    });
  });
});
