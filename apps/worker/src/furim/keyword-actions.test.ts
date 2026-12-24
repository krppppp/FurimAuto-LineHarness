import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 実体を使う。GAS は呼ばない（TB-940）。fetch を差し替えて script.google.com へ行かないことを確かめる

const { processReferral, handleKeywordAction } = await import('./keyword-actions.js');

function makeClient() {
  return {
    replyMessage: vi.fn().mockResolvedValue({}),
    pushMessage: vi.fn().mockResolvedValue({}),
  };
}

type Write = { sql: string; args: unknown[] };

/**
 * 紹介処理（D1 だけで完結・Capsec #244）用の簡易 D1。SQL とバインド値でルーティングする。
 */
function makeReferralDb(opts: {
  introduced?: Record<string, unknown> | null;
  ambassador?: Record<string, unknown> | null;
  affiliate?: Record<string, unknown> | null;
  alreadyTag?: boolean;
  referralRow?: Record<string, unknown> | null;
  customers?: Record<string, Record<string, unknown>>;
  coupons?: Record<string, string>;
  counts?: { total: number; rewarded: number; applied: number };
} = {}) {
  const writes: Write[] = [];
  const coupons = opts.coupons ?? { 'お友達紹介初回月額プラン半額クーポン': 'IDLf7QBx', 'アンバサダー1500円引きクーポン': 'Tb8WoYb4' };
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            run: async () => { writes.push({ sql, args }); return { meta: { changes: 1 } }; },
            all: async () => ({ results: [] }),
            first: async () => {
              if (/FROM friends WHERE line_user_id/.test(sql) && /SELECT \*/.test(sql)) {
                if (args[0] === 'Uintroduced') return opts.introduced === undefined ? { id: 'friend1', line_user_id: 'Uintroduced', display_name: '太郎', plan_name: null, metadata: '{}' } : opts.introduced;
                if (args[0] === 'Uamb') return opts.ambassador === undefined ? { id: 'friendA', line_user_id: 'Uamb', display_name: 'アンバ', plan_name: 'PBプラン:メルカリ 全自動化プラン', metadata: '{}' } : opts.ambassador;
                return null;
              }
              if (/FROM friends WHERE id = \?/.test(sql)) return opts.ambassador === undefined ? { id: 'friendA', line_user_id: 'Uamb', display_name: 'アンバ', plan_name: 'PBプラン:メルカリ 全自動化プラン', metadata: '{}' } : opts.ambassador;
              if (/SELECT metadata FROM friends/.test(sql)) return null;
              if (/FROM tags WHERE name/.test(sql)) return { id: 'introtag' };
              if (/FROM friend_tags WHERE friend_id/.test(sql)) return opts.alreadyTag ? { 1: 1 } : null;
              if (/FROM furim_referrals WHERE introduced_friend_id/.test(sql)) return opts.referralRow ?? null;
              if (/FROM affiliates WHERE code/.test(sql)) return opts.affiliate === undefined ? { id: 'aff1', code: 'AMB12345', friend_id: 'friendA' } : opts.affiliate;
              if (/FROM furim_customers WHERE line_user_id/.test(sql)) {
                const c = opts.customers ?? { Uintroduced: { stripe_customer_id: 'cus_intro', subscription_end_at: '2026-09-27 12:00:00' }, Uamb: { stripe_customer_id: 'cus_amb' } };
                return c[String(args[0])] ?? null;
              }
              if (/FROM furim_coupons WHERE name/.test(sql)) { const id = coupons[String(args[0])]; return id ? { coupon_id: id } : null; }
              if (/count\(\*\) AS total/.test(sql)) return opts.counts ?? { total: 0, rewarded: 0, applied: 0 };
              if (/reward_applied_at IS NULL/.test(sql) && /ORDER BY created_at LIMIT 1/.test(sql)) return { id: 'ref-new', reward_coupon_name: 'アンバサダー1500円引きクーポン', reward_coupon_id: 'Tb8WoYb4' };
              if (/FROM scenarios WHERE name/.test(sql)) return null;
              return null;
            },
          };
        },
      };
    },
  };
  return { db, writes };
}

