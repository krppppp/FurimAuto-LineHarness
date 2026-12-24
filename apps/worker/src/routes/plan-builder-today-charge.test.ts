import { afterEach, describe, expect, it, vi } from 'vitest';
import { sheetMasterRows } from '../furim/__fixtures__/master-fixture.js';
import { handlePlanChangeMessage } from '../furim/plan-change.js';
import { planBuilder } from './plan-builder.js';

// 「本日のお支払い」は、確定した日に請求される額と同じにする（TB-5828）。
// Stripe の見積もり（invoices/upcoming）は本番の応答（2026-12-24 に読み取りで確認）と同じ形で返す:
// - 品目も数量も変わらない変更 → 日割りの行が無く、次回更新の請求書（満額）が返る
// - それ以外 → この変更の日割りの行だけの請求書が返る。50 円未満でも額はそのまま返る（実際の請求は 0 円で次回に回る）
// - discounts を空で送ると、顧客側の割引も効かない見積もりになる（実際の変更では効く）

const TIERS = [{ up_to: 2, flat_amount: 2980, unit_amount: null }, { up_to: null, flat_amount: null, unit_amount: 1980 }];
const PRICES: Record<string, number> = { price_m_semi: 5980, price_m_full: 8980, price_yf_full: 7980, price_premium: 19800, price_InventorySheet: 1000 };
type Item = { price: string; quantity: number };
const it1 = (key: string, quantity = 1): Item => ({ price: `price_${key}`, quantity });
const AMC = 'price_AutoMultiChannel';
const gross = (i: Item) => (i.price === AMC ? 2980 + Math.max(0, i.quantity - 2) * 1980 : PRICES[i.price] * i.quantity);
const SITES = ['メルカリ', 'ラクマ', 'ヤフフリ', 'Shops', 'ヤフオク'];
const COMBO = { id: 'di_combo', coupon: { id: 'combo-f2-s0', amount_off: 3000, percent_off: null, duration: 'forever' } };

type World = { items: Item[]; discounts?: Array<typeof COMBO>; balance?: number; customerPercent?: number; remaining?: number };

function setup(world: World) {
  const { items, discounts = [], balance = 0, customerPercent = 0, remaining = 0.5 } = world;
  const intents = new Map<string, { payload: string; used_at: string | null; stage: string | null }>();
  const posts: Array<{ path: string; params: Record<string, string> }> = [];
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      return {
        bind(...a: unknown[]) { args = a; return this; },
        async first() {
          if (/FROM furim_customers WHERE line_user_id/.test(sql)) return { line_user_id: 'U1', stripe_customer_id: 'cus_1' };
          if (/FROM plan_builder_intents WHERE id = \?/.test(sql)) return intents.get(String(args[0])) ?? null;
          return null;
        },
        async all() {
          if (!/FROM furim_master WHERE active = 1 AND kind IN \('feature', 'package'\)/.test(sql)) return { results: [] };
          return {
            results: sheetMasterRows()
              .filter((r) => r.active === 1 && (r.kind === 'feature' || r.kind === 'package'))
              .map((r) => ({ kind: r.kind, key: r.key, payload: JSON.stringify({ ...JSON.parse(r.payload), stripe_price_id: `price_${r.key}` }) })),
          };
        },
        async run() {
          if (/INSERT INTO plan_builder_intents/.test(sql)) intents.set(String(args[0]), { payload: String(args[2]), used_at: null, stage: null });
          return { meta: { changes: 1 } };
        },
      };
    },
    async batch() { return []; },
  } as unknown as D1Database;

  const priceOf = (i: Item) => (i.price === AMC ? { id: AMC, unit_amount: null, billing_scheme: 'tiered' } : { id: i.price, unit_amount: PRICES[i.price], billing_scheme: 'per_unit' });
  const sub = {
    id: 'sub_1', status: 'active', customer: 'cus_1', current_period_end: 1767193200, metadata: { source: 'plan-builder', packages: 'old', features: '', multiChannelSites: '' },
    items: { data: items.map((i, n) => ({ id: `si_${n}`, price: priceOf(i), quantity: i.quantity })) },
  };
  const amountOff = (q: URLSearchParams) => {
    let off = 0;
    for (const [k, v] of q) {
      if (k.endsWith('[discount]') && v === COMBO.id) off += 3000;
      const m = k.endsWith('[coupon]') && v.match(/^combo-f(\d)-s(\d)$/);
      if (m) off += Number(m[1]) * 1500 + Number(m[2]) * 480;
    }
    return off;
  };
  const upcoming = (q: URLSearchParams) => {
    const date = Number(q.get('subscription_proration_date'));
    const next: Item[] = [];
    for (let n = items.length; q.get(`subscription_items[${n}][price]`); n++) next.push({ price: q.get(`subscription_items[${n}][price]`)!, quantity: Number(q.get(`subscription_items[${n}][quantity]`)) });
    const minus = (a: Item[], b: Item[]) => a.filter((x) => !b.some((y) => y.price === x.price && y.quantity === x.quantity));
    const removed = minus(items, next);
    const added = minus(next, items);
    const total = (list: Item[]) => list.reduce((t, i) => t + gross(i), 0);
    const percent = q.get('discounts[0][discount]') === 'di_cust' ? customerPercent : 0;
    const tax = (n: number) => Math.round(n * 1.1);
    if (removed.length + added.length === 0) {
      const t = tax((total(next) - amountOff(q)) * (1 - percent / 100));
      return { amount_due: Math.max(0, t + balance), lines: { data: next.map(() => ({ proration: false, period: { start: sub.current_period_end } })) } };
    }
    const off = amountOff(q) - discounts.reduce((t, d) => t + d.coupon.amount_off, 0);
    const t = tax((total(added) - total(removed) - off) * remaining * (1 - percent / 100));
    return { amount_due: Math.max(0, t + balance), lines: { data: [...removed, ...added].map(() => ({ proration: true, period: { start: date } })) } };
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: URLSearchParams }) => {
    const u = new URL(url);
    const path = u.pathname.replace('/v1/', '');
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (init?.method === 'POST') { posts.push({ path, params: Object.fromEntries(init.body ?? []) }); return json({}); }
    if (path === 'subscriptions') return json({ data: [sub], has_more: false });
    if (path === 'subscriptions/sub_1') return json({ ...sub, discounts });
    if (path === `prices/${AMC}`) return json({ id: AMC, unit_amount: null, billing_scheme: 'tiered', tiers: TIERS });
    if (path === 'customers/cus_1') return json({ id: 'cus_1', balance, discount: customerPercent ? { id: 'di_cust' } : null });
    if (path === 'invoices/upcoming') return json(upcoming(u.searchParams));
    if (path.startsWith('coupons/')) return json({ id: path.slice(8), valid: true });
    return json({ error: { message: `unexpected ${path}` } }, 404);
  }));
  const env = { STRIPE_SECRET_KEY: 'sk_test', WORKER_PUBLIC_URL: 'https://w', DB: db };
  return { env, db, posts, intents };
}

