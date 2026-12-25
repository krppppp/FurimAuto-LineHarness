// 自動配信（automation_actions）の 1 通を、送る直前に条件を見て別の文に入れ替える（TB-6476）。
// 仕組みと表は furim/step-swap.ts と同じ。対象は SWAP_STEPS にある id だけで、ほかのアクションはそのまま実行する。
// - 止めている間・判定できないとき・入れ替えた文を LINE が断ったときは、automation_actions に入っている文を送る
import { jstNow } from '@line-crm/db';
import { SWAP_STEPS, markSwapSent, recordBase, resolveStepSwap, type StepSwap } from './step-swap.js';

type Action = { id?: string; type: string; params: Record<string, unknown> };

export async function runWithActionSwap<A extends Action>(
  db: D1Database,
  action: A,
  friendId: string | undefined,
  retryKey: string | undefined,
  run: (action: A, retryKey: string | undefined) => Promise<void>,
): Promise<void> {
  if (!action.id || !friendId || !SWAP_STEPS.has(action.id)) return run(action, retryKey);

  const target = { friendScenarioId: `action:${friendId}:${jstNow().slice(0, 10)}`, stepId: action.id, friendId, lineUserId: '' };
  let swap: StepSwap | null = null;
  try {
    const friend = await db.prepare('SELECT line_user_id FROM friends WHERE id = ?').bind(friendId).first<{ line_user_id: string }>();
    target.lineUserId = friend?.line_user_id ?? '';
    swap = await resolveStepSwap(db, target);
  } catch (err) {
    console.error(`[action-swap] 判定に失敗したので元の文を送る friend=${friendId}:`, err);
  }
  const key = retryKey ?? (swap?.recorded ? swap.retryKey : undefined);

  if (swap?.content) {
    const m = JSON.parse(swap.content) as { altText: string; contents: unknown };
    const swapped = { ...action, params: { messages: [{ messageType: 'flex', altText: m.altText, content: JSON.stringify(m.contents) }] } };
    try {
      await run(swapped, key);
    } catch (err) {
      // 400 は LINE が受け付けていないと分かる失敗。それ以外（届いたか不明）で別の文を送ると 2 通になりうるので送らない
      if (!/^LINE API error: 400\b/.test(err instanceof Error ? err.message : '')) throw err;
      console.error(`[action-swap] 入れ替えた文を LINE が受け付けないので元の文を送る friend=${friendId}:`, err);
      await recordBase(db, target, 'rejected');
      await run(action, key);
    }
  } else {
    await run(action, key);
  }
  if (swap?.recorded) await markSwapSent(db, target);
}