const beforeEnv = { STRIPE_SECRET_KEY: 'sk_test' };
const FROM = '2026-01-01T00:00:00+09:00';
const env = { ...beforeEnv, FURIM_REFERRAL_FIRST_PAYMENT_FROM: FROM };

function stubStripe(opts: { monthly?: number | null; tieredSites?: number; subscriptionsDown?: boolean; ambassadorDiscount?: boolean } = {}) {
  const calls: Array<{ url: string; body?: string; method?: string }> = [];
  const fetchStub = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, body: init?.body, method: init?.method });
    if (/\/v1\/subscriptions\?customer=/.test(url)) {
      if (opts.subscriptionsDown) return { ok: false, status: 500, json: async () => ({}) };
      if (opts.monthly === null) return { ok: true, json: async () => ({ data: [] }) };
      return { ok: true, json: async () => ({ data: [{ items: { data: [
        { price: { unit_amount: opts.monthly ?? 5980 }, quantity: 1 },
        ...(opts.tieredSites ? [{ price: { id: 'price_amc', unit_amount: null, billing_scheme: 'tiered' }, quantity: opts.tieredSites }] : []),
      ] } }] }) };
    }
    if (/\/v1\/prices\/price_amc\?expand\[\]=tiers$/.test(url)) {
      return { ok: true, json: async () => ({ tiers: [{ up_to: 2, flat_amount: 2980 }, { up_to: null, unit_amount: 1980 }] }) };
    }
    if (opts.ambassadorDiscount && /\/v1\/customers\/cus_amb$/.test(url) && !init?.method) return { ok: true, json: async () => ({ discount: { id: 'x' } }) };
    return { ok: true, json: async () => ({}), text: async () => '' };
  });
  vi.stubGlobal('fetch', fetchStub);
  return calls;
}