type Sel = { packages: string[]; features?: string[]; sites?: string[] };
async function choose(world: World, sel: Sel) {
  const w = setup(world);
  const res = await planBuilder.request('/plan-builder/intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ packages: sel.packages, features: sel.features ?? [], multiChannelSites: sel.sites ?? [], lineUserId: 'U1' }),
  }, w.env);
  const data = (await res.json()) as Record<string, any>;
  expect(res.status, JSON.stringify(data)).toBe(200);
  return { ...w, data };
}

async function confirm(c: Awaited<ReturnType<typeof choose>>) {
  const replies: string[] = [];
  const lineClient = { replyMessage: async (_t: string, m: unknown) => { replies.push(JSON.stringify(m)); }, pushMessage: async (_t: string, m: unknown) => { replies.push(JSON.stringify(m)); } };
  await handlePlanChangeMessage(c.db, lineClient as never, 'U1', 'rt', c.data.message, c.env as never);
  return replies.join('\n');
}

const XMC = ['InventorySheet', 'AutoMultiChannel'];
const M = it1('m_full');
const YF = it1('yf_full');
const SHEET = it1('InventorySheet');
const amc = (n: number) => it1('AutoMultiChannel', n);

afterEach(() => vi.unstubAllGlobals());

describe('本日のお支払い', () => {
  // [名前, 今の契約, 選んだ内容, その日に請求される額]
  const cases: Array<[string, World, Sel, number]> = [
    ['同じ額の入れ替え（巡回のサイトだけ）は 0 円', { items: [M, SHEET, amc(2)] }, { packages: ['m_full'], features: XMC, sites: SITES.slice(1, 3) }, 0],
    ['同じ額の入れ替え・毎月割引ありも 0 円', { items: [M, YF, SHEET, amc(2)], discounts: [COMBO] }, { packages: ['m_full', 'yf_full'], features: XMC, sites: SITES.slice(1, 3) }, 0],
    ['同じ額の入れ替え・顧客の残高ありも 0 円', { items: [M, SHEET, amc(2)], balance: -500 }, { packages: ['m_full'], features: XMC, sites: SITES.slice(1, 3) }, 0],
    ['上げるは差額だけ', { items: [it1('m_semi')] }, { packages: ['m_full'] }, 1650],
    ['上げる・巡回を足す', { items: [M, SHEET] }, { packages: ['m_full'], features: XMC, sites: SITES.slice(0, 2) }, 1639],
    ['上げる・巡回 2 → 3 サイト', { items: [M, SHEET, amc(2)] }, { packages: ['m_full'], features: XMC, sites: SITES.slice(0, 3) }, 1089],
    ['上げる・毎月割引あり', { items: [M, YF], discounts: [COMBO] }, { packages: ['m_full', 'yf_full'], features: ['InventorySheet'] }, 550],
    ['上げる・顧客の残高を引いた額', { items: [it1('m_semi')], balance: -650 }, { packages: ['m_full'] }, 1000],
    ['上げる・残高で全部まかなえるときは 0 円', { items: [it1('m_semi')], balance: -5000 }, { packages: ['m_full'] }, 0],
    ['上げる・顧客側の 20% 割引が効いた額', { items: [it1('m_semi')], customerPercent: 20 }, { packages: ['m_full'] }, 1320],
    ['50 円未満の差額は当日 0 円', { items: [it1('m_semi')], remaining: 0.01 }, { packages: ['m_full'] }, 0],
    ['ちょうど 50 円は当日に請求', { items: [it1('m_semi')], balance: -1600 }, { packages: ['m_full'] }, 50],
  ];

  it.each(cases)('%s', async (_name, world, sel, due) => {
    const { data, intents } = await choose(world, sel);
    expect(data.change.kind).toBe('upgrade');
    expect(data.change.amountDueNow).toBe(due);
    expect(JSON.parse(intents.get(data.code)!.payload).amountDueNow).toBe(due);
    if (due > 0) {
      const yen = `${due.toLocaleString('ja-JP')}円`;
      expect(data.message).toContain(`本日のお支払い ${yen}（残り期間の日割り差額・税込）`);
      expect(data.change.confirmText).toContain(`本日のお支払い（残り期間の日割り差額・税込）: ${yen}\n新しい月額`);
    } else {
      expect(data.message).toContain('本日のお支払いなし（');
      expect(data.change.confirmText).toMatch(/^本日のお支払いはありません。\n/);
    }
  });

  it('下げるは見積もりを取らず、次回更新日から切り替わると書く', async () => {
    const { data } = await choose({ items: [M, SHEET, amc(2)] }, { packages: ['m_full'] });
    expect(data.change).toMatchObject({ kind: 'downgrade', amountDueNow: 0 });
    expect(data.message).toContain('本日のお支払いなし（次回更新日');
  });
});

