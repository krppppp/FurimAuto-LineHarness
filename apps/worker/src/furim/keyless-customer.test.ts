import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// 「解約済み」「友だち追加直後」「プラン変更で刷新済み」で、拡張のエラーと LINE の返信が分かれること（TB-6837）。
// 解約・発行は本番と同じ関数で書き、発行履歴は本物の SQLite のトリガーで作る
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
const { handleFurimAction } = await import('./actions.js');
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
const PLAN_URL = 'https://liff.line.me/test-plan';
const FUTURE = '2099-01-01T00:00:00.000+09:00';
const PAST = '2026-01-01T00:00:00.000+09:00';

async function auth(db: D1Database, keyCode: string, mercariAccountUrl?: string) {
  const res = await extApi.request(
    '/api/ext/v1/key-code-set',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-FurimAuto-Client': 'ext/4.4.4' }, body: JSON.stringify({ keyCode, mercariAccountUrl }) },
    { DB: db },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { success: boolean; error: string; errorMessage: string };
}

async function tapIssue(db: D1Database, lineUserId: string): Promise<string[]> {
  const client = { replyMessage: vi.fn().mockResolvedValue({}), pushMessage: vi.fn() };
  await handleFurimAction(client as never, lineUserId, 'rt', '【リッチメニュー】キーコード発行', { PLAN_BUILDER_LIFF_URL: PLAN_URL }, db);
  expect(client.pushMessage).not.toHaveBeenCalled();
  return (client.replyMessage.mock.calls[0][1] as { text: string }[]).map((m) => m.text);
}

async function cancel(db: D1Database, id: string) {
  await clearFurimCustomerKeyCode(db, id);
  await upsertFurimCustomer(db, id, { subscription_price: 0, plan_label: 'キャンセル済み' });
}

beforeEach(() => {
  clock = 0;
});

describe('解約済み（キーコードが空）', () => {
  it.each([
    ['メルカリURLあり', 'pb_old', URL_A],
    ['メルカリURLなし（発行履歴で分かる）', 'pb_old', undefined],
    ['履歴に無いキーコード＋メルカリURL', 'pb_before_history', URL_A],
  ])('拡張: %s → プランキャンセル済み', async (_name, keyCode, url) => {
    const { db, sqlite } = setup();
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_old', mercari_url: URL_A, plan_label: 'PBプラン', subscription_end_at: FUTURE });
    await cancel(db, 'U1');
    const r = await auth(db, keyCode, url);
    expect(r).toMatchObject({ success: false, error: 'プランキャンセル済み' });
    expect(r.errorMessage).toContain('既にキャンセルされています');
    expect(r.errorMessage).not.toContain('新しく発行');
    expect(sqlite.prepare('SELECT line_user_id, error FROM furim_ext_errors').all()).toEqual([{ line_user_id: 'U1', error: 'プランキャンセル済み' }]);
  });

  it('LINE: キーコードが無いこととプラン診断だけを 1 通で返す。顧客データは変えない', async () => {
    const { db, sqlite } = setup();
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_old', plan_label: 'PBプラン', subscription_end_at: FUTURE });
    await cancel(db, 'U1');
    const before = sqlite.prepare('SELECT * FROM furim_customers').all();
    const texts = await tapIssue(db, 'U1');
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('お使いいただけるキーコードがありません');
    expect(texts[0]).not.toContain('準備中');
    expect(texts[0].match(/https?:\/\/\S+/g)).toEqual([PLAN_URL]);
    expect(sqlite.prepare('SELECT * FROM furim_customers').all()).toEqual(before);
  });

  it('契約し直した人には、今までどおり新しいキーコードを返す。前のキーコードは「更新されました」', async () => {
    const { db } = setup();
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_old', mercari_url: URL_A, plan_label: 'PBプラン' });
    await cancel(db, 'U1');
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_new', key_code_issued: 1, plan_label: 'PBプラン', subscription_end_at: FUTURE });
    expect((await auth(db, 'pb_old', URL_A)).error).toBe('キーコードが更新されました');
    expect(await tapIssue(db, 'U1')).toEqual(['pb_new']);
  });

  it('同じメルカリURLで別の LINE から使い直している人は、今までどおり「更新されました」', async () => {
    const { db } = setup();
    await upsertFurimCustomer(db, 'U2', { key_code: 'pb_new', mercari_url: URL_A, plan_label: 'PBプラン' });
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_old', mercari_url: URL_A + '/', plan_label: 'PBプラン' });
    await cancel(db, 'U1');
    expect((await auth(db, 'pb_old', URL_A)).error).toBe('キーコードが更新されました');
  });
});

describe('解約の記録は無いが、期間が終わってキーコードが空', () => {
  it('拡張は無料期間終了、LINE はプラン診断', async () => {
    const { db } = setup();
    await upsertFurimCustomer(db, 'U1', { key_code: null, mercari_url: URL_A, plan_label: null, subscription_end_at: PAST });
    expect((await auth(db, 'zzz', URL_A)).error).toBe('無料期間終了');
    expect((await tapIssue(db, 'U1'))[0]).toContain(PLAN_URL);
  });
});

describe('友だち追加直後（まだ作られていない）', () => {
  it.each([
    ['顧客の行が無い', false],
    ['行はあるがキーコードがまだ無い', true],
  ])('%s → LINE は「10秒」、拡張は登録なし', async (_name, hasRow) => {
    const { db } = setup();
    if (hasRow) await upsertFurimCustomer(db, 'U1', { mercari_url: URL_A, subscription_end_at: FUTURE });
    expect(await tapIssue(db, 'U1')).toEqual(['まだ準備中なので10秒経ったらもう一回押してください🙇']);
    expect((await auth(db, 'zzz', URL_A)).error).toBe('該当レコードなし');
  });
});

describe('プラン変更で刷新済み', () => {
  it.each([['メルカリURLあり', URL_A], ['メルカリURLなし', undefined]])('%s → 今までどおり「新しく発行されています」と新しいキーコード', async (_name, url) => {
    const { db } = setup();
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_old', key_code_issued: 1, mercari_url: URL_A, plan_label: 'PBプラン', subscription_end_at: FUTURE });
    await upsertFurimCustomer(db, 'U1', { key_code: 'pb_new' });
    const r = await auth(db, 'pb_old', url);
    expect(r.error).toBe('キーコードが更新されました');
    expect(r.errorMessage).toContain('新しく発行されています');
    expect(await tapIssue(db, 'U1')).toEqual(['pb_new']);
  });
});