// 台帳の INSERT のうち、付いたクーポン・予定のクーポン・付かない理由
const rewardArgs = (insert: Write | undefined) => insert?.args.slice(7, 12);

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('processReferral（D1 だけで完結・Capsec #244）', () => {
  it('被紹介者に既に紹介経由タグがある → Stripe を呼ばず already_referred', async () => {
    const calls = stubStripe();
    const client = makeClient();
    const { db, writes } = makeReferralDb({ alreadyTag: true });

    const result = await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, {});

    expect(result).toEqual({ ok: false, reason: 'already_referred' });
    expect(calls).toHaveLength(0);
    expect(writes.filter((w) => /INSERT INTO furim_referrals/.test(w.sql))).toHaveLength(0);
  });

  it('紹介台帳に被紹介者が居ても already_referred（タグ無しでも）', async () => {
    stubStripe();
    const client = makeClient();
    const { db } = makeReferralDb({ referralRow: { id: 'r0', affiliate_id: 'aff9' } });
    const result = await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, { replyToken: 'rt' });
    expect(result).toEqual({ ok: false, reason: 'already_referred' });
    expect((client.replyMessage.mock.calls[0][1] as { text: string }[])[0].text).toContain('すでに適用済み');
  });

  it('適用済みは replyToken があれば reply、無ければ push、silent なら何も送らない', async () => {
    stubStripe();
    const c1 = makeClient();
    await processReferral(c1 as never, 'Uintroduced', 'AMB12345', env, makeReferralDb({ alreadyTag: true }).db as never, { replyToken: 'rt' });
    expect(c1.replyMessage).toHaveBeenCalledOnce();
    expect(c1.pushMessage).not.toHaveBeenCalled();
    const c2 = makeClient();
    await processReferral(c2 as never, 'Uintroduced', 'AMB12345', env, makeReferralDb({ alreadyTag: true }).db as never, {});
    expect(c2.pushMessage.mock.calls[0][0]).toBe('Uintroduced');
    const c3 = makeClient();
    await processReferral(c3 as never, 'Uintroduced', 'AMB12345', env, makeReferralDb({ alreadyTag: true }).db as never, { silent: true });
    expect(c3.replyMessage).not.toHaveBeenCalled();
    expect(c3.pushMessage).not.toHaveBeenCalled();
  });

  it('被紹介者が未登録 → introduced_not_registered（通知なし）', async () => {
    stubStripe();
    const client = makeClient();
    const result = await processReferral(client as never, 'Uintroduced', 'AMB12345', env, makeReferralDb({ introduced: null }).db as never, {});
    expect(result).toEqual({ ok: false, reason: 'introduced_not_registered' });
    expect(client.pushMessage).not.toHaveBeenCalled();
  });

  it('アンバサダーコードが affiliates に無い → invalid_code（文面は従来どおり）', async () => {
    stubStripe();
    const client = makeClient();
    const result = await processReferral(client as never, 'Uintroduced', 'ZZZZZZZZ', env, makeReferralDb({ affiliate: null }).db as never, { replyToken: 'rt' });
    expect(result).toEqual({ ok: false, reason: 'invalid_code' });
    expect((client.replyMessage.mock.calls[0][1] as { text: string }[])[0].text).toContain('友達紹介コードが有効ではない');
  });

  it('被紹介者が有料会員（plan_name に「プラン」）→ paid_member', async () => {
    stubStripe();
    const client = makeClient();
    const { db } = makeReferralDb({ introduced: { id: 'friend1', line_user_id: 'Uintroduced', display_name: '太郎', plan_name: 'PBプラン:メルカリ 基本プラン', metadata: '{}' } });
    const result = await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, { replyToken: 'rt' });
    expect(result).toEqual({ ok: false, reason: 'paid_member' });
    expect((client.replyMessage.mock.calls[0][1] as { text: string }[])[0].text).toContain('対象外');
  });

  it('自己紹介（アンバサダー本人）→ self_referral', async () => {
    stubStripe();
    const client = makeClient();
    const { db } = makeReferralDb({ ambassador: { id: 'friend1', line_user_id: 'Uintroduced', display_name: '太郎', plan_name: null, metadata: '{}' } });
    const result = await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, {});
    expect(result).toEqual({ ok: false, reason: 'self_referral' });
  });

  it('紹介者の月額に巡回オプション（段階料金）も入れて報酬クーポンの帯を決める（TB-5815）', async () => {
    stubStripe({ monthly: 5980, tieredSites: 2 });
    const { db, writes } = makeReferralDb({ coupons: { 'お友達紹介初回月額プラン半額クーポン': 'IDLf7QBx', 'アンバサダー3000円引きクーポン': 'c3000' } });

    await processReferral(makeClient() as never, 'Uintroduced', 'AMB12345', env, db as never, { replyToken: 'rt' });

    const insert = writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql));
    expect(insert?.args).toContain('アンバサダー3000円引きクーポン'); // 5980 + 2980 = 8960 円
  });

  it('成立: 台帳に記録 → 被紹介者に半額クーポン → 期限 +7 日（D1）→ 2 通の通知。紹介した会員のクーポンは予定だけで、まだ付けない（TB-5625）', async () => {
    const calls = stubStripe({ monthly: 5980 });
    const client = makeClient();
    const { db, writes } = makeReferralDb();

    const result = await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, { replyToken: 'rt' });

    expect(result).toEqual({ ok: true });
    expect(calls.some((c) => c.url.includes('script.google.com'))).toBe(false);
    const insert = writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql));
    expect(insert?.args).toContain('friend1');
    expect(insert?.args).toContain('アンバサダー1500円引きクーポン'); // 5980 円 → 1500 円帯
    expect(insert?.args).toContain('IDLf7QBx');
    // 被紹介者の Stripe 顧客に半額クーポン
    const introducedPost = calls.find((c) => c.url.endsWith('/v1/customers/cus_intro') && c.method === 'POST');
    expect(introducedPost?.body).toContain('coupon=IDLf7QBx');
    expect(introducedPost?.body).toContain('metadata%5BambassadorStripeID%5D=cus_amb');
    // +7 日: 2026-09-27 12:00:00 → D1 は ISO+09:00（Capsec #260）
    const extend = writes.find((w) => /INSERT INTO furim_customers/.test(w.sql) && w.sql.includes('subscription_end_at'));
    expect(extend?.args).toContain('2026-10-04T12:00:00.000+09:00');
    expect(writes.some((w) => /gas_retry_jobs/.test(w.sql))).toBe(false);
    // 通知: 被紹介者は reply、アンバサダーは push（まだ付かない文面）
    expect((client.replyMessage.mock.calls[0][1] as { text: string }[])[0].text).toContain('無料試用期間を1週間追加');
    expect(client.pushMessage.mock.calls[0][0]).toBe('Uamb');
    expect((client.pushMessage.mock.calls[0][1] as { text: string }[])[0].text).toBe(
      'お友達の太郎様が、あなたの紹介で登録しました。ご紹介ありがとうございます。\n\n割引クーポンは、まだ付いていません。お友達が月額プランに入り、初めてお支払いをしたときに、1,500円引きクーポンが1枚付きます。\n\n登録や無料のお試しだけでは付きません。あなたと同じカードでのお支払いも対象外です。付くのは最大10枚です。\n\n付いたら、このLINEでお知らせします。',
    );
    expect(rewardArgs(insert)).toEqual([null, null, 'アンバサダー1500円引きクーポン', 'Tb8WoYb4', null]);
    expect(calls.some((c) => c.method === 'POST' && c.body?.includes('Tb8WoYb4'))).toBe(false);
    expect(writes.some((w) => /UPDATE furim_referrals/.test(w.sql))).toBe(false);
    // 紹介経由タグ
    expect(writes.some((w) => /INSERT OR IGNORE INTO friend_tags/.test(w.sql))).toBe(true);
  });

  it('報酬クーポンが 10 枚に達していれば、増えないことを知らせ、理由を残す', async () => {
    stubStripe();
    const client = makeClient();
    const { db, writes } = makeReferralDb({ counts: { total: 12, rewarded: 10, applied: 10 } });
    await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, {});
    const insert = writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql));
    expect(insert?.args).not.toContain('アンバサダー1500円引きクーポン');
    expect(rewardArgs(insert)).toEqual([null, null, null, null, 'limit']);
    expect((client.pushMessage.mock.calls[1][1] as { text: string }[])[0].text).toBe('お友達の太郎様が、あなたの紹介で登録しました。ご紹介ありがとうございます。\n\n割引クーポンは、これまでに上限の10枚まで付いています。今回の紹介では増えません。');
  });

  it('紹介した会員に月額プランが無ければ、付かないことを知らせ、理由を残す', async () => {
    stubStripe({ monthly: null });
    const client = makeClient();
    const { db, writes } = makeReferralDb();
    await processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, {});
    expect(rewardArgs(writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql)))).toEqual([null, null, null, null, 'no_plan']);
    expect((client.pushMessage.mock.calls[1][1] as { text: string }[])[0].text).toBe('お友達の太郎様が、あなたの紹介で登録しました。ご紹介ありがとうございます。\n\n今回の紹介では、割引クーポンは付きません。お友達が登録した時点で、あなたが月額プラン（年払いを含む）をご利用中の場合が対象です。');
  });

  it('Stripe を読めないときは「プランなし」と案内せず、台帳に書く前に止める', async () => {
    stubStripe({ subscriptionsDown: true });
    const client = makeClient();
    const { db, writes } = makeReferralDb();
    await expect(processReferral(client as never, 'Uintroduced', 'AMB12345', env, db as never, {})).rejects.toThrow(/500/);
    expect(writes).toEqual([]);
    expect(client.pushMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['1 ミリ秒前', Date.parse(FROM) - 1, FROM, false],
    ['ちょうど 0:00', Date.parse(FROM), FROM, true],
    ['未設定', Date.parse(FROM), undefined, false],
    ['時差の無い値', Date.parse(FROM) + 1e10, '2026-01-01T00:00:00', false],
  ])('切り替えの境目: %s', async (_name, registeredAtMs, from, after) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls = stubStripe();
    const client = makeClient();
    const { db, writes } = makeReferralDb();
    await processReferral(client as never, 'Uintroduced', 'AMB12345', { ...beforeEnv, FURIM_REFERRAL_FIRST_PAYMENT_FROM: from }, db as never, { registeredAtMs });
    const reward = ['アンバサダー1500円引きクーポン', 'Tb8WoYb4'];
    expect(rewardArgs(writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql)))).toEqual(after ? [null, null, ...reward, null] : [...reward, null, null, null]);
    expect(calls.some((c) => c.method === 'POST' && c.body?.includes('Tb8WoYb4'))).toBe(!after);
    expect((client.pushMessage.mock.calls[1][1] as { text: string }[])[0].text).toContain(after ? 'まだ付いていません' : 'それに伴いアンバサダー1500円引きクーポンを付与いたしました');
  });

  it('切り替え前: 先の割引があれば未来の支払いに、10 枚なら感謝だけ（今までの文のまま・理由は残さない）', async () => {
    const calls = stubStripe({ ambassadorDiscount: true });
    const c1 = makeClient();
    await processReferral(c1 as never, 'Uintroduced', 'AMB12345', beforeEnv, makeReferralDb().db as never, {});
    expect((c1.pushMessage.mock.calls[1][1] as { text: string }[])[0].text).toContain('未来の支払いに充当');
    expect(calls.some((c) => c.method === 'POST' && c.body?.includes('Tb8WoYb4'))).toBe(false);
    const c2 = makeClient();
    const { db, writes } = makeReferralDb({ counts: { total: 12, rewarded: 10, applied: 10 } });
    await processReferral(c2 as never, 'Uintroduced', 'AMB12345', beforeEnv, db as never, {});
    expect((c2.pushMessage.mock.calls[1][1] as { text: string }[])[0].text).toContain('数多くのご紹介');
    expect(rewardArgs(writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql)))).toEqual([null, null, null, null, null]);
  });

  it('紹介パートナー（affiliates.friend_id NULL）: 被紹介者の特典だけ動き、紹介元への報酬・通知は動かない（TB-1967）', async () => {
    const calls = stubStripe();
    const client = makeClient();
    const { db, writes } = makeReferralDb({ affiliate: { id: 'affP', code: 'agency_konposamurai', friend_id: null } });

    const result = await processReferral(client as never, 'Uintroduced', 'agency_konposamurai', env, db as never, { refCode: 'agency_konposamurai' });

    expect(result).toEqual({ ok: true });
    const insert = writes.find((w) => /INSERT INTO furim_referrals/.test(w.sql));
    expect(insert?.args.slice(0, 5)).toEqual([expect.any(String), 'affP', null, 'friend1', 'agency_konposamurai']);
    expect(insert?.args).not.toContain('アンバサダー1500円引きクーポン');
    const introducedPost = calls.find((c) => c.url.endsWith('/v1/customers/cus_intro') && c.method === 'POST');
    expect(introducedPost?.body).toContain('coupon=IDLf7QBx');
    expect(introducedPost?.body).toContain('metadata%5BambassadorStripeID%5D=&');
    expect(writes.find((w) => /INSERT INTO furim_customers/.test(w.sql) && w.sql.includes('subscription_end_at'))?.args).toContain('2026-10-04T12:00:00.000+09:00');
    expect(calls.some((c) => /subscriptions\?customer=|\/v1\/customers\/cus_amb/.test(c.url))).toBe(false);
    expect(client.pushMessage).toHaveBeenCalledOnce();
    expect(client.pushMessage.mock.calls[0][0]).toBe('Uintroduced');
    expect(writes.some((w) => /UPDATE furim_referrals SET reward_applied_at/.test(w.sql))).toBe(false);
    expect(writes.some((w) => /INSERT OR IGNORE INTO friend_tags/.test(w.sql))).toBe(true);
  });
});

