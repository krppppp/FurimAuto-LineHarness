import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vite 5 は node:sqlite を組み込みと見なさず解決に失敗するので require で読む
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

const pushMessage = vi.fn();
vi.mock('@line-crm/line-sdk', () => ({ LineClient: vi.fn(() => ({ pushMessage })) }));
vi.mock('../utils/message-log.js', () => ({ logOutgoing: vi.fn() }));
vi.mock('./staff-notify.js', () => ({ notifyStaff: vi.fn() }));

const { settleReferralOnPayment, applyNextReward } = await import('./referral-reward.js');
const { recordReferral, countReferrals } = await import('./referral-store.js');
const { notifyStaff } = await import('./staff-notify.js');

const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../packages/db/migrations/${name}`, import.meta.url).href), 'utf8');
const table = (sql: string, name: string) => sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`))![0];

const C1500 = { name: 'アンバサダー1500円引きクーポン', id: 'amb1500' };
const C3000 = { name: 'アンバサダー3000円引きクーポン', id: 'amb3000' };

function setup() {
  const sqlite = new DatabaseSync(':memory:');
  const m069 = migration('069_furim_stage2.sql');
  sqlite.exec(table(m069, 'furim_referrals'));
  sqlite.exec('CREATE UNIQUE INDEX u ON furim_referrals(introduced_friend_id)');
  sqlite.exec(table(m069, 'furim_coupons'));
  sqlite.exec(migration('068_furim_customers.sql'));
  sqlite.exec('CREATE TABLE friends (id TEXT PRIMARY KEY, line_user_id TEXT, display_name TEXT, metadata TEXT)');
  // 切り替え前の行: 古い約束（付いているが未適用）と、取り消し済み
  sqlite.exec(`INSERT INTO furim_referrals (id, affiliate_id, ambassador_friend_id, introduced_friend_id, source, reward_coupon_name, reward_coupon_id, created_at)
    VALUES ('old_revoked', 'affR', 'fR', 'f_revoked', 'url', NULL, NULL, '2026-12-14')`);
  sqlite.exec(migration('096_furim_referral_first_payment.sql'));
  for (const c of [C1500, C3000]) sqlite.prepare('INSERT INTO furim_coupons (name, coupon_id) VALUES (?, ?)').run(c.name, c.id);
  for (const f of ['fA', 'fI', 'fI2']) {
    sqlite.prepare("INSERT INTO friends VALUES (?, ?, ?, '{}')").run(f, `U_${f}`, `名前${f}`);
    sqlite.prepare("INSERT INTO furim_customers (line_user_id, stripe_customer_id, created_at, updated_at) VALUES (?, ?, 'x', 'x')").run(`U_${f}`, `cus_${f}`);
  }
  const prepare = (sql: string) => {
    const bound = (args: unknown[]) => ({
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(args as never[])).changes) } }),
      first: async () => (sqlite.prepare(sql).get(...(args as never[])) as unknown) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...(args as never[])) }),
    });
    return { bind: (...args: unknown[]) => bound(args), ...bound([]) };
  };
  const db = { prepare } as unknown as D1Database;
  const row = (introduced: string) => sqlite.prepare('SELECT * FROM furim_referrals WHERE introduced_friend_id = ?').get(introduced) as Record<string, string | null>;
  return { sqlite, db, row };
}

type Discount = { id: string; coupon: { id: string } };
type Sub = { id: string; status: string; cancel_at_period_end?: boolean; metadata: Record<string, string>; discounts: Discount[] };

