import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@line-crm/db', () => ({
  getFriendByLineUserId: vi.fn(),
  jstNow: vi.fn(() => '2026-07-21T12:00:00.000+09:00'),
  toJstString: vi.fn((d: Date) => d.toISOString().replace('Z', '+09:00')),
  getStalePendingStripeEvents: vi.fn(),
  claimStripeEventForRetry: vi.fn(),
  markStripeEventCompleted: vi.fn(),
  markStripeEventFailed: vi.fn(),
  applyScoring: vi.fn(),
  updateFriendPlanName: vi.fn(),
  hasProcessedStripeAction: vi.fn().mockResolvedValue(false),
  markStripeActionProcessed: vi.fn(),
}));

// plan-builder の同期は D1 だけ（TB-940 で GAS の鏡写し・再実行キューは削除）。
// 既定は「再発行なし」で成功。失敗・再発行の経路は個別のテストで mock*Once する
vi.mock('../furim/feature-flags.js', () => ({
  applyPlanBuilderSync: vi.fn().mockResolvedValue({
    keyCode: 'pb_default', keyCodeIssued: false, keyCodeReissued: false, previousKeyCode: 'pb_default', planLabel: '', flags: {}, ticketsGranted: 0,
  }),
}));

vi.mock('./event-bus.js', () => ({
  // 既定は automations 全成功(true)。invoiceハンドラは false のとき throw して再処理に回す。
  fireEvent: vi.fn().mockResolvedValue(true),
}));

vi.mock('../utils/message-log.js', () => ({
  logOutgoing: vi.fn(),
}));

vi.mock('@line-crm/line-sdk', () => ({
  LineClient: vi.fn().mockImplementation(() => ({ pushMessage: vi.fn() })),
}));

// 年払い（TB-3929）: webhook は台帳への記録だけを呼ぶ。annualCouponId は本物を使う
vi.mock('../furim/annual-prepay.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../furim/annual-prepay.js')>()),
  recordAnnualPayment: vi.fn().mockResolvedValue({ recorded: true }),
}));

vi.mock('../furim/referral-store.js', () => ({
  findUnappliedReward: vi.fn().mockResolvedValue(null),
  markRewardApplied: vi.fn(),
  findPendingReferral: vi.fn().mockResolvedValue(null),
  getRewardCouponIds: vi.fn().mockResolvedValue(new Set()),
  grantReward: vi.fn(),
  holdReward: vi.fn(),
  markRewardNotified: vi.fn(),
}));

import {
  getFriendByLineUserId,
  getStalePendingStripeEvents,
  claimStripeEventForRetry,
  markStripeEventCompleted,
  markStripeEventFailed,
  updateFriendPlanName,
} from '@line-crm/db';
import { LineClient } from '@line-crm/line-sdk';
import { fireEvent } from './event-bus.js';
import { processStripeEvent, sweepPendingStripeEvents } from './stripe-processor.js';

// lineUserId: Stripe顧客ID → LINE ID の逆引き（furim_customers）の結果。段階2.5 で GAS getLINEIDwithStripeID は削除され D1 だけを見る。
// Error を渡すと逆引きクエリが失敗する（D1 障害の再現）
function makeDb(recentAutomationRow: unknown = null, lineUserId: string | null | Error = 'U-fail') {
  let lastSql = '';
  const stmt = {
    bind: vi.fn(),
    run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
    all: vi.fn().mockResolvedValue({ results: [] }),
    first: vi.fn().mockImplementation(async () => {
      if (/FROM furim_customers WHERE stripe_customer_id/.test(lastSql)) {
        if (lineUserId instanceof Error) throw lineUserId;
        return lineUserId ? { line_user_id: lineUserId } : null;
      }
      return recentAutomationRow;
    }),
  };
  stmt.bind.mockReturnValue(stmt);
  const prepare = vi.fn().mockImplementation((sql: string) => { lastSql = sql; return stmt; });
  return { db: { prepare } as unknown as D1Database, stmt };
}

const env = {
  LINE_CHANNEL_ACCESS_TOKEN: 'tok',
} as never;