// キーコードは D1 furim_customers から読む（Capsec #243）。GAS getKeyCode は呼ばない
function makeKeycodeDb(keyCode: string | null) {
  const stmt = {
    bind: vi.fn(),
    run: vi.fn().mockResolvedValue({}),
    first: vi.fn().mockImplementation(async () => (keyCode ? { key_code: keyCode } : null)),
  };
  stmt.bind.mockReturnValue(stmt);
  return { prepare: vi.fn().mockReturnValue(stmt) };
}

describe('handleKeywordAction キーコードリセットの特別対応（段階2.5: D1 で完結・GAS resetKeyCode は削除）', () => {
  it('【キーワード】プレフィックスなしでも動き、D1 の端末判定を解除して説明＋キーコード単体を一括で返信する（GAS は呼ばない）', async () => {
    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', fetchStub);
    const client = makeClient();
    const db = makeKeycodeDb('pb_test123');

    const result = await handleKeywordAction(client as never, 'Uuser', 'rt', 'キーコードリセット', env, db as never);

    expect(result).toBe(true);
    expect(fetchStub).not.toHaveBeenCalled();
    const sqls = db.prepare.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(sqls.some((q: string) => /INSERT INTO furim_customers/.test(q) && /device_code/.test(q))).toBe(true);
    const messages = client.replyMessage.mock.calls[0][1];
    expect(messages).toHaveLength(2);
    expect(messages[0].text).toContain('リセットされたもの');
    expect(messages[0].text).toContain('お手数ですが次の対応をお願いいたします');
    // キーコードはコピーしやすいよう単体メッセージ
    expect(messages[1].text).toBe('pb_test123');
    expect(sqls.some((q: string) => q.includes('gas_retry_jobs'))).toBe(false);
  });

  it('キーコードが取得できなくても、メニュー誘導つきの説明だけで返す', async () => {
    const client = makeClient();

    const result = await handleKeywordAction(client as never, 'Uuser', 'rt', 'キーコードリセット', env, makeKeycodeDb(null) as never);

    expect(result).toBe(true);
    const messages = client.replyMessage.mock.calls[0][1];
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toContain('キーコード発行');
  });

  it('文中に含まれる場合でも部分一致で発火する（既存の他キーワードと同じ判定方式）', async () => {
    const client = makeClient();

    const result = await handleKeywordAction(client as never, 'Uuser', 'rt', 'お手数ですがキーコードリセットお願いします', env);

    expect(result).toBe(true);
    expect(client.replyMessage).toHaveBeenCalledTimes(1);
  });

  it('40 字を超える文・バグ報告のひな形は、含まれていてもリセットしない（Capsec #298・統括決定）', async () => {
    const client = makeClient();
    const db = makeKeycodeDb('pb_test123');
    const pasted = '✕ 認証できませんでした\n理由：このキーコードは別の端末で既に使用されているか、紐付けが処理中です。\nLINE で「キーコードリセット」と送信してください。';
    const bugReport = '【バグ・エラー報告フォーマット】\nバグ・エラー内容：キーコードリセット';

    expect(await handleKeywordAction(client as never, 'Uuser', 'rt', pasted, env, db as never)).toBe(false);
    expect(await handleKeywordAction(client as never, 'Uuser', 'rt', bugReport, env, db as never)).toBe(false);
    expect(client.replyMessage).not.toHaveBeenCalled();
    const sqls = db.prepare.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(sqls.some((q: string) => /device_code/.test(q))).toBe(false);
  });

  it('従来通り【キーワード】プレフィックス付きでも動く', async () => {
    const client = makeClient();

    const result = await handleKeywordAction(client as never, 'Uuser', 'rt', '【キーワード】キーコードリセット', env);

    expect(result).toBe(true);
    expect(client.replyMessage).toHaveBeenCalledTimes(1);
  });

  it('replyが失敗してもpushで完了通知を届ける（リセット自体は成功しているため）', async () => {
    const client = makeClient();
    client.replyMessage.mockRejectedValueOnce(new Error('Invalid reply token'));

    const result = await handleKeywordAction(client as never, 'Uuser', 'rt', '【キーワード】キーコードリセット', env, makeKeycodeDb('pb_test123') as never);

    expect(result).toBe(true);
    // 例外を外へ投げない（呼び出し元がエラー文言に化けさせないため）。reply と同じ2通をpushで届ける
    const pushed = client.pushMessage.mock.calls[0][1];
    expect(pushed).toHaveLength(2);
    expect(pushed[1].text).toBe('pb_test123');
  });

  it('replyが成功したときはpushしない（無駄な二重送信をしない）', async () => {
    const client = makeClient();

    await handleKeywordAction(client as never, 'Uuser', 'rt', 'キーコードリセット', env, makeKeycodeDb('pb_test123') as never);

    expect(client.replyMessage).toHaveBeenCalledTimes(1);
    expect(client.pushMessage).not.toHaveBeenCalled();
  });

  it('無関係なメッセージには反応しない', async () => {
    const client = makeClient();

    const result = await handleKeywordAction(client as never, 'Uuser', 'rt', 'こんにちは', env);

    expect(result).toBe(false);
    expect(client.replyMessage).not.toHaveBeenCalled();
  });
});
