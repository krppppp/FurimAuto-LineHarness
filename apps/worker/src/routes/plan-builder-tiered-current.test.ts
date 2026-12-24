import { afterEach, describe, expect, it, vi } from 'vitest';
import { sheetMasterRows } from '../furim/__fixtures__/master-fixture.js';
import { fetchItemsGross, sumItems } from '../furim/subscription-amount.js';
import { furim } from './furim.js';
import { planBuilder } from './plan-builder.js';

// 巡回オプション（段階料金）付きの契約で、今の月額を正しく数えて「上げる／下げる」を決める（TB-5815）。
// Stripe の実物と同じく、一覧の price は unit_amount が null で tiers は付かない。tiers は expand したときだけ返る

const TIERS = [{ up_to: 2, flat_amount: 2980, unit_amount: null }, { up_to: null, flat_amount: null, unit_amount: 1980 }];
const amc = (sites: number) => ({ id: 'si_amc', price: { id: 'price_amc', unit_amount: null, billing_scheme: 'tiered' }, quantity: sites });
const flat = (id: string, unit_amount: number) => ({ id: `si_${id}`, price: { id: `price_${id}`, unit_amount, billing_scheme: 'per_unit' }, quantity: 1 });
const SITES = ['メルカリ', 'ラクマ', 'ヤフフリ', 'Shops', 'ヤフオク'];

const M_FULL = flat('m_full', 8980);
const M_SEMI = flat('m_semi', 5980);
const YF_FULL = flat('yf_full', 7980);
const PREMIUM = flat('premium', 19800);
const SHEET = flat('sheet', 1000);

type Disc = { id: string; coupon: { id: string; amount_off: number; duration: string } };
const COMBO: Disc = { id: 'di_combo', coupon: { id: 'combo-f2-s0', amount_off: 3000, duration: 'forever' } };

function makeDb() {
  const inserts: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      return {
        bind(...a: unknown[]) { args = a; return this; },
        async first() {
          return /FROM furim_customers WHERE line_user_id/.test(sql) ? { line_user_id: 'U1', stripe_customer_id: 'cus_1' } : null;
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
          if (/INSERT INTO plan_builder_intents/.test(sql)) inserts.push(args);
          return { meta: { changes: 1 } };
        },
      };
    },
  };
  return { db: db as unknown as D1Database, inserts };
}

function mockStripe(items: unknown[], discounts: Disc[] = [], opts: { priceStatus?: number } = {}) {
  const paths: string[] = [];
  const sub = { id: 'sub_1', status: 'active', customer: 'cus_1', current_period_end: 1767193200, metadata: { source: 'plan-builder', packages: 'old', features: '', multiChannelSites: '' }, items: { data: items } };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = new URL(url);
    const path = u.pathname.replace('/v1/', '');
    paths.push(path);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path === 'subscriptions') return json({ data: [sub], has_more: false });
    if (path.startsWith('subscriptions/')) return json({ ...sub, discounts });
    if (path === 'prices/price_amc') return json({ id: 'price_amc', unit_amount: null, billing_scheme: 'tiered', ...(u.searchParams.get('expand[]') === 'tiers' ? { tiers: TIERS } : {}) }, opts.priceStatus ?? 200);
    if (path === 'invoices/upcoming') return json({ amount_due: 1234, lines: { data: [{ proration: true, period: { start: Number(u.searchParams.get('subscription_proration_date')) } }] } });
    if (path === 'customers/cus_1') return json({ id: 'cus_1', discount: null });
    if (path.startsWith('coupons/')) return json({ id: path.slice(8), valid: true });
    return json({ error: { message: `unexpected ${path}` } }, 404);
  }));
  return paths;
}

async function intent(sel: { packages: string[]; features?: string[]; sites?: number }) {
  const { db, inserts } = makeDb();
  const res = await planBuilder.request('/plan-builder/intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ packages: sel.packages, features: sel.features ?? [], multiChannelSites: SITES.slice(0, sel.sites ?? 0), lineUserId: 'U1' }),
  }, { STRIPE_SECRET_KEY: 'sk_test', WORKER_PUBLIC_URL: 'https://w', DB: db });
  const data = (await res.json()) as Record<string, any>;
  return { status: res.status, data, saved: inserts[0] ? JSON.parse(String(inserts[0][2])) : null };
}

const XMC = ['InventorySheet', 'AutoMultiChannel'];

afterEach(() => vi.unstubAllGlobals());