function failedBody(attemptCount: number) {
  return {
    id: 'evt_pf_1',
    type: 'invoice.payment_failed',
    data: { object: { id: 'in_1', customer: 'cus_1', attempt_count: attemptCount } },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('processStripeEvent — invoice.payment_failed 通知判定', () => {
  test('新規Checkout中(subscription_create × attempt=0)は通知もautomationもしない（3DS途中経過）', async () => {
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_pf_3ds',
      type: 'invoice.payment_failed',
      data: { object: { id: 'in_3ds', customer: 'cus_3ds', billing_reason: 'subscription_create', attempt_count: 0 } },
    });

    expect(fireEvent).not.toHaveBeenCalled();
  });

  test('継続課金の失敗(subscription_cycle × attempt=0相当)は従来どおり通知する', async () => {
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_pf_cycle',
      type: 'invoice.payment_failed',
      data: { object: { id: 'in_cycle', customer: 'cus_cycle', billing_reason: 'subscription_cycle', attempt_count: 0 } },
    });

    expect(fireEvent).toHaveBeenCalledTimes(1);
  });

  test('初回失敗(attempt=1)は通知する', async () => {
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, failedBody(1));

    expect(fireEvent).toHaveBeenCalledWith(
      db, 'stripe_payment_failed',
      expect.objectContaining({ friendId: 'friend-1' }),
      'tok', null, expect.anything(),
    );
  });

  test('リトライ(attempt=3)でも直近14日に通知実績が無ければ通知する（初回通知消失の救済）', async () => {
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, failedBody(3));

    expect(fireEvent).toHaveBeenCalledTimes(1);
  });

  test('直近14日に通知実績があればスキップ（リトライスパム防止）', async () => {
    const { db } = makeDb({ id: 'log-1' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, failedBody(2));

    expect(fireEvent).not.toHaveBeenCalled();
  });

  test('友だち未特定ならattempt=1のみ通知（従来動作）', async () => {
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue(null as never);

    await processStripeEvent(db, env, failedBody(2));
    expect(fireEvent).not.toHaveBeenCalled();

    await processStripeEvent(db, env, failedBody(1));
    expect(fireEvent).toHaveBeenCalledTimes(1);
  });
});

describe('sweepPendingStripeEvents — cron再処理', () => {
  test('滞留pendingをクレームして処理し、completedにする', async () => {
    const { db } = makeDb(null);
    vi.mocked(getStalePendingStripeEvents).mockResolvedValue([
      { id: 'row-1', stripe_event_id: 'evt_x', event_type: 'noop.event', attempts: 1, payload: JSON.stringify({ id: 'evt_x', type: 'noop.event', data: { object: { id: 'x' } } }) } as never,
    ]);
    vi.mocked(claimStripeEventForRetry).mockResolvedValue(true);

    await sweepPendingStripeEvents(db, env);

    expect(claimStripeEventForRetry).toHaveBeenCalledWith(db, 'row-1', 1);
    expect(markStripeEventCompleted).toHaveBeenCalledWith(db, 'row-1');
    expect(markStripeEventFailed).not.toHaveBeenCalled();
  });

  test('payload無し（052以前の行）はfailedにして触らない', async () => {
    const { db } = makeDb(null);
    vi.mocked(getStalePendingStripeEvents).mockResolvedValue([
      { id: 'row-old', stripe_event_id: 'evt_old', event_type: 'invoice.payment_succeeded', attempts: 0, payload: null } as never,
    ]);

    await sweepPendingStripeEvents(db, env);

    expect(claimStripeEventForRetry).not.toHaveBeenCalled();
    expect(markStripeEventFailed).toHaveBeenCalledWith(db, 'row-old', expect.stringContaining('no payload'), false);
  });

  test('別tickが先にクレーム済みなら処理しない', async () => {
    const { db } = makeDb(null);
    vi.mocked(getStalePendingStripeEvents).mockResolvedValue([
      { id: 'row-1', stripe_event_id: 'evt_x', event_type: 'noop.event', attempts: 2, payload: '{}' } as never,
    ]);
    vi.mocked(claimStripeEventForRetry).mockResolvedValue(false);

    await sweepPendingStripeEvents(db, env);

    expect(markStripeEventCompleted).not.toHaveBeenCalled();
    expect(markStripeEventFailed).not.toHaveBeenCalled();
  });

  test('処理が失敗したら最終試行(4回目)でfailed、それ以外はpendingのまま', async () => {
    const { db } = makeDb(null);
    vi.mocked(claimStripeEventForRetry).mockResolvedValue(true);
    vi.mocked(getStalePendingStripeEvents).mockResolvedValue([
      { id: 'row-1', stripe_event_id: 'evt_x', event_type: 'invoice.payment_failed', attempts: 1, payload: 'not-json{' } as never,
    ]);
    await sweepPendingStripeEvents(db, env);
    expect(markStripeEventFailed).toHaveBeenCalledWith(db, 'row-1', expect.any(String), true);

    vi.clearAllMocks();
    vi.mocked(claimStripeEventForRetry).mockResolvedValue(true);
    vi.mocked(getStalePendingStripeEvents).mockResolvedValue([
      { id: 'row-2', stripe_event_id: 'evt_y', event_type: 'invoice.payment_failed', attempts: 3, payload: 'not-json{' } as never,
    ]);
    await sweepPendingStripeEvents(db, env);
    expect(markStripeEventFailed).toHaveBeenCalledWith(db, 'row-2', expect.any(String), false);
  });
});

