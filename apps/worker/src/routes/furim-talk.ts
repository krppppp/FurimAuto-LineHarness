import { Hono, type Context } from 'hono';
import { LineClient } from '@line-crm/line-sdk';
import { formatJstIso, parseJstDateTime } from '../furim/customer-store.js';
import { notifyStaff } from '../furim/staff-notify.js';
import { bookTalk, bookedText, cancelTalk, cancelledText, getTalkSettings, getTalkView, isTalkOpen, pushTalkText, talkDateLabel, talkPageUrl } from '../furim/talk.js';
import { requireRole } from '../middleware/role-guard.js';
import { verifyCallerLineUserId } from '../services/liff-auth.js';
import type { Env } from '../index.js';

/**
 * 1 対 1 の 30 分の予約（TB-6407）。画面は LIFF の ?page=talk。
 * - GET  /api/liff/talk … 本人の状態（誘っていない・選べる枠・予約ずみ）
 * - POST /api/liff/talk/book { startsAt } ・ POST /api/liff/talk/cancel
 * - GET  /api/furim/talk … スタッフ用。動いているか・人数・番号ごとの一覧（名前は返さない）
 * - POST /api/furim/talk/bookings/:id { status: attended | no_show | cancelled | booked, talkedAt? } … 来たかどうかと、話し始めた日時（省くと予約の時刻）
 */
const furimTalk = new Hono<Env>();

const callerOf = (c: Context<Env>) => verifyCallerLineUserId(c.req.header('Authorization'), c.env);

furimTalk.get('/api/liff/talk', async (c) => {
  const caller = await callerOf(c);
  if (!caller) return c.json({ error: 'unauthorized' }, 401);
  return c.json(await getTalkView(c.env.DB, caller));
});

furimTalk.post('/api/liff/talk/book', async (c) => {
  const caller = await callerOf(c);
  if (!caller) return c.json({ error: 'unauthorized' }, 401);
  const { startsAt } = await c.req.json<{ startsAt?: string }>().catch(() => ({ startsAt: undefined }));
  if (typeof startsAt !== 'string') return c.json({ error: 'startsAt required' }, 400);
  const r = await bookTalk(c.env.DB, caller, startsAt);
  if (!r.ok) return c.json({ error: r.reason }, r.reason === 'not_invited' ? 403 : 409);
  if (r.created) {
    const client = new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN);
    await pushTalkText(c.env.DB, client, caller, bookedText(r.startsAt, r.meetUrl, talkPageUrl(c.env.LIFF_URL)));
    await notifyStaff(c.env.DB, client, c.env, { title: '30分の予約が入りました', body: `番号 ${r.inviteNo}\n${talkDateLabel(r.startsAt)}から30分\n${r.meetUrl}` }, 'furim/talk');
  }
  return c.json(await getTalkView(c.env.DB, caller));
});

furimTalk.post('/api/liff/talk/cancel', async (c) => {
  const caller = await callerOf(c);
  if (!caller) return c.json({ error: 'unauthorized' }, 401);
  const r = await cancelTalk(c.env.DB, caller);
  if (!r) return c.json({ error: 'not_cancellable' }, 409);
  const client = new LineClient(c.env.LINE_CHANNEL_ACCESS_TOKEN);
  await pushTalkText(c.env.DB, client, caller, cancelledText(r.startsAt, talkPageUrl(c.env.LIFF_URL)));
  await notifyStaff(c.env.DB, client, c.env, { title: '30分の予約が取り消されました', body: `番号 ${r.inviteNo}\n${talkDateLabel(r.startsAt)}の枠は空きに戻りました` }, 'furim/talk');
  return c.json(await getTalkView(c.env.DB, caller));
});

furimTalk.get('/api/furim/talk', async (c) => {
  const s = await getTalkSettings(c.env.DB);
  const { results } = await c.env.DB
    .prepare(
      `SELECT i.no, i.friend_id, d.sent_at AS invited_at, b.id AS booking_id, b.starts_at, b.status, b.booked_at, b.cancelled_at, b.talked_at
       FROM furim_talk_invites i
       JOIN furim_step_swap_sends d ON d.friend_scenario_id = i.friend_scenario_id AND d.step_id = i.step_id AND d.variant = 'swap' AND d.sent_at IS NOT NULL
       LEFT JOIN furim_talk_bookings b ON b.invite_no = i.no
       ORDER BY i.no, b.booked_at`,
    )
    .all<{ no: number; booking_id: string | null; status: string | null }>();
  const people = (ok: (r: { booking_id: string | null; status: string | null }) => boolean) => new Set(results.filter(ok).map((r) => r.no)).size;
  return c.json({
    success: true,
    running: isTalkOpen(s),
    counts: { invited: people(() => true), booked: people((r) => r.booking_id != null), attended: people((r) => r.status === 'attended'), noShow: people((r) => r.status === 'no_show') },
    items: results,
  });
});

furimTalk.post('/api/furim/talk/bookings/:id', requireRole('owner', 'admin'), async (c) => {
  const { status, talkedAt } = await c.req.json<{ status?: string; talkedAt?: string }>().catch(() => ({ status: undefined, talkedAt: undefined }));
  if (!status || !['attended', 'no_show', 'cancelled', 'booked'].includes(status)) return c.json({ success: false, error: 'status' }, 400);
  if (talkedAt !== undefined && parseJstDateTime(talkedAt) == null) return c.json({ success: false, error: 'talkedAt' }, 400);
  // 取り消した予約は戻さない（枠が別の人に渡っていることがある）
  const r = await c.env.DB
    .prepare(
      `UPDATE furim_talk_bookings SET status = ?1,
         talked_at = CASE WHEN ?1 = 'attended' THEN COALESCE(?2, starts_at) END,
         cancelled_at = CASE WHEN ?1 = 'cancelled' THEN ?3 END
       WHERE id = ?4 AND status <> 'cancelled'`,
    )
    .bind(status, talkedAt ? formatJstIso(parseJstDateTime(talkedAt)!) : null, formatJstIso(Date.now()), c.req.param('id'))
    .run();
  return r.meta.changes === 1 ? c.json({ success: true }) : c.json({ success: false, error: 'not_found' }, 404);
});

export { furimTalk };
