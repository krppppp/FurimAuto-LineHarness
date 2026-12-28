import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 「別の端末で使用」のエラー文とリセットの返信の場合分け（TB-6840）。通す条件とエラーの種類は変えない
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let clock = 0;
vi.mock('@line-crm/db', () => ({
  jstNow: () => `2026-12-29T10:00:${String(clock++ % 60).padStart(2, '0')}.000+09:00`,
  getFriendByLineUserId: vi.fn(),
  enrollAffiliateInOffer: vi.fn(),
  getAffiliateByFriendId: vi.fn(),
  createAffiliate: vi.fn(),
}));

const { upsertFurimCustomer, clearFurimCustomerKeyCode } = await import('./customer-store.js');
const { handleKeywordAction } = await import('./keyword-actions.js');
const { KEY_CODE_ERROR, keyCodeErrorMessage } = await import('./ext-auth.js');
const { extApi } = await import('../routes/ext-api.js');

const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../packages/db/migrations/${name}`, import.meta.url).href), 'utf8');

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migration('068_furim_customers.sql'));
  sqlite.exec(migration('069_furim_stage2.sql'));
  sqlite.exec(migration('071_furim_ext_api.sql'));
  sqlite.exec(migration('090_furim_key_code_history.sql'));
  const prepare = (sql: string) => {
    const bound = (args: unknown[]) => ({
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }),
      first: async () => (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  return { sqlite, db: { prepare } as unknown as D1Database };
}

const URL_A = 'https://jp.mercari.com/user/profile/1';
const URL_B = 'https://jp.mercari.com/user/profile/2';
const FUTURE = '2099-01-01T00:00:00.000+09:00';
const MISMATCH = '端末判定文字列が一致しないので不正利用';
const LEGACY =
  'このキーコードは別の端末で既に使用されているか、以前の入力時に紐付けが正常に処理できませんでした。\nお手数ですが、\n【キーワード】キーコードリセット\nこちらをカッコ含めて丸っとコピペにてLINEへ一度送信して下さい。';

async function member(mercari_url: string | null) {
  const { db, sqlite } = setup();
  await upsertFurimCustomer(db, 'U1', { key_code: 'pb_a', mercari_url, plan_label: 'PBプラン', subscription_end_at: FUTURE, device_code: 'dev-now' });
  return { db, sqlite };
}

async function auth(db: D1Database, body: { discriminationCode?: string; mercariAccountUrl?: string }) {
  const res = await extApi.request(
    '/api/ext/v1/key-code-set',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FurimAuto-Client': 'ext/4.4.4' }, body: JSON.stringify({ keyCode: 'pb_a', ...body }) },
    { DB: db },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { success: boolean; error?: string; errorMessage: string; discriminationCode?: string };
}

async function reset(db: D1Database) {
  const client = { replyMessage: vi.fn().mockResolvedValue({}), pushMessage: vi.fn() };
  await handleKeywordAction(client as never, 'U1', 'rt', 'キーコードリセット', {} as never, db);
  expect(client.pushMessage).not.toHaveBeenCalled();
  return (client.replyMessage.mock.calls[0][1] as { text: string }[]).map((m) => m.text);
}

describe('登録の記録が無いブラウザ', () => {
  it('メルカリURLが届いていない → メルカリを開いて入れ直す案内。そのとおりにすればリセットなしで通る', async () => {
    const { db, sqlite } = await member(URL_A);
    const ng = await auth(db, {});
    expect(ng).toMatchObject({ success: false, error: MISMATCH });
    expect(ng.errorMessage).toContain('メルカリを開いたまま');
    expect(ng.errorMessage).toContain('もう一度キーコードを入力');
    expect(ng.errorMessage).not.toContain('登録し直された');
    expect(sqlite.prepare('SELECT error FROM furim_ext_errors').all()).toEqual([{ error: MISMATCH }]);
    expect((await auth(db, { mercariAccountUrl: URL_A })).success).toBe(true);
  });

  it.each([
    ['メルカリURLが未登録の人', null, undefined],
    ['登録と違うメルカリアカウントを開いている人', URL_A, URL_B],
  ])('%s は入れ直しても通らないので、今までの文のまま', async (_name, registered, sent) => {
    const { db } = await member(registered);
    expect(await auth(db, { mercariAccountUrl: sent })).toMatchObject({ success: false, error: MISMATCH, errorMessage: LEGACY });
  });
});

describe('一度通ったブラウザ', () => {
  it.each([['メルカリURLあり', URL_A], ['メルカリURLなし（自動化の途中の確認）', undefined]])('%s → 登録し直された可能性と、同時に使えるのは 1 台であること', async (_name, sent) => {
    const { db } = await member(URL_A);
    const ng = await auth(db, { discriminationCode: 'dev-old', mercariAccountUrl: sent });
    expect(ng).toMatchObject({ success: false, error: MISMATCH });
    expect(ng.errorMessage).toContain('登録し直された可能性があります');
    expect(ng.errorMessage).toContain('同時に使えるのは、1台');
    expect(ng.errorMessage).toContain('「キーコードリセット」とだけ送信');
    expect(ng.errorMessage).not.toContain('メルカリを開いたまま');
  });
});

describe('キーコードリセットの返信', () => {
  it('入力し直す案内より前に、ほかのパソコンの自動化を止める案内が出る', async () => {
    const { db } = await member(URL_A);
    const texts = await reset(db);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toBe('pb_a');
    const stop = texts[0].indexOf('そちらの自動化を止めて');
    expect(stop).toBeGreaterThan(0);
    expect(stop).toBeLessThan(texts[0].indexOf('お手数ですが次の対応'));
    expect((await auth(db, { discriminationCode: 'dev-new' })).success).toBe(true);
  });

  it('キーコードが無い人（解約など）への返信は今までと同じ', async () => {
    const { db } = await member(URL_A);
    await clearFurimCustomerKeyCode(db, 'U1');
    expect(await reset(db)).toEqual([
      '✅ リセットが完了しました。\n\n■ リセットされたもの\nキーコードとお使いの端末（ブラウザ）の紐づけを解除しました。\nキーコード自体・ご契約プラン・チケット残数はそのまま残っています。\n\n■ お手数ですが次の対応をお願いいたします\nリッチメニューの「キーコード発行」をタップしてキーコードを取得し、拡張機能のキーコード欄にもう一度入力してください。',
    ]);
  });
});

describe('ほかのエラー文は変えない', () => {
  it.each([
    [KEY_CODE_ERROR.NOT_FOUND, '入力されたキーコードは登録されていません。公式LINEを確認した上で正しいキーコードをご確認ください。'],
    [KEY_CODE_ERROR.KEY_CODE_RENEWED, 'ご利用中のプランが更新され、キーコードが新しく発行されています。お手数ですが、\n公式LINEにてキーコード発行をタップして新しいキーコードを発行した上で\n丸っとコピペにて入力をお願いいたします。'],
    [KEY_CODE_ERROR.PLAN_CANCELED, 'このプランは既にキャンセルされています。利用を再開したい場合は、再度サブスクリプション契約が必要です。'],
    [KEY_CODE_ERROR.EXPIRED, 'このキーコードの有効期限が切れています。サブスクリプションを更新してください。'],
    [KEY_CODE_ERROR.TRIAL_ENDED, '無料期間は終了しました。継続してご利用希望の場合は有料プランへご登録ください。'],
  ])('%s', (error, text) => {
    for (const discriminationCode of [null, 'dev-old']) {
      expect(keyCodeErrorMessage(error, { currentMercariUrl: URL_A, mercariAccountUrl: null, discriminationCode })).toBe(text);
    }
  });
});
