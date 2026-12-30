import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 契約中の人の「キーコード」の一言に、発行とリセットの両方を返す（TB-7052）。
// 本物の webhook・AI チャット・SQLite を通し、LINE・Workers AI・Firebase だけ差し替える
const line = vi.hoisted(() => ({ pushMessage: vi.fn(), replyMessage: vi.fn(), getProfile: vi.fn(), linkRichMenuToUser: vi.fn() }));
vi.mock('@line-crm/line-sdk', async () => ({
  ...(await vi.importActual<object>('@line-crm/line-sdk')),
  verifySignature: vi.fn().mockResolvedValue(true),
  LineClient: vi.fn().mockImplementation(() => line),
}));
vi.mock('../services/event-bus.js', () => ({ fireEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../services/push-notify.js', () => ({ notifyStaffOfIncomingMessage: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./howto-source.js', () => ({ loadHowtoText: vi.fn(async () => ({ text: '本文', ids: [], source: 'cache' })) }));
vi.mock('./firebase-client.js', async () => ({
  ...(await vi.importActual<object>('./firebase-client.js')),
  getAiMode: vi.fn(),
  getChatHistory: vi.fn(async () => []),
  saveChatHistory: vi.fn(async () => undefined),
}));

import { webhook } from '../routes/webhook.js';
import { fireEvent } from '../services/event-bus.js';
import { notifyStaffOfIncomingMessage } from '../services/push-notify.js';
import { getAiMode, saveChatHistory } from './firebase-client.js';
import { isKeycodeOnlyMessage, KEYCODE_GUIDE_TEXT } from './keycode-guide.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dir = fileURLToPath(new URL('../../../../packages/db/', import.meta.url).href);
const migrations = readdirSync(`${dir}migrations`).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(`${dir}migrations/${f}`, 'utf8'));
const schema = readFileSync(`${dir}schema.sql`, 'utf8');
const AI_TEXT = '【AIチャットボット】\nAI の答え';

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  for (const sql of [schema, ...migrations]) {
    try { sqlite.exec(sql); } catch {
      for (const stmt of sql.replace(/--.*$/gm, '').split(';')) { try { sqlite.exec(stmt); } catch { /* 既にある */ } }
    }
  }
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
  const insert = (table: string, v: Record<string, unknown>) =>
    sqlite.prepare(`INSERT INTO ${table} (${Object.keys(v).join(', ')}) VALUES (${Object.keys(v).map(() => '?').join(', ')})`).run(...(Object.values(v) as never[]));
  const person = (kind: Kind) => {
    insert('friends', { id: 'f1', line_user_id: 'U1', display_name: 'U1', is_following: 1, metadata: '{}' });
    insert('furim_customers', { line_user_id: 'U1', device_activated: 1, device_code: 'dev-1', created_at: 'x', updated_at: 'x', ...CUSTOMER[kind] });
    if (kind === '契約中') {
      if (!sqlite.prepare("SELECT 1 FROM tags WHERE name = '月額会員'").get()) insert('tags', { id: 't-member', name: '月額会員', created_at: 'x' });
      sqlite.prepare("INSERT INTO friend_tags (friend_id, tag_id, assigned_at) SELECT 'f1', id, 'x' FROM tags WHERE name = '月額会員'").run();
    }
  };
  const app = new Hono();
  app.route('/', webhook);
  const aiRun = vi.fn(async () => ({ choices: [{ message: { content: AI_TEXT } }] }));
  const say = async (text: string) => {
    const waits: Promise<unknown>[] = [];
    await app.request('/webhook', {
      method: 'POST', headers: { 'X-Line-Signature': `${'a'.repeat(43)}=`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ destination: 'd', events: [{ type: 'message', mode: 'active', timestamp: Date.now(), webhookEventId: crypto.randomUUID(), deliveryContext: { isRedelivery: false }, replyToken: 'r', source: { type: 'user', userId: 'U1' }, message: { type: 'text', id: '1', text } }] }),
    }, {
      DB: { prepare }, LINE_CHANNEL_SECRET: 's', LINE_CHANNEL_ACCESS_TOKEN: 't', WORKER_URL: 'https://o.example', WORKER_PUBLIC_URL: 'https://w.example',
      FIREBASE_DATABASE_URL: 'https://f.example', AI: { run: aiRun }, PLAN_BUILDER_LIFF_URL: 'https://liff.line.me/dev-plan',
    }, { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext);
    await Promise.all(waits);
    return line.replyMessage.mock.calls.flatMap((c) => c[1] as Array<{ text?: string }>).map((m) => m.text);
  };
  const customer = () => sqlite.prepare('SELECT * FROM furim_customers').get();
  return { sqlite, failOn, person, say, aiRun, customer };
}

