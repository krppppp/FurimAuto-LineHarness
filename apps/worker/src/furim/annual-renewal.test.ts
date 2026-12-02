import { describe, test, expect, vi, beforeEach } from 'vitest';

const pushMessage = vi.fn();
vi.mock('@line-crm/line-sdk', () => ({ LineClient: vi.fn().mockImplementation(() => ({ pushMessage })) }));

import { findAnnualRenewal, annualRenewalText, sendAnnualRenewalNotice } from './annual-renewal.js';

function makeDb(row: unknown) {
  const stmt = { bind: vi.fn(), first: vi.fn().mockResolvedValue(row), run: vi.fn().mockResolvedValue({ meta: { changes: 1 } }) };
  stmt.bind.mockReturnValue(stmt);
  return { db: { prepare: vi.fn().mockReturnValue(stmt) } as unknown as D1Database, stmt };
}

const ryosuke = {
  line_user_id: 'Uc91',
  first_free_renewal_at: '2026-12-02T20:18:14.000+09:00',
  discount_end_at: '2027-11-27T19:16:32.000+09:00',
};
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const base = { subscriptionId: 'sub_1', billingReason: 'subscription_cycle', amountPaid: 0, total: 0 };

beforeEach(() => vi.clearAllMocks());

describe('findAnnualRenewal', () => {
  test('最初の 0 円請求: 有効期限は 12 か月後の前日・isFirst', async () => {
    const { db } = makeDb(ryosuke);
    const r = await findAnnualRenewal(db, { ...base, createdSec: sec('2026-12-02T20:19:00+09:00') });
    expect(r).toEqual({ lineUserId: 'Uc91', lastDay: '2027-12-01', isFirst: true });
  });

  test('2 回目以降の 0 円請求は年払い扱い（通常文を止める）だが isFirst=false', async () => {
    const { db } = makeDb(ryosuke);
    const r = await findAnnualRenewal(db, { ...base, createdSec: sec('2027-01-02T20:19:00+09:00') });
    expect(r).toMatchObject({ isFirst: false, lastDay: '2027-12-01' });
  });

  test('有料の請求・新規・差額は年払い扱いにしない', async () => {
    const { db } = makeDb(ryosuke);
    const c = sec('2026-12-02T20:19:00+09:00');
    expect(await findAnnualRenewal(db, { ...base, amountPaid: 9878, total: 9878, createdSec: c })).toBeNull();
    expect(await findAnnualRenewal(db, { ...base, billingReason: 'subscription_create', createdSec: c })).toBeNull();
    expect(await findAnnualRenewal(db, { ...base, billingReason: 'subscription_update', createdSec: c })).toBeNull();
  });

  test('年払いの記録が無い 0 円請求（他の 100% クーポン等）は通常どおり', async () => {
    const { db } = makeDb(null);
    expect(await findAnnualRenewal(db, { ...base, createdSec: sec('2026-12-02T20:19:00+09:00') })).toBeNull();
  });

  test('クーポンの期限を過ぎた請求は年払い扱いにしない', async () => {
    const { db } = makeDb(ryosuke);
    expect(await findAnnualRenewal(db, { ...base, createdSec: sec('2027-12-02T20:19:00+09:00') })).toBeNull();
  });
});

describe('annualRenewalText', () => {
  test('年払いの案内。決済・支払いの言葉を使わない', () => {
    const t = annualRenewalText('2027-12-01');
    expect(t).toBe(
      '【自動送信】\n年払いをご利用中です。\n有効期限は 2027年12月1日（水）までです。\n\nキーコード・機能はそのまま継続してお使いいただけます（再入力は不要です）。',
    );
    expect(t).not.toMatch(/決済|支払|課金|完了/);
  });
});

describe('sendAnnualRenewalNotice', () => {
  test('初回だけ送り、同じイベントは同じ Retry-Key になる', async () => {
    const { db, stmt } = makeDb(null);
    const renewal = { lineUserId: 'Uc91', lastDay: '2027-12-01', isFirst: true };
    expect(await sendAnnualRenewalNotice(db, 'tok', { renewal, friendId: 'f1', eventId: 'evt_1' })).toBe(true);
    await sendAnnualRenewalNotice(db, 'tok', { renewal, friendId: 'f1', eventId: 'evt_1' });
    expect(pushMessage).toHaveBeenCalledTimes(2);
    expect(pushMessage.mock.calls[0][2].retryKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(pushMessage.mock.calls[0][2].retryKey).toBe(pushMessage.mock.calls[1][2].retryKey);
    expect(stmt.run).toHaveBeenCalled();
  });

  test('2 回目以降は送らない', async () => {
    const { db } = makeDb(null);
    const renewal = { lineUserId: 'Uc91', lastDay: '2027-12-01', isFirst: false };
    expect(await sendAnnualRenewalNotice(db, 'tok', { renewal, friendId: 'f1', eventId: 'evt_2' })).toBe(false);
    expect(pushMessage).not.toHaveBeenCalled();
  });
});