describe('巡回オプション付きの契約のプラン変更', () => {
  // [名前, 今の品目, 割引, 選んだ内容, 新しい月額, 期待]
  const cases: Array<[string, unknown[], Disc[], Parameters<typeof intent>[0], number, 'upgrade' | 'downgrade']> = [
    ['下げる: 半自動＋巡回 9,960 → 全自動 8,980', [M_SEMI, SHEET, amc(2)], [], { packages: ['m_full'] }, 8980, 'downgrade'],
    ['上げる: 全自動＋巡回 12,960 → プレミアム 19,800', [M_FULL, SHEET, amc(2)], [], { packages: ['premium'] }, 19800, 'upgrade'],
    ['上げる: 巡回 2 → 3 サイト', [M_FULL, SHEET, amc(2)], [], { packages: ['m_full'], features: XMC, sites: 3 }, 14940, 'upgrade'],
    ['同じ額: サイトの入れ替え（今までどおりその日）', [M_FULL, SHEET, amc(2)], [], { packages: ['m_full'], features: XMC, sites: 2 }, 12960, 'upgrade'],
    ['巡回だけ外す', [M_FULL, SHEET, amc(2)], [], { packages: ['m_full'], features: ['InventorySheet'] }, 9980, 'downgrade'],
    ['巡回だけ外す（プレミアム＋3 サイト）', [PREMIUM, amc(3)], [], { packages: ['premium'] }, 19800, 'downgrade'],
    ['サイト数を減らす: 5 → 3', [M_FULL, SHEET, amc(5)], [], { packages: ['m_full'], features: XMC, sites: 3 }, 14940, 'downgrade'],
    ['サイト数を減らす: 3 → 2', [M_FULL, SHEET, amc(3)], [], { packages: ['m_full'], features: XMC, sites: 2 }, 12960, 'downgrade'],
    ['毎月割引あり: 17,940 から巡回だけ外す', [M_FULL, YF_FULL, SHEET, amc(2)], [COMBO], { packages: ['m_full', 'yf_full'], features: ['InventorySheet'] }, 14960, 'downgrade'],
    ['毎月割引あり: 17,940 と同じ額', [M_FULL, YF_FULL, SHEET, amc(2)], [COMBO], { packages: ['m_full', 'yf_full'], features: XMC, sites: 2 }, 17940, 'upgrade'],
    ['毎月割引あり: 17,940 → プレミアム 19,800（割引前の 20,940 とは比べない）', [M_FULL, YF_FULL, SHEET, amc(2)], [COMBO], { packages: ['premium'] }, 19800, 'upgrade'],
  ];

  it.each(cases)('%s', async (_name, items, discounts, sel, total, kind) => {
    const paths = mockStripe(items, discounts);
    const { status, data, saved } = await intent(sel);

    expect(status).toBe(200);
    expect(saved.total).toBe(total);
    expect(saved.kind).toBe(kind);
    expect(data.change.kind).toBe(kind);
    if (kind === 'downgrade') {
      expect(data.message).toContain('本日のお支払いなし（次回更新日');
      expect(paths).not.toContain('invoices/upcoming');
    } else {
      expect(data.message).toContain('本日のお支払い 1,234円');
    }
  });

  it('段階料金を読めないときは、少ない額で判定せずに止める', async () => {
    mockStripe([M_FULL, SHEET, amc(2)], [], { priceStatus: 500 });
    const { status, saved } = await intent({ packages: ['m_full'], features: ['InventorySheet'] });

    expect(status).toBe(500);
    expect(saved).toBeNull();
  });
});

describe('巡回オプションなしの契約は今までと同じ', () => {
  const oldTotal = (items: any[], off: number) => items.reduce((t, i) => t + (i.price.unit_amount ?? 0) * (i.quantity ?? 1), 0) - off;
  const current: Array<[string, any[], Disc[]]> = [
    ['半自動', [M_SEMI], []],
    ['全自動', [M_FULL], []],
    ['全自動＋シート', [M_FULL, SHEET], []],
    ['全自動 2 サイト・併用割引', [M_FULL, YF_FULL], [COMBO]],
    ['プレミアム', [PREMIUM], []],
    ['billing_scheme が無い price', [{ id: 'si_x', price: { unit_amount: 8980 } }], []],
  ];
  const next = [{ packages: ['m_basic'] }, { packages: ['m_semi'] }, { packages: ['m_full'] }, { packages: ['m_full', 'yf_full'] }, { packages: ['premium'] }];

  it.each(current)('%s', async (_name, items, discounts) => {
    const before = oldTotal(items, discounts.reduce((t, d) => t + d.coupon.amount_off, 0));
    for (const sel of next) {
      const paths = mockStripe(items, discounts);
      const { saved } = await intent(sel);
      expect(saved.kind).toBe(saved.total < before ? 'downgrade' : 'upgrade');
      expect(paths.some((p) => p.startsWith('prices/'))).toBe(false); // Stripe の呼び出しも増えない
    }
  });
});

describe('品目の合計', () => {
  it.each([[1, 2980], [2, 2980], [3, 4960], [4, 6940], [5, 8920]])('巡回 %i サイト = %i 円', (sites, yen) => {
    expect(sumItems([{ ...amc(sites), price: { ...amc(sites).price, tiers: TIERS } }])).toBe(yen);
  });

  it('同じ段階料金は 1 回だけ読む', async () => {
    const paths = mockStripe([]);
    const cache = new Map();
    expect(await fetchItemsGross([amc(2), amc(3)], 'sk', cache)).toBe(2980 + 4960);
    expect(await fetchItemsGross([amc(4)], 'sk', cache)).toBe(6940);
    expect(paths).toEqual(['prices/price_amc']);
  });
});

describe('旧プラン移行の一覧（/api/furim/migrate-subscriptions）', () => {
  it('巡回オプション付きの契約の oldAmount に巡回分が入る', async () => {
    mockStripe([M_FULL, SHEET, amc(3)]);
    const res = await furim.request('/api/furim/migrate-subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dryRun: true }) }, { STRIPE_SECRET_KEY: 'sk_test', DB: makeDb().db } as never);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).toContain('"oldAmount":14940');
  });
});