describe('0 円のときの文', () => {
  it('申込・確認の画面・完了の返事がそろって自然に読める', async () => {
    const c = await choose({ items: [M, SHEET, amc(2)] }, { packages: ['m_full'], features: XMC, sites: SITES.slice(1, 3) });
    expect(c.data.message.split('\n').at(-1)).toBe('本日のお支払いなし（変更が完了すると、すぐに新しい内容に切り替わります）');
    expect(c.data.change.confirmText).toBe('本日のお支払いはありません。\n変更が完了すると、すぐに新しい内容に切り替わります。\n新しい月額（次回更新から・税抜）: 12,960円\n\nこの内容でプラン変更を実行しますか？');
    const reply = await confirm(c);
    expect(reply).toContain('本日のお支払いはありません。次回更新日からは新しい月額でのご請求となります。請求日は変わりません。');
    expect(reply).not.toContain('カードに請求');
  });

  it('50 円未満の差額は、次回のお支払いに加わると書く', async () => {
    const c = await choose({ items: [it1('m_semi')], remaining: 0.01 }, { packages: ['m_full'] });
    expect(c.data.message).toContain('本日のお支払いなし（日割り差額 33円・税込は次回のお支払いに加わります）');
    expect(c.data.change.confirmText).toContain('日割り差額 33円（税込）は、次回のお支払いに加わります。');
    expect(await confirm(c)).toContain('残り期間の日割り差額 33円（税込）は、次回のお支払いに加わります。');
  });

  it('差額があるときの完了の返事は今までどおり', async () => {
    const reply = await confirm(await choose({ items: [it1('m_semi')] }, { packages: ['m_full'] }));
    expect(reply).toContain('本日、残り期間の日割り差額 1,650円（税込）をご登録のカードに請求いたします。次回更新日からは新しい月額でのご請求となります。請求日は変わりません。');
  });

  it('確認の画面はサーバーの文をそのまま出す', async () => {
    const { env } = setup({ items: [M] });
    const html = await (await planBuilder.request('/plan-builder?liff=1', {}, env)).text();
    expect(html).toContain(': data.change.confirmText;');
  });
});

it('Stripe に送る変更の中身は変えていない', async () => {
  const c = await choose({ items: [M, SHEET, amc(2)] }, { packages: ['m_full'], features: XMC, sites: SITES.slice(1, 3) });
  await confirm(c);
  const saved = JSON.parse(c.intents.get(c.data.code)!.payload);
  expect(c.posts).toEqual([{
    path: 'subscriptions/sub_1',
    params: {
      proration_behavior: 'always_invoice', proration_date: String(saved.prorationDate),
      'items[0][id]': 'si_0', 'items[0][deleted]': 'true', 'items[1][id]': 'si_1', 'items[1][deleted]': 'true', 'items[2][id]': 'si_2', 'items[2][deleted]': 'true',
      'items[3][price]': 'price_m_full', 'items[3][quantity]': '1', 'items[4][price]': 'price_InventorySheet', 'items[4][quantity]': '1', 'items[5][price]': AMC, 'items[5][quantity]': '2',
      discounts: '', 'metadata[source]': 'plan-builder', 'metadata[packages]': 'm_full', 'metadata[features]': XMC.join(','), 'metadata[multiChannelSites]': 'ラクマ/ヤフフリ', 'metadata[lineUserId]': 'U1',
    },
  }]);
});