function stubStripe(init: { sub?: Partial<Sub> | null; customerDiscount?: boolean; cards?: Record<string, string[]>; oldCards?: Record<string, string[]> } = {}) {
  const sub: Sub | null = init.sub === null ? null : { id: 'sub_A', status: 'active', metadata: {}, discounts: [], ...init.sub };
  const cards = init.cards ?? { cus_fA: ['fp_a'], cus_fI: ['fp_i'], cus_fI2: ['fp_i2'] };
  const state = { sub, posts: 0, fail: '' };
  let n = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, req?: { method?: string; body?: URLSearchParams }) => {
    const u = new URL(url);
    const path = u.pathname.replace('/v1/', '');
    const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (state.fail && path.startsWith(state.fail)) return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500 });
    const cus = u.searchParams.get('customer') ?? '';
    if (path === 'payment_methods') return ok({ data: (cards[cus] ?? []).map((fingerprint) => ({ card: { fingerprint } })) });
    if (path === 'charges') return ok({ data: (init.oldCards?.[cus] ?? []).map((fingerprint) => ({ paid: true, payment_method_details: { card: { fingerprint } } })) });
    if (path === 'subscriptions') return ok({ data: sub && sub.status === 'active' ? [sub] : [] });
    if (path.startsWith('customers/')) return ok(init.customerDiscount ? { discount: { id: 'di_c' } } : {});
    if (path === 'subscriptions/sub_A' && sub) {
      if (req?.method === 'POST') {
        state.posts++;
        const next: Discount[] = [];
        for (const [k, v] of new URLSearchParams(String(req.body))) {
          if (k.startsWith('metadata[')) sub.metadata[k.slice(9, -1)] = v;
          else if (k.endsWith('[discount]')) next.push(sub.discounts.find((d) => d.id === v)!);
          else if (k.endsWith('[coupon]')) next.push({ id: `di_${++n}`, coupon: { id: v } });
        }
        sub.discounts = next;
      }
      return ok(sub);
    }
    throw new Error(`unexpected ${path}`);
  }));
  return state;
}