describe('processStripeEvent — invoice_paid の冪等/再処理', () => {
  test('isRetry時もfireEventする（二重送信防止はevent-bus側のaction単位冪等が担保）', async () => {
    const { db } = makeDb({ id: 'log-1' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_1',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_9', customer: 'cus_9', billing_reason: 'subscription_cycle' } },
    }, { isRetry: true });

    // fireEvent は呼ばれ、payload に冪等キー(stripe event id)が渡る
    expect(fireEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fireEvent).mock.calls[0][2]).toMatchObject({ idempotencyKey: 'evt_ip_1' });
  });

  test('初回実行も冪等キー付きでfireEventする', async () => {
    const { db } = makeDb({ id: 'log-1' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_2',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_10', customer: 'cus_10', billing_reason: 'subscription_cycle' } },
    });

    expect(fireEvent).toHaveBeenCalledWith(
      db, 'stripe_invoice_paid',
      expect.objectContaining({ idempotencyKey: 'evt_ip_2' }),
      'tok', null, expect.anything(),
    );
  });

  test('再処理でも直近のautomation実績では配信を抑制しない（2026-08-25にガード廃止）', async () => {
    // first() が行を返す = automation_logs に直近successがある状態。
    // 旧実装はこれを「送信済み」とみなして suppress していたが、successは条件不一致で
    // スキップされたアクションも含むため、1通も送っていない配信を止めていた
    // （継続課金メッセージ6件未達）。二重送信防止は event-bus の2段階機構が担う
    const { db } = makeDb({ id: 'log-1' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_dup',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_dup', customer: 'cus_dup', billing_reason: 'subscription_cycle' } },
    }, { isRetry: true });

    expect(fireEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ suppressMessages: false });
  });

  test('プラン変更の差額invoiceは配信を抑制する（唯一残る抑制条件）', async () => {
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_upd',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_upd', customer: 'cus_upd', billing_reason: 'subscription_update' } },
    });

    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ suppressMessages: true });
  });

  test('年払い中の 0 円請求は継続課金メッセージを抑制し、最初の 1 回だけ年払いの案内を送る（TB-4807）', async () => {
    const { db } = makeDb({ line_user_id: 'U-fail', first_free_renewal_at: '2026-12-02T20:18:14.000+09:00', discount_end_at: '2027-11-27T19:16:32.000+09:00' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_annual',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_annual', customer: 'cus_a', subscription: 'sub_a', billing_reason: 'subscription_cycle', amount_paid: 0, total: 0, created: 1796210294 } as never },
    });

    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ suppressMessages: true, isAnnualPrepay: true });
    const push = vi.mocked(LineClient).mock.results.at(-1)!.value.pushMessage;
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0][1][0].text).toContain('有効期限は 2027年12月1日（水）までです。');
  });

  test('年払いでない有料の継続課金は今までどおり抑制しない（TB-4807）', async () => {
    const { db } = makeDb({ line_user_id: 'U-fail', first_free_renewal_at: '2026-12-02T20:18:14.000+09:00', discount_end_at: '2027-11-27T19:16:32.000+09:00' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_paid',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_paid', customer: 'cus_a', subscription: 'sub_a', billing_reason: 'subscription_cycle', amount_paid: 9878, total: 9878, created: 1796210294 } as never },
    });

    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ suppressMessages: false, isAnnualPrepay: false });
  });

  test('再処理でも未送信なら抑制しない', async () => {
    // first() が null = automation_logs に直近successが無い状態
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_nodup',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_nodup', customer: 'cus_nodup', billing_reason: 'subscription_cycle' } },
    }, { isRetry: true });

    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ suppressMessages: false });
  });

  test('初回実行は直近実績があっても抑制しない', async () => {
    // ガード廃止後も期待値は同じ（初回・再処理を問わず抑制しない）
    const { db } = makeDb({ id: 'log-1' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_ip_first',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_first', customer: 'cus_first', billing_reason: 'subscription_cycle' } },
    });

    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ suppressMessages: false });
  });

  test('automationが未完(false)ならthrowする → sweepがcompletedにせず再処理する', async () => {
    const { db } = makeDb({ id: 'log-1' });
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    vi.mocked(fireEvent).mockResolvedValueOnce(false as never);

    await expect(processStripeEvent(db, env, {
      id: 'evt_ip_3',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_11', customer: 'cus_11', billing_reason: 'subscription_cycle' } },
    })).rejects.toThrow(/incomplete/);
  });
});

