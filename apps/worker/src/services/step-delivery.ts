import { extractFlexAltText } from '../utils/flex-alt-text.js';
import {
  getFriendScenariosDueForDelivery,
  getScenarioSteps,
  advanceFriendScenario,
  completeFriendScenario,
  claimFriendScenarioForDelivery,
  getFriendById,
  jstNow,
  computeNextDeliveryAt,
  resolveStepContent,
  addTagToFriend,
  type DeliveryMode,
} from '@line-crm/db';
import type { LineClient } from '@line-crm/line-sdk';
import type { Message } from '@line-crm/line-sdk';
import { jitterDeliveryTime, addJitter, sleep } from './stealth.js';
import { isIgnoredFriend } from '../furim/ignored-friend.js';
import { SWAP_STEPS, markSwapSent, recordBase, resolveStepSwap } from '../furim/step-swap.js';

/**
 * Replace template variables in message content.
 *
 * Supported variables:
 * - {{name}}                → friend's display name
 * - {{uid}}                 → friend's user UUID
 * - {{friend_id}}           → friend's internal ID
 * - {{auth_url:CHANNEL_ID}} → full /auth/line URL with uid for cross-account linking
 * - {{metadata.KEY}}       → friend's metadata value (from form responses etc.)
 */
export function expandVariables(
  content: string,
  friend: { id: string; display_name: string | null; user_id: string | null; ref_code?: string | null; metadata?: Record<string, unknown> | string | null },
  apiOrigin?: string,
  messageType?: string,
): string {
  let result = content;
  result = result.replace(/\{\{name\}\}/g, friend.display_name || '');
  result = result.replace(/\{\{uid\}\}/g, friend.user_id || '');
  result = result.replace(/\{\{friend_id\}\}/g, friend.id);
  result = result.replace(/\{\{ref\}\}/g, friend.ref_code || '');
  // Conditional block: {{#if_ref}}...{{/if_ref}} — only shown if ref_code exists
  if (friend.ref_code) {
    result = result.replace(/\{\{#if_ref\}\}([\s\S]*?)\{\{\/if_ref\}\}/g, '$1');
  } else {
    result = result.replace(/\{\{#if_ref\}\}[\s\S]*?\{\{\/if_ref\}\}/g, '');
  }
  // Metadata variables: {{metadata.KEY}} → value from friend's metadata
  const meta = friend.metadata
    ? (typeof friend.metadata === 'string' ? JSON.parse(friend.metadata) as Record<string, unknown> : friend.metadata)
    : {};
  // Conditional block: {{#if_metadata.KEY}}...{{/if_metadata.KEY}} — only shown if metadata key has a value
  // When inside JSON arrays, removes the element and fixes trailing/leading commas
  result = result.replace(/\{\{#if_metadata\.([^}]+)\}\}([\s\S]*?)\{\{\/if_metadata\.\1\}\}/g, (_match, key, inner) => {
    const val = meta[key];
    if (val == null || val === '') return '';
    return inner;
  });
  // Clean up broken JSON commas from removed conditional blocks (e.g. ",," or "[," or ",]").
  // Flex only: this is JSON repair — running it on plain text silently rewrote
  // user-authored bodies containing ",," / "[," / ",]" (bug present since initial release).
  if (messageType === 'flex') {
    result = result.replace(/,\s*,/g, ',');
    result = result.replace(/\[\s*,/g, '[');
    result = result.replace(/,\s*\]/g, ']');
  }
  result = result.replace(/\{\{metadata\.([^}]+)\}\}/g, (_match, key) => {
    const val = meta[key];
    if (val == null) return '';
    return Array.isArray(val) ? val.join(', ') : String(val);
  });
  if (apiOrigin) {
    result = result.replace(/\{\{auth_url:([^}]+)\}\}/g, (_match, channelId) => {
      const params = new URLSearchParams({ account: channelId, ref: 'cross-link' });
      if (friend.user_id) params.set('uid', friend.user_id);
      return `${apiOrigin}/auth/line?${params.toString()}`;
    });
  }
  return result;
}

/**
 * Resolve metadata for a friend, merging across all UUID-linked records.
 * Falls back to the friend's own metadata if no user_id.
 */
export async function resolveMetadata(
  db: D1Database,
  friend: { user_id?: string | null; metadata?: string | null },
): Promise<Record<string, unknown>> {
  // If friend has a UUID, merge metadata from all linked records
  if (friend.user_id) {
    const { getMergedMetadataByUserId } = await import('@line-crm/db');
    return getMergedMetadataByUserId(db, friend.user_id);
  }
  // Fallback: parse own metadata
  if (friend.metadata) {
    try { return JSON.parse(friend.metadata); } catch { return {}; }
  }
  return {};
}

const MAX_SENDS_PER_CRON = 40; // CF Free plan: 50 subrequests limit (margin for other jobs)

export async function processStepDeliveries(
  db: D1Database,
  lineClient: LineClient,
  workerUrl?: string,
): Promise<void> {
  const now = jstNow();
  const dueFriendScenarios = await getFriendScenariosDueForDelivery(db, now);

  let sendCount = 0;
  for (let i = 0; i < dueFriendScenarios.length; i++) {
    if (sendCount >= MAX_SENDS_PER_CRON) break;
    const fs = dueFriendScenarios[i];
    try {
      // Stealth: add small random delay between deliveries to avoid burst patterns
      if (i > 0) {
        await sleep(addJitter(50, 200));
      }
      const sent = await processSingleDelivery(db, lineClient, fs, workerUrl);
      sendCount += sent;
    } catch (err) {
      console.error(`Error processing friend_scenario ${fs.id}:`, err);
      // Continue with next one
    }
  }
}

async function processSingleDelivery(
  db: D1Database,
  lineClient: LineClient,
  fs: {
    id: string;
    friend_id: string;
    scenario_id: string;
    current_step_order: number;
    status: string;
    next_delivery_at: string | null;
    started_at: string;
    day_zero_at?: string | null;
  },
  workerUrl?: string,
): Promise<number> {
  // Optimistic lock: claim this delivery (prevents duplicate sends from parallel workers)
  const claimed = await claimFriendScenarioForDelivery(db, fs.id, fs.current_step_order);
  if (!claimed) return 0;

  const friend = await getFriendById(db, fs.friend_id);
  if (!friend || !friend.is_following || await isIgnoredFriend(db, friend.id)) {
    await completeFriendScenario(db, fs.id);
    return 0;
  }

  // Fetch scenario row for delivery_mode (needed by computeNextDeliveryAt below)
  const scenarioRow = await db
    .prepare(`SELECT delivery_mode FROM scenarios WHERE id = ?`)
    .bind(fs.scenario_id)
    .first<{ delivery_mode: DeliveryMode }>();
  if (!scenarioRow) {
    await completeFriendScenario(db, fs.id);
    return 0;
  }

  // Get all steps for this scenario
  const steps = await getScenarioSteps(db, fs.scenario_id);
  if (steps.length === 0) {
    await completeFriendScenario(db, fs.id);
    return 0;
  }

  // computeNextDeliveryAt は「JST clock-time を UTC として表現する Date」前提
  // (setHours/getDate が JST clock 通りに動くようにオフセット済みの Date)。
  // fs.started_at は "+09:00" 付き ISO で本物の UTC instant として parse されるため、
  // +9h ずらして JST clock-time 表現に揃える必要がある。
  // day_zero_at があればDay計算の基準はそちら（掘り起こし配信で任意の日をDay0にできる）
  const enrolledAtDate = new Date(new Date(fs.day_zero_at ?? fs.started_at).getTime() + 9 * 60 * 60_000);
  const nowJstDate = new Date(Date.now() + 9 * 60 * 60_000);
  const nextDeliveryFor = (step: { delay_minutes: number; offset_days: number | null; offset_minutes: number | null; delivery_time: string | null }): Date =>
    computeNextDeliveryAt(
      { delivery_mode: scenarioRow.delivery_mode },
      step,
      { enrolledAt: enrolledAtDate, previousDeliveredAt: nowJstDate, now: nowJstDate },
    );

  // Steps are sorted by step_order but may not be contiguous (e.g., 1, 3, 5 after deletions).
  // Find the next step whose step_order > current_step_order.
  const currentStep = steps.find((s) => s.step_order > fs.current_step_order);

  if (!currentStep) {
    await completeFriendScenario(db, fs.id);
    return 0;
  }

  // Check step condition before sending
  if (currentStep.condition_type) {
    const conditionMet = await evaluateCondition(db, fs.friend_id, currentStep);
    if (!conditionMet) {
      if (currentStep.next_step_on_false !== null && currentStep.next_step_on_false !== undefined) {
        const jumpStep = steps.find((s) => s.step_order === currentStep.next_step_on_false);
        if (jumpStep) {
          const jitteredDate = jitterDeliveryTime(nextDeliveryFor(jumpStep));
          // Advance to just before the jump target so the next tick's
          // `find(step_order > current_step_order)` selects jumpStep itself.
          // Passing currentStep.step_order here (pre-fix) delivered the
          // sequentially-next step and silently ignored next_step_on_false.
          await advanceFriendScenario(db, fs.id, jumpStep.step_order - 1, jitteredDate.toISOString().slice(0, -1) + '+09:00');
          return 0;
        }
      }
      const nextIndex = steps.indexOf(currentStep) + 1;
      if (nextIndex < steps.length) {
        const nextStep = steps[nextIndex];
        const jitteredDate = jitterDeliveryTime(nextDeliveryFor(nextStep));
        await advanceFriendScenario(db, fs.id, currentStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
      } else {
        await completeFriendScenario(db, fs.id);
      }
      return 0;
    }
  }

  // 同時刻の連続ステップは1回のpushにまとめて送る (LINE上限5通/push・2026-08-01改修)。
  // 5分cronごとに1通ずつだと「画像だけ届いて本文は5分後」の分断体験になるため。
  // 条件付きステップは従来通り単独tickで評価するためバンドルに含めない。
  // 「同時刻」の判定は delivery_mode で変わる:
  //   relative      → 次ステップの delay_minutes=0
  //   elapsed/絶対時刻 → offset_days / offset_minutes / delivery_time が現ステップと完全一致
  // (旧実装は常に delay_minutes=0 で判定していたが、elapsed では全ステップ delay=0 の
  //  ため別時刻のセット同士が誤って1pushに結合されてしまう)
  const isSameSchedule = (
    next: (typeof steps)[number],
  ): boolean =>
    scenarioRow.delivery_mode === 'relative'
      ? (next.delay_minutes ?? 0) === 0
      : (next.offset_days ?? 0) === (currentStep.offset_days ?? 0) &&
        (next.offset_minutes ?? 0) === (currentStep.offset_minutes ?? 0) &&
        (next.delivery_time ?? null) === (currentStep.delivery_time ?? null);
  const bundleSteps = [currentStep];
  {
    let cursor = steps.indexOf(currentStep);
    while (
      bundleSteps.length < 5 &&
      cursor + 1 < steps.length &&
      isSameSchedule(steps[cursor + 1]) &&
      !steps[cursor + 1].condition_type
    ) {
      cursor++;
      bundleSteps.push(steps[cursor]);
    }
  }

  // Expand template variables ({{name}}, {{uid}}, {{auth_url:CHANNEL_ID}}, {{metadata.KEY}}, etc.)
  const resolvedMeta = await resolveMetadata(db, { user_id: (friend as unknown as Record<string, string | null>).user_id, metadata: (friend as unknown as Record<string, string | null>).metadata });
  const friendWithMeta = { ...friend, metadata: resolvedMeta } as Parameters<typeof expandVariables>[1];
  // リンクの所有アカウントは実際に配信するアカウント (= friend の account) に合わせる
  const friendAccountId = (friend as unknown as Record<string, string | null>).line_account_id;

  // furim: 対象の 1 通だけ、条件に合う人には別の文を送る（furim/step-swap.ts）。それ以外のステップでは null
  const swapStep = bundleSteps.find((s) => SWAP_STEPS.has(s.id));
  const swapTarget = swapStep && { friendScenarioId: fs.id, stepId: swapStep.id, friendId: friend.id, lineUserId: friend.line_user_id };
  const swap = swapTarget ? await resolveStepSwap(db, swapTarget) : null;

  const buildStep = async (step: (typeof steps)[number], swapContent: string | null) => {
    // Resolve template_id → templates table (参照型). template_id 未設定なら step 値そのまま。
    const resolved = swapContent
      ? { messageType: 'flex', messageContent: swapContent, templateIdAtSend: null }
      : await resolveStepContent(db, step);
    const expandedContent = expandVariables(resolved.messageContent, friendWithMeta, workerUrl, resolved.messageType);
    // Auto-wrap URLs with tracking links (text with URLs → Flex with button)
    let trackedType: string = resolved.messageType;
    let trackedContent = expandedContent;
    if (workerUrl) {
      const { autoTrackContent, appendFriendToTrackedLinks } = await import('./auto-track.js');
      // 入れ替える文は計測リンクを最初から持つ。自動の書き換えに通すと画像の URL まで /t/ になり、表示がクリックに数えられる
      const tracked = swapContent
        ? { messageType: resolved.messageType, content: expandedContent }
        : await autoTrackContent(db, resolved.messageType, expandedContent, workerUrl, {
            lineAccountId: friendAccountId ?? null,
          });
      trackedType = tracked.messageType;
      // Per-friend push → bake f=<friendId> into /t links so clicks attribute
      // without the LIFF identification hop (no consent screen on first tap).
      trackedContent = await appendFriendToTrackedLinks(db, tracked.content, workerUrl, friend.id);
    }
    const message = buildMessage(trackedType, trackedContent);
    if (swapContent && message.type !== 'flex') throw new Error('入れ替える文を Flex にできない');
    return { stepId: step.id, templateIdAtSend: resolved.templateIdAtSend, message };
  };
  const buildAll = async (swapContent: string | null) => {
    const rows: { stepId: string; templateIdAtSend: string | null; message: Message }[] = [];
    for (const step of bundleSteps) rows.push(await buildStep(step, step === swapStep ? swapContent : null));
    return rows;
  };

  let swapped = !!swap?.content;
  let logRows: Awaited<ReturnType<typeof buildAll>>;
  try {
    logRows = await buildAll(swap?.content ?? null);
  } catch (err) {
    if (!swapped || !swapTarget) throw err;
    console.error(`[step-swap] 入れ替える文を組めないので今の通を送る friend=${friend.id}:`, err);
    swapped = false;
    await recordBase(db, swapTarget, 'error');
    logRows = await buildAll(null);
  }

  // Resolve the correct LINE client for this friend's account
  let deliveryClient = lineClient;
  if (friendAccountId) {
    const { getLineAccountById } = await import('@line-crm/db');
    const account = await getLineAccountById(db, friendAccountId);
    if (account) {
      const { LineClient: LC } = await import('@line-crm/line-sdk');
      deliveryClient = new LC(account.channel_access_token);
    }
  }
  const push = () =>
    swap
      ? deliveryClient.pushMessage(friend.line_user_id, logRows.map((r) => r.message), { retryKey: swap.retryKey })
      : deliveryClient.pushMessage(friend.line_user_id, logRows.map((r) => r.message));
  try {
    await push();
  } catch (err) {
    // 400 は LINE が受け付けていないと分かる失敗。それ以外（届いたか不明）は次の回に同じ文・同じ再送キーで送り直す
    if (!swapped || !swapTarget || !/^LINE API error: 400\b/.test(err instanceof Error ? err.message : '')) throw err;
    console.error(`[step-swap] 入れ替えた文を LINE が受け付けないので今の通を送る friend=${friend.id}:`, err);
    await recordBase(db, swapTarget, 'rejected');
    logRows = await buildAll(null);
    await push();
  }
  if (swap?.recorded && swapTarget) await markSwapSent(db, swapTarget);

  // Log what we actually pushed: variables expanded, URLs auto-tracked, AND
  // any cleanEmptyNodes() mutation or parse-failure text fallback applied by
  // buildMessage(). Use scenario_step_id to recover the original template.
  for (const row of logRows) {
    const logPayload = messageToLogPayload(row.message);
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, source, template_id_at_send, created_at)
         VALUES (?, ?, 'outgoing', ?, ?, NULL, ?, 'scenario', ?, ?)`,
      )
      .bind(crypto.randomUUID(), friend.id, logPayload.messageType, logPayload.content, row.stepId, row.templateIdAtSend, jstNow())
      .run();
  }

  // Determine next step (find the step after the last bundled step in the sorted list)
  const lastStep = bundleSteps[bundleSteps.length - 1];
  const lastIndex = steps.indexOf(lastStep);
  const nextStep = lastIndex + 1 < steps.length ? steps[lastIndex + 1] : null;

  if (nextStep) {
    const jitteredDate = jitterDeliveryTime(nextDeliveryFor(nextStep));
    await advanceFriendScenario(db, fs.id, lastStep.step_order, jitteredDate.toISOString().slice(0, -1) + '+09:00');
  } else {
    // This was the last step
    await completeFriendScenario(db, fs.id);
  }

  // 到達タグ付与 (advance / complete の後 = 再送が起きてもタグ付与は影響しない順序)
  // 失敗してもログに残すだけで配信フローは止めない。
  for (const step of bundleSteps) {
    if (!step.on_reach_tag_id) continue;
    try {
      await addTagToFriend(db, friend.id, step.on_reach_tag_id);
    } catch (err) {
      console.error(`[scenario] tag attach failed step=${step.id}:`, err);
    }
  }
  return logRows.length;
}

/** Supported scenario step condition_type values evaluated at delivery time. */
export const SUPPORTED_CONDITION_TYPES = [
  'tag_exists',
  'tag_not_exists',
  'metadata_equals',
  'metadata_not_equals',
] as const;
export type ConditionType = (typeof SUPPORTED_CONDITION_TYPES)[number];

export function isSupportedConditionType(value: unknown): value is ConditionType {
  return typeof value === 'string' && (SUPPORTED_CONDITION_TYPES as readonly string[]).includes(value);
}

/**
 * Evaluate a scenario step's condition_type/condition_value at delivery time.
 *
 * Semantics:
 *  - condition_type null/empty (no condition configured) → `true` (deliver normally).
 *  - condition_type set but condition_value missing/empty → `false` (skip + log).
 *    This is the same OSS issue #120 over-delivery pattern: a configured condition with
 *    no value would otherwise match every friend, e.g. tag_not_exists with empty value
 *    binds '' into the SQL and returns 0 rows → "tag absent" for everyone.
 *  - unknown condition_type or malformed condition_value JSON → `false` (skip + log).
 *  - condition_type + condition_value valid → actually evaluate.
 */
export async function evaluateCondition(
  db: D1Database,
  friendId: string,
  step: { condition_type: string | null; condition_value: string | null },
): Promise<boolean> {
  // No condition configured at all → deliver as usual.
  if (!step.condition_type) return true;

  if (!isSupportedConditionType(step.condition_type)) {
    console.error(
      `[scenario] unknown condition_type "${step.condition_type}" for friend=${friendId} — skipping step. ` +
        `Supported types: ${SUPPORTED_CONDITION_TYPES.join(', ')}`,
    );
    return false;
  }

  if (!step.condition_value) {
    console.error(
      `[scenario] condition_type=${step.condition_type} is set but condition_value is empty for friend=${friendId} — skipping step`,
    );
    return false;
  }

  switch (step.condition_type) {
    case 'tag_exists': {
      const tag = await db
        .prepare('SELECT 1 FROM friend_tags WHERE friend_id = ? AND tag_id = ?')
        .bind(friendId, step.condition_value)
        .first();
      return !!tag;
    }
    case 'tag_not_exists': {
      const tag = await db
        .prepare('SELECT 1 FROM friend_tags WHERE friend_id = ? AND tag_id = ?')
        .bind(friendId, step.condition_value)
        .first();
      return !tag;
    }
    case 'metadata_equals':
    case 'metadata_not_equals': {
      let raw: unknown;
      try {
        raw = JSON.parse(step.condition_value);
      } catch {
        console.error(
          `[scenario] malformed condition_value JSON for friend=${friendId} type=${step.condition_type} — skipping step`,
        );
        return false;
      }
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        typeof (raw as { key?: unknown }).key !== 'string' ||
        !('value' in (raw as Record<string, unknown>))
      ) {
        // 既存行や直接 INSERT された行で {"key":"x"} のように value が欠落しているケースは
        // friend.metadata[x] === undefined と比較されて「key 不在の全友だち」に一致する
        // (= 同じ OSS issue #120 の over-delivery を再現する) ので明示的にスキップする。
        console.error(
          `[scenario] condition_value missing key/value for friend=${friendId} type=${step.condition_type} — skipping step`,
        );
        return false;
      }
      const parsed = raw as { key: string; value: unknown };
      const friend = await db
        .prepare('SELECT metadata FROM friends WHERE id = ?')
        .bind(friendId)
        .first<{ metadata: string }>();
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(friend?.metadata || '{}') as Record<string, unknown>;
      } catch {
        // Friend metadata corruption shouldn't propagate; treat as empty map.
        metadata = {};
      }
      const actual = metadata[parsed.key];
      return step.condition_type === 'metadata_equals'
        ? actual === parsed.value
        : actual !== parsed.value;
    }
  }
}


/** Remove empty text nodes and boxes with empty text from Flex JSON */
function cleanEmptyNodes(obj: unknown): void {
  if (!obj || typeof obj !== 'object') return;
  const node = obj as Record<string, unknown>;
  for (const key of ['header', 'body', 'footer']) {
    if (node[key]) cleanEmptyNodes(node[key]);
  }
  if (Array.isArray(node.contents)) {
    // First clean children recursively
    for (const c of node.contents as unknown[]) cleanEmptyNodes(c);
    // Then filter out empty nodes
    node.contents = (node.contents as unknown[]).filter((c) => {
      if (!c || typeof c !== 'object') return true;
      const child = c as Record<string, unknown>;
      // Remove empty text nodes
      if (child.type === 'text') {
        const text = child.text;
        return typeof text === 'string' && text.trim().length > 0;
      }
      // Remove box nodes where any text child is empty (metadata rows with no value)
      if (child.type === 'box' && Array.isArray(child.contents)) {
        const texts = (child.contents as Array<Record<string, unknown>>).filter(t => t.type === 'text');
        if (texts.length >= 2) {
          // horizontal box with label + value — remove if value is empty
          const hasEmptyText = texts.some(t => typeof t.text === 'string' && t.text.trim() === '');
          if (hasEmptyText) return false;
        }
      }
      return true;
    });
  }
}

/**
 * Derive (messageType, content) from a built `Message` object so that what
 * lands in messages_log mirrors what was actually pushed to LINE — including
 * cleanEmptyNodes() mutations and any parse-failure text fallback inside
 * buildMessage(). Use this whenever you log a message you just pushed.
 */
export function messageToLogPayload(message: Message): { messageType: string; content: string } {
  if (message.type === 'text') return { messageType: 'text', content: message.text };
  if (message.type === 'flex') return { messageType: 'flex', content: JSON.stringify(message.contents) };
  if (message.type === 'image') {
    return {
      messageType: 'image',
      content: JSON.stringify({
        originalContentUrl: message.originalContentUrl,
        previewImageUrl: message.previewImageUrl,
      }),
    };
  }
  return { messageType: message.type, content: JSON.stringify(message) };
}

export function buildMessage(messageType: string, messageContent: string, altText?: string): Message {
  if (messageType === 'text') {
    return { type: 'text', text: messageContent };
  }

  if (messageType === 'image') {
    // messageContent is expected to be JSON: { originalContentUrl, previewImageUrl }
    try {
      const parsed = JSON.parse(messageContent) as {
        originalContentUrl: string;
        previewImageUrl: string;
      };
      return {
        type: 'image',
        originalContentUrl: parsed.originalContentUrl,
        previewImageUrl: parsed.previewImageUrl,
      };
    } catch {
      // Fallback: treat as text if parsing fails
      return { type: 'text', text: messageContent };
    }
  }

  if (messageType === 'flex') {
    try {
      let contents = JSON.parse(messageContent);
      let alt = altText;
      // 完全なメッセージ形式({"type":"flex","altText","contents"})で保存されたデータは
      // そのまま contents に入れると二重ラップになり LINE API に拒否されるため展開する
      if (contents && contents.type === 'flex' && contents.contents) {
        alt = alt || (typeof contents.altText === 'string' ? contents.altText : undefined);
        contents = contents.contents;
      }
      // Remove empty text nodes (from {{#if_ref}} conditional blocks)
      cleanEmptyNodes(contents);
      // Extract first text element for altText (shown in notifications)
      return { type: 'flex', altText: alt || extractFlexAltText(contents), contents };
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  // FurimAuto: ステップ配信に解説動画(video)を含むため対応（upstream は text/image/flex のみ）
  if (messageType === 'video') {
    try {
      const parsed = JSON.parse(messageContent) as {
        originalContentUrl: string;
        previewImageUrl: string;
        trackingId?: string;
      };
      return {
        type: 'video',
        originalContentUrl: parsed.originalContentUrl,
        previewImageUrl: parsed.previewImageUrl,
        ...(parsed.trackingId ? { trackingId: parsed.trackingId } : {}),
      } as Message;
    } catch {
      return { type: 'text', text: messageContent };
    }
  }

  // Fallback
  return { type: 'text', text: messageContent };
}