type Kind = '契約中' | '試用中' | '未契約（試用が終わった）' | '解約した';
const CUSTOMER: Record<Kind, Record<string, unknown>> = {
  契約中: { key_code: 'pb_abc', subscription_id: 'sub_1', plan_label: 'PBプラン', subscription_end_at: '2099-01-01 00:00:00' },
  試用中: { key_code: '2weektrial_abc', subscription_end_at: '2099-01-01 00:00:00' },
  '未契約（試用が終わった）': { key_code: '2weektrial_abc', subscription_end_at: '2026-01-01 00:00:00' },
  解約した: { key_code: null, subscription_id: 'sub_1', plan_label: 'キャンセル済み', subscription_end_at: '2026-01-01 00:00:00' },
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const f of Object.values(line)) f.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('null')));
  for (const m of ['error', 'warn', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});

const mode = (ai: boolean) => vi.mocked(getAiMode).mockResolvedValue(ai);

describe('契約中の人の一言', () => {
  it.each(['キーコード', 'キーコードは？', '「キーコード」', 'キーコード\n', 'キーコード再発行お願いします'])('AI チャット中「%s」→ AI を呼ばず両方の案内を 1 通で返し、リセットはしない', async (text) => {
    mode(true);
    const t = setup();
    t.person('契約中');
    const before = t.customer();
    expect(await t.say(text)).toEqual([KEYCODE_GUIDE_TEXT]);
    expect(t.aiRun).not.toHaveBeenCalled();
    expect(t.customer()).toEqual(before);
    expect(t.sqlite.prepare('SELECT question, answer, reply_status FROM furim_ai_chat_logs').all()).toEqual([{ question: text, answer: KEYCODE_GUIDE_TEXT, reply_status: 'replied' }]);
    expect(vi.mocked(saveChatHistory).mock.calls[0][2].map((m) => m.text)).toEqual([text, KEYCODE_GUIDE_TEXT]);
    expect(t.sqlite.prepare('SELECT status FROM chats').get()).toEqual({ status: 'unread' });
    expect(notifyStaffOfIncomingMessage).not.toHaveBeenCalled();
  });

  it('AI チャットを使っていないときも同じ案内を返し、未読・スタッフ通知・イベントは今までどおり', async () => {
    mode(false);
    const t = setup();
    t.person('契約中');
    const before = t.customer();
    expect(await t.say('キーコード')).toEqual([KEYCODE_GUIDE_TEXT]);
    expect(t.customer()).toEqual(before);
    expect(t.sqlite.prepare('SELECT status FROM chats').get()).toEqual({ status: 'unread' });
    expect(notifyStaffOfIncomingMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fireEvent).mock.calls[0][2]).toMatchObject({ eventData: { text: 'キーコード', matched: true }, replyToken: undefined });
  });

  it.each([true, false])('reply が落ちたら push で送り直す（AI チャット中: %s）', async (ai) => {
    mode(ai);
    line.replyMessage.mockRejectedValue(new Error('Invalid reply token'));
    const t = setup();
    t.person('契約中');
    await t.say('キーコード');
    expect(line.pushMessage.mock.calls).toEqual([['U1', [{ type: 'text', text: KEYCODE_GUIDE_TEXT }]]]);
  });

  it('会員かどうかを読めないときは、今までどおり AI が答える', async () => {
    mode(true);
    const t = setup();
    t.person('契約中');
    t.failOn.push(/t\.name = '月額会員'/);
    expect(await t.say('キーコード')).toEqual([AI_TEXT]);
  });
});