describe('processStripeEvent — 巡回オプション（段階料金）のサブスク価格（TB-5815）', () => {
  async function run(tiersReadable: boolean) {
    const { db } = makeDb({ id: 'log-1' }, 'U-amc');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = new URL(url);
      if (!u.pathname.startsWith('/v1/subscriptions/')) return { ok: true, json: async () => ({}) };
      const tiers = tiersReadable && u.searchParams.get('expand[]') === 'items.data.price.tiers'
        ? { tiers: [{ up_to: 2, flat_amount: 2980, unit_amount: null }, { up_to: null, flat_amount: null, unit_amount: 1980 }] } : {};
      return { ok: true, json: async () => ({
        current_period_start: 1764547200, current_period_end: 1767225600, metadata: {},
        items: { data: [{ price: { unit_amount: 8980, billing_scheme: 'per_unit' }, quantity: 1 }, { price: { id: 'price_amc', unit_amount: null, billing_scheme: 'tiered', ...tiers }, quantity: 3 }] },
      }) };
    }));
    try {
      await processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_amc', type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_amc', customer: 'cus_amc', billing_reason: 'subscription_cycle', subscription: 'sub_amc' } },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    return vi.mocked(fireEvent).mock.calls[0][2].eventData as Record<string, unknown>;
  }

  test('月額と金額帯に巡回分が入る（8,980 + 3 サイト 4,960 = 13,940）', async () => {
    expect(await run(true)).toMatchObject({ planAmount: 13940, planTier: 15000 });
  });

  test('段階料金が読めなくても有効期限は失わない', async () => {
    expect((await run(false)).subscriptionEndDateTime).toBeTruthy();
  });
});

describe('processStripeEvent — invoice_paid でのプラン名D1同期', () => {
  test('legacyサブスクのプラン名(sub.plan.nickname)を resolvedLineUserId で D1へ同期する', async () => {
    const { db } = makeDb({ id: 'log-1' }, 'U-plan');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    // metadata に lineUserId が無いケース → D1 furim_customers の逆引きで resolvedLineUserId が確定する
    const fetchStub = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/v1/subscriptions/')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ plan: { nickname: 'プレミアムプラン' }, items: { data: [] }, metadata: {} }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    vi.stubGlobal('fetch', fetchStub);

    try {
      await processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_plan_1',
        type: 'invoice.payment_succeeded',
        data: {
          object: {
            id: 'in_plan_1',
            customer: 'cus_plan_1',
            billing_reason: 'subscription_cycle',
            subscription: 'sub_plan_1',
          },
        },
      });

      // friendId(metadata由来、未解決でnull)ではなく resolvedLineUserId(D1逆引き)で更新される
      expect(updateFriendPlanName).toHaveBeenCalledWith(db, 'U-plan', 'プレミアムプラン');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('プラン名が確定しない場合は同期しない（STRIPE_SECRET_KEY未設定でsubscriptions.retrieveがスキップされるケース）', async () => {
    const { db } = makeDb({ id: 'log-1' }, 'U-noplan');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);

    await processStripeEvent(db, env, {
      id: 'evt_plan_2',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_plan_2', customer: 'cus_plan_2', billing_reason: 'subscription_cycle' } },
    });

    expect(updateFriendPlanName).not.toHaveBeenCalled();
  });
});

import { hasProcessedStripeAction, markStripeActionProcessed } from '@line-crm/db';
import { applyPlanBuilderSync } from '../furim/feature-flags.js';