const env = { STRIPE_SECRET_KEY: 'sk_test', LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never;
const refer = (db: D1Database, introduced: string, c: { name: string; id: string } | null = C1500) =>
  recordReferral(db, { affiliateId: 'affA', ambassadorFriendId: 'fA', introducedFriendId: introduced, source: 'url', pendingCouponName: c?.name, pendingCouponId: c?.id });
const pay = (db: D1Database, amountPaid: number, over: { friend?: string; ref?: string; isRetry?: boolean } = {}) => {
  const friend = over.friend ?? 'fI';
  return settleReferralOnPayment(db, env, { introducedFriendId: friend, introducedCustomerId: `cus_${friend}`, amountPaid, paymentRef: over.ref ?? 'in_1', isRetry: over.isRetry });
};
const texts = () => pushMessage.mock.calls.map((c) => (c[1] as { text: string }[])[0].text);

beforeEach(() => {
  vi.clearAllMocks();
  pushMessage.mockResolvedValue({});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('紹介した会員のクーポンは、紹介された人が初めて払ったときに付く（TB-5625）', () => {
  it('コードを入れただけでは、紹介した会員が支払っても積まれない', async () => {
    const { db } = setup();
    const stripe = stubStripe();
    await refer(db, 'fI');
    expect(await applyNextReward(db, env, { ambassadorFriendId: 'fA', customerId: 'cus_fA', subscriptionId: 'sub_A' })).toEqual({ status: 'none' });
    expect(stripe.sub!.discounts).toEqual([]);
    expect((await countReferrals(db, 'affA')).rewarded).toBe(0);
  });

  it('0 円では付かず、初めて払ったら 1 枚積んで 1 通知らせる。次の支払いでは増えない', async () => {
    const { db, row } = setup();
    const stripe = stubStripe({ sub: { discounts: [{ id: 'di_combo', coupon: { id: 'combo' } }] } });
    await refer(db, 'fI');
    expect(await pay(db, 0, { ref: 'in_0' })).toBe('not_target');
    expect(row('fI').reward_coupon_id).toBeNull();
    expect(await pay(db, 1490)).toBe('granted');
    expect(stripe.sub!.discounts.map((d) => d.coupon.id)).toEqual(['combo', 'amb1500']);
    expect(row('fI')).toMatchObject({ reward_coupon_id: 'amb1500', reward_granted_ref: 'in_1' });
    expect(row('fI').reward_applied_at).toBeTruthy();
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('次回のお支払い');
    expect(await pay(db, 2980, { ref: 'in_2' })).toBe('not_target');
    expect(stripe.posts).toBe(1);
  });

  it('同じ通知が 2 回来ても 1 枚・1 通', async () => {
    const { db } = setup();
    const stripe = stubStripe();
    await refer(db, 'fI');
    await pay(db, 1490);
    await pay(db, 1490, { isRetry: true });
    expect(stripe.posts).toBe(1);
    expect(texts()).toHaveLength(1);
  });

  it('同時に 2 本走っても、付くのは 1 枚', async () => {
    const { db } = setup();
    const stripe = stubStripe();
    await refer(db, 'fI');
    const r = await Promise.all([pay(db, 1490), pay(db, 1490)]);
    expect(r.sort()).toEqual(['granted', 'not_target']);
    expect(stripe.sub!.discounts).toHaveLength(1);
  });

  it('付けた直後に Stripe が落ちたら throw し、再処理で続きから 1 枚積む', async () => {
    const { db, row } = setup();
    const stripe = stubStripe();
    await refer(db, 'fI');
    stripe.fail = 'subscriptions/';
    await expect(pay(db, 1490)).rejects.toThrow(/down/);
    expect(row('fI').reward_granted_at).toBeTruthy();
    expect(row('fI').reward_applied_at).toBeNull();
    stripe.fail = '';
    expect(await pay(db, 1490, { isRetry: true })).toBe('granted');
    expect(stripe.sub!.discounts).toHaveLength(1);
    expect(texts()).toHaveLength(1);
  });

  it('Stripe に積めたのに D1 の記録だけ落ちていても、次の支払いで 2 枚目を積まない', async () => {
    const { db, sqlite, row } = setup();
    const stripe = stubStripe();
    await refer(db, 'fI');
    await pay(db, 1490);
    sqlite.exec('UPDATE furim_referrals SET reward_applied_at = NULL');
    stripe.sub!.discounts = [];
    await applyNextReward(db, env, { ambassadorFriendId: 'fA', customerId: 'cus_fA', subscriptionId: 'sub_A' });
    expect(stripe.posts).toBe(1);
    expect(row('fI').reward_applied_at).toBeTruthy();
  });
});

describe('払った時点の、紹介した会員の状態', () => {
  it.each([
    ['もう解約している', { sub: null }, 'ご利用中のお支払いで'],
    ['解約を予約している', { sub: { cancel_at_period_end: true } }, 'ご利用中のお支払いで'],
    ['年払い中', { sub: { discounts: [{ id: 'di_ap', coupon: { id: 'annual-prepay-12m' } }] } }, '月払いに戻ったあと'],
    ['前の紹介クーポンが残っている', { sub: { discounts: [{ id: 'di_r', coupon: { id: 'amb3000' } }] } }, '先に付いているクーポンから順に'],
    ['顧客に別の割引が付いている', { customerDiscount: true }, '先に付いているクーポンから順に'],
  ])('%s: 枚数には数えて残し、積まない', async (_name, stripeInit, notice) => {
    const { db, row } = setup();
    const stripe = stubStripe(stripeInit as never);
    await refer(db, 'fI');
    expect(await pay(db, 1490)).toBe('granted');
    expect(stripe.posts).toBe(0);
    expect(row('fI')).toMatchObject({ reward_coupon_id: 'amb1500', reward_applied_at: null });
    expect(texts()[0]).toContain(notice);
  });

  it('待っていた分は、次の支払いのときに 1 枚ずつ積まれる', async () => {
    const { db, row } = setup();
    const stripe = stubStripe();
    await refer(db, 'fI');
    await refer(db, 'fI2', C3000);
    await pay(db, 1490);
    await pay(db, 1490, { friend: 'fI2', ref: 'in_9' });
    expect(stripe.sub!.discounts.map((d) => d.coupon.id)).toEqual(['amb1500']);
    stripe.sub!.discounts = []; // 請求 1 回で使い切った
    await applyNextReward(db, env, { ambassadorFriendId: 'fA', customerId: 'cus_fA', subscriptionId: 'sub_A' });
    expect(stripe.sub!.discounts.map((d) => d.coupon.id)).toEqual(['amb3000']);
    expect(row('fI2').reward_applied_at).toBeTruthy();
  });
});

describe('対象にしないもの・止めるもの', () => {
  it('同じカードなら付けずに担当へ 1 回だけ知らせ、別のカードで払い直しても付かない', async () => {
    const { db, row } = setup();
    const stripe = stubStripe({ cards: { cus_fA: ['same'], cus_fI: ['same'] } });
    await refer(db, 'fI');
    expect(await pay(db, 1490)).toBe('held_same_card');
    expect(await pay(db, 1490)).toBe('not_target');
    expect(row('fI')).toMatchObject({ reward_hold_reason: 'same_card', reward_coupon_id: null });
    expect(notifyStaff).toHaveBeenCalledTimes(1);
    expect(stripe.posts).toBe(0);
    expect(pushMessage).not.toHaveBeenCalled();
  });

  it('外したカードも支払い履歴から比べる', async () => {
    const { db } = setup();
    stubStripe({ cards: { cus_fA: ['new'], cus_fI: ['i'] }, oldCards: { cus_fA: ['i'] } });
    await refer(db, 'fI');
    expect(await pay(db, 1490)).toBe('held_same_card');
  });

  it('カードを読めないとき: 1 回目は throw、再処理でも読めなければ付けて担当に知らせる', async () => {
    const { db, row } = setup();
    const stripe = stubStripe();
    stripe.fail = 'charges';
    await refer(db, 'fI');
    await expect(pay(db, 1490)).rejects.toThrow();
    expect(row('fI').reward_granted_at).toBeNull();
    expect(await pay(db, 1490, { isRetry: true })).toBe('granted');
    expect(notifyStaff).toHaveBeenCalledTimes(1);
  });

  it('10 枚は実際に付いた枚数で数える。11 枚目は付かない', async () => {
    const { db, sqlite, row } = setup();
    stubStripe();
    for (let i = 0; i < 10; i++) {
      sqlite.prepare("INSERT INTO furim_referrals (id, affiliate_id, ambassador_friend_id, introduced_friend_id, source, reward_coupon_name, reward_coupon_id, reward_applied_at, created_at) VALUES (?, 'affA', 'fA', ?, 'url', 'x', 'x', 'x', '2026-01-01')").run(`g${i}`, `g${i}`);
    }
    await refer(db, 'fI');
    expect(await pay(db, 1490)).toBe('held_limit');
    expect(row('fI').reward_hold_reason).toBe('limit');
    expect((await countReferrals(db, 'affA')).rewarded).toBe(10);
  });

  it('取り消し済みの紹介・紹介パートナーの紹介は、払っても付かない', async () => {
    const { db, row } = setup();
    const stripe = stubStripe();
    expect(await pay(db, 1490, { friend: 'f_revoked' })).toBe('not_target');
    await recordReferral(db, { affiliateId: 'affP', ambassadorFriendId: null, introducedFriendId: 'fI', source: 'url' });
    expect(await pay(db, 1490)).toBe('not_target');
    expect(row('f_revoked').reward_coupon_id).toBeNull();
    expect(stripe.posts).toBe(0);
  });

  it('切り替え前の待ちのクーポンは、今までどおり紹介した会員の次の支払いで積まれる', async () => {
    const { db, sqlite, row } = setup();
    const stripe = stubStripe();
    sqlite.exec("INSERT INTO furim_referrals (id, affiliate_id, ambassador_friend_id, introduced_friend_id, source, reward_coupon_name, reward_coupon_id, created_at) VALUES ('old', 'affA', 'fA', 'f_old', 'url', 'アンバサダー3000円引きクーポン', 'amb3000', '2026-12-10')");
    await applyNextReward(db, env, { ambassadorFriendId: 'fA', customerId: 'cus_fA', subscriptionId: 'sub_A' });
    expect(stripe.sub!.discounts.map((d) => d.coupon.id)).toEqual(['amb3000']);
    expect(row('f_old').reward_applied_at).toBeTruthy();
  });
});