describe('契約していない人は今までどおり', () => {
  it.each(['試用中', '未契約（試用が終わった）', '解約した'] as Kind[])('%s: AI チャット中は AI が答え、そうでなければ自動返信なし', async (kind) => {
    mode(true);
    const a = setup();
    a.person(kind);
    expect(await a.say('キーコード')).toEqual([AI_TEXT]);
    expect(a.aiRun).toHaveBeenCalledTimes(1);

    line.replyMessage.mockClear();
    mode(false);
    const b = setup();
    b.person(kind);
    expect(await b.say('キーコードは？')).toEqual([]);
    expect(line.pushMessage).not.toHaveBeenCalled();
    expect(notifyStaffOfIncomingMessage).toHaveBeenCalledTimes(1);
  });
});

describe('「キーコード発行」「キーコードリセット」は今までどおり', () => {
  it.each(['キーコード発行', '【リッチメニュー】キーコード発行'])('%s → キーコードだけ', async (text) => {
    mode(true);
    const t = setup();
    t.person('契約中');
    expect(await t.say(text)).toEqual(['pb_abc']);
  });

  it('キーコードリセット → リセットして、完了の案内とキーコード', async () => {
    mode(true);
    const t = setup();
    t.person('契約中');
    const texts = await t.say('キーコードリセット');
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('✅ リセットが完了しました。');
    expect(texts[1]).toBe('pb_abc');
    expect(t.customer()).toMatchObject({ device_activated: 0, device_code: null });
  });
});

describe('一言の見分け（実際に届いた文から）', () => {
  it.each([
    'キーコード', 'キーコードは？', 'キーコードを教えてください', 'キーコードはどれですか？', 'キーコードがわかりません！', 'キーコードを発行', 'キーコードを受け取る',
    'キーコード再発行お願いします', '新しいキーコード送ってください', 'ｷｰｺｰﾄﾞ', 'きーこーど', 'キーコード🙇', 'キーコード 発行 してください',
  ])('当たる: %s', (t) => expect(isKeycodeOnlyMessage(t)).toBe(true));

  it.each([
    'キーコードってどこで入力するんだっけ', 'キーコード入力ボタンってどこ？', 'キーコードの入力ボタン', 'キーコード認証のやり方', 'キーコード認証されない', 'キーコードエラーです。',
    'キーコードが反映されません。', 'こちらのキーコードは入力し終えております。', '新しいキーコードが発行してされない', 'パソコン変更キーコードも変更', 'キーコード画面がいつもはでてるのに今はでない',
    'キーコードリセット', 'キーコードのリセット', 'キーコードを発行しました', '【キーワード】友達紹介コード:ABC', 'シークレットコード', 'こんにちは', '',
  ])('当たらない: %s', (t) => expect(isKeycodeOnlyMessage(t)).toBe(false));

  it('長い文でも判定に時間がかからない', () => {
    const t0 = performance.now();
    isKeycodeOnlyMessage(`キーコード${'なんなにですか'.repeat(400)}x`);
    isKeycodeOnlyMessage(`キーコード${'ですか'.repeat(8)}x`);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe('返信の中身', () => {
  it('発行・リセットの手順・変わらないもの・前のパソコンの 4 点が入っている', () => {
    for (const s of ['「キーコード発行」', '「別の端末で使用」', '「キーコードリセット」とだけ送る', '自動返信でキーコードが届く', '拡張機能に', 'キーコード・プラン・チケット残数は変わりません', '前のパソコンでは使えなくなります']) {
      expect(KEYCODE_GUIDE_TEXT).toContain(s);
    }
  });
});