function stubPlanBuilderSubscription() {
  const fetchStub = vi.fn().mockImplementation((url: string) => {
    if (String(url).includes('/v1/subscriptions/')) {
      return Promise.resolve({ ok: true, json: async () => ({ items: { data: [] }, metadata: { source: 'plan-builder', lineUserId: 'U-pb', packages: 'premium' } }) });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  });
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

function gasFetchCalls(fetchStub: ReturnType<typeof vi.fn>) {
  return fetchStub.mock.calls.filter((c) => String(c[0]).includes('script.google.com'));
}

describe('processStripeEvent — 逆引き失敗と plan-builder 同期の再実行（sweep に任せる）', () => {
  test('furim_customers の逆引き失敗＋metadataフォールバック不成立ならthrowしてsweep再試行に委ねる', async () => {
    const { db } = makeDb(null, new Error('D1 down'));

    await expect(processStripeEvent(db, env, {
      id: 'evt_lookup_1',
      type: 'invoice.payment_succeeded',
      data: { object: { id: 'in_l1', customer: 'cus_l1', billing_reason: 'subscription_cycle' } },
    })).rejects.toThrow(/furim_customers lookup failed/);
  });

  test('furim_customers の逆引きが失敗しても subscription metadata で解決できれば続行する', async () => {
    const { db } = makeDb({ id: 'log-1' }, new Error('D1 down'));
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    const fetchStub = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/v1/subscriptions/')) {
        return Promise.resolve({ ok: true, json: async () => ({ plan: { nickname: 'テストプラン' }, items: { data: [] }, metadata: { lineUserId: 'U-meta' } }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    vi.stubGlobal('fetch', fetchStub);

    try {
      await expect(processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_lookup_2',
        type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_l2', customer: 'cus_l2', billing_reason: 'subscription_cycle', subscription: 'sub_l2' } },
      })).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('plan-builder の D1 同期が失敗したら throw し、実行済みマークを付けない（イベントは pending に残り sweep が再実行）', async () => {
    const { db } = makeDb({ id: 'log-1' }, 'U-pb');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    vi.mocked(applyPlanBuilderSync).mockRejectedValueOnce(new Error('D1 down'));
    const fetchStub = stubPlanBuilderSubscription();

    try {
      await expect(processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_pb_q1',
        type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_pb1', customer: 'cus_pb1', billing_reason: 'subscription_cycle', subscription: 'sub_pb1' } },
      })).rejects.toThrow('D1 down');

      expect(markStripeActionProcessed).not.toHaveBeenCalledWith(db, 'evt_pb_q1', 'hardcoded:sync-features');
      expect(gasFetchCalls(fetchStub)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('sync-featuresが実行済みマーク済みなら D1 同期を再実行しない（sweep 再実行での二重同期防止）', async () => {
    const { db } = makeDb({ id: 'log-1' }, 'U-pb');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1', plan_name: 'PBプラン:premium' } as never);
    vi.mocked(hasProcessedStripeAction).mockResolvedValueOnce(true as never);
    const fetchStub = stubPlanBuilderSubscription();

    try {
      await processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_pb_q2',
        type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_pb2', customer: 'cus_pb2', billing_reason: 'subscription_cycle', subscription: 'sub_pb2' } },
      }, { isRetry: true });

      expect(applyPlanBuilderSync).not.toHaveBeenCalled();
      expect(gasFetchCalls(fetchStub)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('processStripeEvent — plan-builder の同期は Worker が決めて D1 に書く（Capsec #244 段階2 の残・TB-940 で GAS なし）', () => {
  function pushCalls() {
    return vi.mocked(LineClient).mock.results.flatMap((r) => (r.value as { pushMessage: { mock: { calls: unknown[][] } } }).pushMessage.mock.calls);
  }

  test('D1 に書いて実行済みマークし、プラン名は Worker の合成値、再発行なら新キーコードを push する（GAS は呼ばない）', async () => {
    const { db } = makeDb({ id: 'log-1' }, 'U-pb');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    vi.mocked(applyPlanBuilderSync).mockResolvedValueOnce({
      keyCode: 'pb_new12345', keyCodeIssued: true, keyCodeReissued: true, previousKeyCode: 'pb_old', planLabel: 'PBプラン:メルカリ 全自動化プラン',
      flags: { mChangePrice: '1', AutoMultiChannel: '' }, ticketsGranted: 200,
    });
    const fetchStub = stubPlanBuilderSubscription();
    try {
      await processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_pb_d1',
        type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_pbd1', customer: 'cus_pbd1', billing_reason: 'subscription_cycle', subscription: 'sub_pbd1' } },
      });
      expect(applyPlanBuilderSync).toHaveBeenCalledWith(db, undefined, expect.objectContaining({
        lineUserId: 'U-pb', packages: 'premium', grantPremiumTickets: true, invoiceId: 'in_pbd1', planLabel: 'PBプラン:premium',
      }));
      expect(markStripeActionProcessed).toHaveBeenCalledWith(db, 'evt_pb_d1', 'hardcoded:sync-features');
      expect(updateFriendPlanName).toHaveBeenCalledWith(db, 'U-pb', 'PBプラン:メルカリ 全自動化プラン');
      const notice = pushCalls().find((c) => c[0] === 'U-pb' && JSON.stringify(c[1]).includes('pb_new12345'));
      expect(notice).toBeTruthy();
      expect(gasFetchCalls(fetchStub)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('キーコードが再発行されなければ通知は push しない（プラン名は Worker の合成値）', async () => {
    const { db } = makeDb({ id: 'log-1' }, 'U-pb');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    vi.mocked(applyPlanBuilderSync).mockResolvedValueOnce({
      keyCode: 'pb_same', keyCodeIssued: false, keyCodeReissued: false, previousKeyCode: 'pb_same', planLabel: 'PBプラン:X', flags: { mChangePrice: '1' }, ticketsGranted: 0,
    });
    const fetchStub = stubPlanBuilderSubscription();
    try {
      await processStripeEvent(db, { ...(env as object), STRIPE_SECRET_KEY: 'sk_test_1' } as never, {
        id: 'evt_pb_d2',
        type: 'invoice.payment_succeeded',
        data: { object: { id: 'in_pbd2', customer: 'cus_pbd2', billing_reason: 'subscription_cycle', subscription: 'sub_pbd2' } },
      });
      expect(markStripeActionProcessed).toHaveBeenCalledWith(db, 'evt_pb_d2', 'hardcoded:sync-features');
      expect(updateFriendPlanName).toHaveBeenCalledWith(db, 'U-pb', 'PBプラン:X');
      expect(pushCalls().some((c) => JSON.stringify(c[1]).includes('pb_same'))).toBe(false);
      expect(gasFetchCalls(fetchStub)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('processStripeEvent — customer.subscription.deleted（Capsec #263 (4) furim_customers.canceled_at を消した後）', () => {
  test('顧客マスターには canceled_at を書かず、解約日時は furim_cancellations に残る', async () => {
    const calls: Array<{ sql: string; args: unknown[] }> = [];
    const db = {
      prepare: vi.fn().mockImplementation((sql: string) => {
        const entry = { sql, args: [] as unknown[] };
        calls.push(entry);
        const stmt = {
          bind: (...args: unknown[]) => { entry.args = args; return stmt; },
          run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }),
          all: vi.fn().mockResolvedValue({ results: [] }),
          first: vi.fn().mockImplementation(async () => (/FROM furim_customers WHERE stripe_customer_id/.test(sql) ? { line_user_id: 'U-cancel', plan_label: 'PBプラン:X', mercari_url: 'https://jp.mercari.com/user/profile/1' } : null)),
        };
        return stmt;
      }),
      batch: vi.fn().mockResolvedValue([]),
    } as unknown as D1Database;
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-c' } as never);

    await processStripeEvent(db, { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, {
      id: 'evt_del_1',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_del_1', customer: 'cus_del_1', metadata: {} } },
    });

    const upserts = calls.filter((c) => /INSERT INTO furim_customers/.test(c.sql));
    expect(upserts.length).toBeGreaterThan(0);
    for (const u of upserts) expect(u.sql).not.toMatch(/canceled_at/);
    const cancel = calls.find((c) => /INSERT OR IGNORE INTO furim_cancellations/.test(c.sql));
    expect(cancel?.sql).toMatch(/canceled_at/);
    expect(cancel?.args).toEqual([expect.any(String), 'U-cancel', 'evt_del_1', 'sub_del_1', 'PBプラン:X', 'https://jp.mercari.com/user/profile/1', '2026-07-21T12:00:00.000+09:00']);
    expect(applyPlanBuilderSync).not.toHaveBeenCalled();
  });

  test('plan-builder の解約は D1 の clearAll 同期だけ（GAS は呼ばない）。D1 が失敗したら throw して sweep に任せる', async () => {
    const { db } = makeDb(null, 'U-cancel');
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-c' } as never);
    const fetchStub = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchStub);
    const body = {
      id: 'evt_del_pb',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_del_pb', customer: 'cus_del_pb', metadata: { source: 'plan-builder', lineUserId: 'U-pb' } } },
    };
    try {
      await processStripeEvent(db, { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, body);
      expect(applyPlanBuilderSync).toHaveBeenCalledWith(db, undefined, {
        lineUserId: 'U-pb', packages: '', features: '', multiChannelSites: '', subscriptionId: 'sub_del_pb', clearAll: true,
      });

      vi.mocked(applyPlanBuilderSync).mockRejectedValueOnce(new Error('D1 down'));
      await expect(processStripeEvent(db, { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, body)).rejects.toThrow('D1 down');
      expect(gasFetchCalls(fetchStub)).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('processStripeEvent — customer.subscription.deleted の解約理由アンケート push（TB-740）', () => {
  // 解約行の INSERT・automation（解約完了の通知）・アンケートの push の順序を1本の配列で見る。
  // TB-756 案1: 顧客に届く順は「解約完了の通知 → アンケート」。push は必ず fireEvent の後
  function traceFireEvent(trace: string[], ok = true) {
    vi.mocked(fireEvent).mockImplementation(async (_db, name) => {
      if (name === 'stripe_subscription_deleted') trace.push('fireEvent');
      return ok;
    });
  }

  afterEach(() => { vi.mocked(fireEvent).mockResolvedValue(true); });

  function makeCancelDb(trace: string[], cancellationChanges = 1) {
    return {
      prepare: vi.fn().mockImplementation((sql: string) => {
        const stmt = {
          bind: () => stmt,
          run: vi.fn().mockImplementation(async () => {
            if (/INSERT OR IGNORE INTO furim_cancellations/.test(sql)) {
              trace.push('insert');
              return { meta: { changes: cancellationChanges } };
            }
            return { meta: { changes: 1 } };
          }),
          all: vi.fn().mockResolvedValue({ results: [] }),
          first: vi.fn().mockImplementation(async () => (/FROM furim_customers WHERE stripe_customer_id/.test(sql) ? { line_user_id: 'U-cancel', plan_label: 'PBプラン:X' } : null)),
        };
        return stmt;
      }),
      batch: vi.fn().mockResolvedValue([]),
    } as unknown as D1Database;
  }

  const deletedBody = {
    id: 'evt_del_survey',
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_del_survey', customer: 'cus_del_survey', metadata: {} } },
  };

  // TB-756 案1: 本番 D1 の automation（step 11）が送る「月額プランを解消しました」より後ろで push する。
  // 逆だと顧客には「理由を教えてください」→「解消しました」の順で届く（F事業のリーダーが不可と決定）
  test('解約完了の通知（automation）を送り切ってからアンケートを push する', async () => {
    const trace: string[] = [];
    const pushMessage = vi.fn().mockImplementation(async () => { trace.push('push'); });
    vi.mocked(LineClient).mockImplementation(() => ({ pushMessage }) as never);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-c' } as never);
    traceFireEvent(trace);

    await processStripeEvent(makeCancelDb(trace), { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, deletedBody);

    expect(trace).toEqual(['insert', 'fireEvent', 'push']);
    expect(pushMessage).toHaveBeenCalledWith('U-cancel', expect.arrayContaining([expect.objectContaining({ type: 'flex' })]));
  });

  test('push が失敗しても解約処理は完走する（automation まで進む）', async () => {
    const trace: string[] = [];
    vi.mocked(LineClient).mockImplementation(() => ({ pushMessage: vi.fn().mockRejectedValue(new Error('LINE 429')) }) as never);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-c' } as never);
    traceFireEvent(trace);

    await expect(processStripeEvent(makeCancelDb(trace), { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, deletedBody)).resolves.toBeUndefined();

    expect(trace).toEqual(['insert', 'fireEvent']);
    expect(fireEvent).toHaveBeenCalledWith(expect.anything(), 'stripe_subscription_deleted', expect.objectContaining({ idempotencyKey: 'evt_del_survey' }), 'tok', null, expect.anything());
  });

  // TB-747: この関数は後段で throw して 2xx を返さないことがあり、Stripe は同じイベントを再送する。
  // 解約行は stripe_event_id UNIQUE で増えないので、push も同じ条件で 1 回に抑える
  test('再送（解約行が増えない＝changes 0）ではアンケートを push しない', async () => {
    const trace: string[] = [];
    const pushMessage = vi.fn().mockImplementation(async () => { trace.push('push'); });
    vi.mocked(LineClient).mockImplementation(() => ({ pushMessage }) as never);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-c' } as never);
    traceFireEvent(trace);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await processStripeEvent(makeCancelDb(trace, 0), { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, deletedBody);

    expect(trace).toEqual(['insert', 'fireEvent']);
    expect(pushMessage).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('push を見送った'), 'evt_del_survey', 'U-cancel');
    // 解約処理そのものは今までどおり最後まで進む
    expect(fireEvent).toHaveBeenCalledWith(expect.anything(), 'stripe_subscription_deleted', expect.objectContaining({ idempotencyKey: 'evt_del_survey' }), 'tok', null, expect.anything());
    warn.mockRestore();
  });

  // automation が完走していない（= 解約完了の通知が届いたか分からない）ときにアンケートだけ出すと
  // 順番が狂う。送らずに throw し、Stripe の再送に任せる（再送では changes 0 なのでアンケートは出ない）
  test('automation が未完（fireEvent=false）ならアンケートを push せず throw する', async () => {
    const trace: string[] = [];
    const pushMessage = vi.fn().mockImplementation(async () => { trace.push('push'); });
    vi.mocked(LineClient).mockImplementation(() => ({ pushMessage }) as never);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-c' } as never);
    traceFireEvent(trace, false);

    await expect(processStripeEvent(makeCancelDb(trace), { LINE_CHANNEL_ACCESS_TOKEN: 'tok' } as never, deletedBody))
      .rejects.toThrow(/stripe_subscription_deleted automations incomplete/);

    expect(trace).toEqual(['insert', 'fireEvent']);
    expect(pushMessage).not.toHaveBeenCalled();
  });
});

describe('processStripeEvent — 年払いの入金（payment_intent.succeeded・TB-3929）', () => {
  test('purchaseType=annual_prepay は台帳への記録だけを呼び、購入スコア・cv_fire・チケットには流さない', async () => {
    const { recordAnnualPayment } = await import('../furim/annual-prepay.js');
    const { applyScoring } = await import('@line-crm/db');
    const { db } = makeDb(null);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    const metadata = { purchaseType: 'annual_prepay', annualPrepayId: 'ap_1', lineUserId: 'U1', subscriptionId: 'sub_1', monthlyExclTax: '8980', annualExclTax: '89800' };

    await processStripeEvent(db, env, {
      id: 'evt_ap_1',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_1', amount: 98780, customer: 'cus_1', metadata } },
    });

    expect(recordAnnualPayment).toHaveBeenCalledWith(db, env, { eventId: 'evt_ap_1', paymentIntentId: 'pi_1', amount: 98780, customer: 'cus_1', metadata });
    expect(fireEvent).not.toHaveBeenCalled();
    expect(applyScoring).not.toHaveBeenCalled();
  });

  test('台帳の記録が落ちたら throw して sweep の再処理に任せる', async () => {
    const { recordAnnualPayment } = await import('../furim/annual-prepay.js');
    vi.mocked(recordAnnualPayment).mockRejectedValueOnce(new Error('D1 down'));
    const { db } = makeDb(null);
    await expect(processStripeEvent(db, env, {
      id: 'evt_ap_2',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_2', amount: 98780, customer: 'cus_1', metadata: { purchaseType: 'annual_prepay', lineUserId: 'U1' } } },
    })).rejects.toThrow(/D1 down/);
  });
});

describe('processStripeEvent — 紹介報酬のガード（年払い中は積まない・TB-3929）', () => {
  function stubStripe(discounts: Array<{ id: string; coupon: { id: string; duration: string } }>) {
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string }) => {
      const u = new URL(url);
      if ((init?.method ?? 'GET') === 'POST') posts.push(u.pathname);
      if (u.pathname === '/v1/subscriptions/sub_ap') {
        return new Response(JSON.stringify({ id: 'sub_ap', items: { data: [] }, metadata: {}, discounts }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }));
    return posts;
  }
  const cycleBody = {
    id: 'evt_amb',
    type: 'invoice.payment_succeeded',
    data: { object: { id: 'in_amb', customer: 'cus_ap', subscription: 'sub_ap', billing_reason: 'subscription_cycle', metadata: { lineUserId: 'U1' } } },
  };
  const envWithKey = { LINE_CHANNEL_ACCESS_TOKEN: 'tok', STRIPE_SECRET_KEY: 'sk_test' } as never;

  afterEach(() => vi.unstubAllGlobals());

  test('年払いクーポンが付いた定期契約には報酬クーポンを積まず、未適用のまま残す', async () => {
    const { findUnappliedReward, markRewardApplied } = await import('../furim/referral-store.js');
    vi.mocked(findUnappliedReward).mockResolvedValueOnce({ id: 'ref_1', reward_coupon_id: 'amb-1000' } as never);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    const posts = stubStripe([
      { id: 'di_combo', coupon: { id: 'combo-f1-s0', duration: 'forever' } },
      { id: 'di_ap', coupon: { id: 'annual-prepay-12m', duration: 'repeating' } },
    ]);
    const { db } = makeDb(null, 'U1');

    await processStripeEvent(db, envWithKey, cycleBody);

    expect(posts).not.toContain('/v1/subscriptions/sub_ap');
    expect(markRewardApplied).not.toHaveBeenCalled();
    expect(vi.mocked(fireEvent).mock.calls[0][2].eventData).toMatchObject({ ambassadorCouponApplied: false });
  });

  test('年払いでなければ今までどおり積む', async () => {
    const { findUnappliedReward, markRewardApplied } = await import('../furim/referral-store.js');
    vi.mocked(findUnappliedReward).mockResolvedValueOnce({ id: 'ref_1', reward_coupon_id: 'amb-1000' } as never);
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    const posts = stubStripe([{ id: 'di_combo', coupon: { id: 'combo-f1-s0', duration: 'forever' } }]);
    const { db } = makeDb(null, 'U1');

    await processStripeEvent(db, envWithKey, cycleBody);

    expect(posts).toContain('/v1/subscriptions/sub_ap');
    expect(markRewardApplied).toHaveBeenCalledWith(db, 'ref_1');
  });
});

describe('processStripeEvent — 紹介された人の初めての支払い（TB-5625）', () => {
  const invoice = (amount_paid: number) => ({
    id: 'evt_ref',
    type: 'invoice.payment_succeeded',
    data: { object: { id: 'in_ref', customer: 'cus_i', subscription: 'sub_i', billing_reason: 'subscription_create', amount_paid, metadata: { lineUserId: 'U1' } } },
  });
  const envWithKey = { LINE_CHANNEL_ACCESS_TOKEN: 'tok', STRIPE_SECRET_KEY: 'sk_test' } as never;
  beforeEach(() => {
    vi.mocked(getFriendByLineUserId).mockResolvedValue({ id: 'friend-1' } as never);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  test('0 円の請求では紹介を見ず、払ったら見る。年払いの一括も見る', async () => {
    const { findPendingReferral } = await import('../furim/referral-store.js');
    vi.mocked(findPendingReferral).mockClear();
    await processStripeEvent(makeDb(null, 'U1').db, envWithKey, invoice(0));
    expect(findPendingReferral).not.toHaveBeenCalled();
    await processStripeEvent(makeDb(null, 'U1').db, envWithKey, invoice(1490));
    expect(findPendingReferral).toHaveBeenCalledTimes(1);
    await processStripeEvent(makeDb(null).db, envWithKey, {
      id: 'evt_ap_r', type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_r', amount: 98780, customer: 'cus_i', metadata: { purchaseType: 'annual_prepay', lineUserId: 'U1' } } },
    });
    expect(findPendingReferral).toHaveBeenCalledTimes(2);
  });

  test('紹介の処理が落ちても本人への案内は送り、最後に throw して再処理に回す', async () => {
    const { findPendingReferral } = await import('../furim/referral-store.js');
    vi.mocked(findPendingReferral).mockRejectedValueOnce(new Error('D1 down'));
    vi.mocked(fireEvent).mockClear();
    await expect(processStripeEvent(makeDb(null, 'U1').db, envWithKey, invoice(1490))).rejects.toThrow(/referral reward incomplete/);
    expect(fireEvent).toHaveBeenCalledTimes(1);
  });
});
