import { Hono } from 'hono';
import { verifySignature, LineClient } from '@line-crm/line-sdk';
import type { WebhookRequestBody, WebhookEvent, TextEventMessage } from '@line-crm/line-sdk';
import { createStickerMessageContent } from '@line-crm/shared';
import {
  upsertFriend,
  updateFriendFollowStatus,
  getFriendByLineUserId,
  upsertChatOnMessage,
  getLineAccounts,
  jstNow,
} from '@line-crm/db';
import type { EntryRoute, Friend } from '@line-crm/db';
import { fireEvent } from '../services/event-bus.js';
import { buildMessage, expandVariables } from '../services/step-delivery.js';
import { handleRichMenuSwitch, isMember } from '../furim/rich-menu.js';
import type { RichMenuEnv } from '../furim/rich-menu.js';
import { handleFurimAction, actionFurimanCoupon, actionExtendTrial } from '../furim/actions.js';
import type { FurimActionsEnv } from '../furim/actions.js';
import { handleButtonAction } from '../furim/button-actions.js';
import { handleKeywordAction } from '../furim/keyword-actions.js';
import { AUTO_KEYWORDS, RICHMENU_MESSAGE_PREFIX, TIME_COMMAND_PATTERN, isKeycodeResetRequest, normalizeBotCommand, recordBotHandlerError } from '../furim/bot-routed-message.js';
import { FRIEND_TRIAL_DAYS, formatJstIso, generateTrialKeyCode, getFurimCustomer, upsertFurimCustomer, type FurimCustomerPatch } from '../furim/customer-store.js';
import { loadPlanPayload, planFeaturesToFlags, TRIAL_PLAN_NAME } from '../furim/legacy-keywords.js';
import { upsertFeatureFlags } from '../furim/customer-sync.js';
import { invalidateExtCache } from '../furim/ext-auth.js';

// X口コミクーポン申請の通知先（くろさん）。申請URLと付与コマンドをpushする
const X_REVIEW_STAFF_LINE_USER_ID = 'U5d35c3e6b2be0a6ec699b2a1de2aba93';
import { handleAIChat, type AIChatEnv } from '../furim/ai-chat.js';
import { keycodeGuideFor } from '../furim/keycode-guide.js';
import { withKeycodeNudge } from '../furim/keycode-nudge.js';
import { getAiMode } from '../furim/firebase-client.js';
import { withOutgoingLog } from '../utils/message-log.js';
import { notifyStaffOfIncomingMessage } from '../services/push-notify.js';
import { isIgnoredFriend } from '../furim/ignored-friend.js';

type WebhookEnv = RichMenuEnv & FurimActionsEnv & { LIFF_URL?: string; AI?: AIChatEnv['AI']; GITHUB_PAT?: string; VAPID_PUBLIC_KEY?: string; VAPID_PRIVATE_KEY?: string; VAPID_SUBJECT?: string; WORKER_NAME?: string; FURIM_TICKET_LIFF_URL?: string; FURIM_TICKET_PRICE_IDS?: string; FURIM_EXT_CACHE?: KVNamespace; FURIM_ANNUAL_PREPAY_COUPON_ID?: string };
import type { Env } from '../index.js';

const webhook = new Hono<Env>();

// LINE webhook bodies are small (events array). Cap defends against unauthenticated
// large-payload DoS before signature verification (#104). 1 MiB leaves room for
// bursty batched deliveries (~100 events × ~5 KB) while still well below the
// 128 MB Cloudflare Workers memory ceiling.
const MAX_WEBHOOK_BODY_SIZE = 1024 * 1024; // 1 MiB

async function ensureFriendFromWebhookUser(
  db: D1Database,
  lineClient: LineClient,
  userId: string,
  lineAccountId: string | null,
): Promise<Friend | null> {
  let friend = await getFriendByLineUserId(db, userId);

  if (!friend) {
    let profile: Awaited<ReturnType<LineClient['getProfile']>> | null = null;
    try {
      profile = await lineClient.getProfile(userId);
    } catch (err) {
      // A signed webhook already proves this user interacted with the bot.
      // If profile lookup is temporarily unavailable, keep the event processable
      // by creating the friend with the LINE userId and filling profile later.
      console.error('[webhook] Failed to get profile for unknown user', userId, err);
    }

    friend = await upsertFriend(db, {
      lineUserId: userId,
      displayName: profile?.displayName ?? null,
      pictureUrl: profile?.pictureUrl ?? null,
      statusMessage: profile?.statusMessage ?? null,
    });
    console.log(`[webhook] auto-registered existing friend userId=${userId} friendId=${friend.id}`);
  }

  if (lineAccountId && friend.line_account_id !== lineAccountId) {
    const now = jstNow();
    await db
      .prepare('UPDATE friends SET line_account_id = ?, is_following = 1, updated_at = ? WHERE id = ?')
      .bind(lineAccountId, now, friend.id)
      .run();
    friend = { ...friend, line_account_id: lineAccountId, is_following: 1, updated_at: now };
  }

  return friend;
}

webhook.post('/webhook', async (c) => {
  // Pre-read size guard: reject before reading the body if Content-Length is oversized.
  const contentLengthHeader = c.req.header('Content-Length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_SIZE) {
      return c.json({ status: 'too_large' }, 413);
    }
  }

  const rawBody = await c.req.text();

  // Post-read size guard for the case where Content-Length was absent or untrustworthy.
  // Use UTF-8 byte count: `rawBody.length` counts UTF-16 code units, so multibyte
  // payloads (Japanese/emoji) would otherwise bypass the cap.
  const rawBodyByteLength = new TextEncoder().encode(rawBody).byteLength;
  if (rawBodyByteLength > MAX_WEBHOOK_BODY_SIZE) {
    return c.json({ status: 'too_large' }, 413);
  }

  const signature = c.req.header('X-Line-Signature') ?? '';
  const db = c.env.DB;

  // Cheap pre-reject for unsigned / malformed-signature requests. LINE signatures
  // are HMAC-SHA256 + base64 = 44 chars. This avoids D1 lookups and HMAC compute
  // for junk traffic on a public endpoint.
  const LINE_SIGNATURE_LENGTH = 44;
  if (signature.length !== LINE_SIGNATURE_LENGTH) {
    console.error('Missing or malformed LINE signature');
    return c.json({ status: 'ok' }, 200);
  }

  // Verify signature BEFORE JSON.parse so attacker-controlled bodies never reach the parser.
  // Fast path: try env default secret first so malformed/unauthenticated traffic
  //   fails fast without a D1 lookup. The main account is typically also registered
  //   in line_accounts; on env match we still look it up so matchedAccountId binds
  //   correctly for downstream account-scoped filters.
  // Slow path: iterate DB-registered accounts for genuinely multi-account installs.
  let channelAccessToken = c.env.LINE_CHANNEL_ACCESS_TOKEN;
  let matchedAccountId: string | null = null;
  let valid = false;

  const envSecret = c.env.LINE_CHANNEL_SECRET;
  if (envSecret) {
    valid = await verifySignature(envSecret, rawBody, signature);
    if (valid) {
      const accounts = await getLineAccounts(db);
      const main = accounts.find(
        (a) => a.is_active && a.channel_secret === envSecret,
      );
      if (main) {
        channelAccessToken = main.channel_access_token;
        matchedAccountId = main.id;
      }
    }
  }

  if (!valid) {
    const accounts = await getLineAccounts(db);
    for (const account of accounts) {
      if (!account.is_active) continue;
      if (envSecret && account.channel_secret === envSecret) continue; // already tried via fast path
      const isValid = await verifySignature(account.channel_secret, rawBody, signature);
      if (isValid) {
        channelAccessToken = account.channel_access_token;
        matchedAccountId = account.id;
        valid = true;
        break;
      }
    }
  }

  if (!valid) {
    console.error('Invalid LINE signature');
    return c.json({ status: 'ok' }, 200);
  }

  let body: WebhookRequestBody;
  try {
    body = JSON.parse(rawBody) as WebhookRequestBody;
  } catch {
    console.error('Failed to parse webhook body');
    return c.json({ status: 'ok' }, 200);
  }

  const lineClient = new LineClient(channelAccessToken);

  // 非同期処理 — LINE は ~1s 以内のレスポンスを要求
  const processingPromise = (async () => {
    for (const event of body.events) {
      try {
        await handleEvent(db, lineClient, event, channelAccessToken, matchedAccountId, c.env.WORKER_URL || new URL(c.req.url).origin, c.env.LIFF_URL, c.env.IMAGES, c.env);
      } catch (err) {
        console.error('Error handling webhook event:', err);
      }
    }
  })();

  c.executionCtx.waitUntil(processingPromise);

  return c.json({ status: 'ok' }, 200);
});

/**
 * ユーザーのメッセージに応答するハンドラを安全に実行する。
 *
 * GAS(Apps Script)は負荷が高いと doGet が DEADLINE_EXCEEDED で落ち、gasGet/gasPost が throw する。
 * ハンドラ内で握っていないとユーザーには「送ったのに一切返信が来ない」だけが残り、
 * GAS側のエラーシートにも出ないため気づけない
 * （2026-08-03 Keishi/なるやん さんの「キーコードリセット」が無言で消えた事例）。
 *
 * 失敗しても必ず何か返す。replyToken は消費済み/期限切れの可能性があるので push で送る。
 * 戻り値は「この分岐で処理を終える」= true。後続の分岐へは流さない。
 */
async function runHandlerSafely(
  label: string,
  lineClient: { pushMessage: (to: string, messages: never[]) => Promise<unknown> },
  userId: string,
  retryHint: string,
  fn: () => Promise<boolean | void>,
  db?: D1Database,
): Promise<boolean> {
  try {
    const handled = await fn();
    return handled !== false;
  } catch (err) {
    console.error(`[webhook] ${label} failed:`, userId, err);
    // 次に起きたら原因が分かるよう D1 に残す（Capsec #300）
    await recordBotHandlerError(db, userId, label, 'handler', err);
    try {
      await lineClient.pushMessage(userId, [{
        type: 'text',
        text: `申し訳ございません。処理中に一時的なエラーが発生しました。\nお手数ですが、少し時間をおいて${retryHint}🙇`,
      } as never]);
    } catch (pushErr) {
      console.error(`[webhook] ${label} fallback push failed:`, pushErr);
      await recordBotHandlerError(db, userId, label, 'fallback_push', pushErr);
    }
    return true;
  }
}

async function handleEvent(
  db: D1Database,
  lineClient: LineClient,
  event: WebhookEvent,
  lineAccessToken: string,
  lineAccountId: string | null = null,
  workerUrl?: string,
  liffUrl?: string,
  r2?: R2Bucket,
  env?: WebhookEnv,
): Promise<void> {
  if (event.type === 'follow') {
    const userId =
      event.source.type === 'user' ? event.source.userId : undefined;
    if (!userId) return;

    // プロフィール取得 & 友だち登録/更新
    let profile;
    try {
      profile = await lineClient.getProfile(userId);
    } catch (err) {
      console.error('Failed to get profile for', userId, err);
    }

    // 新規 vs ブロック解除の判別（upsert前にチェック）
    // /api/liff/link が follow より先に ref 捕捉のため作成した friend は metadata.pendingFollow を
    // 持つ（is_following=0）。これは「初回追加」であってリフォローではないので isNewUser=true 扱いにする。
    const existingFriend = await getFriendByLineUserId(db, userId);
    let pendingFollow = false;
    if (existingFriend) {
      try { pendingFollow = !!JSON.parse((existingFriend as unknown as { metadata?: string }).metadata || '{}').pendingFollow; } catch { /* ignore */ }
    }
    const isNewUser = !existingFriend || pendingFollow;

    const friend = await upsertFriend(db, {
      lineUserId: userId,
      displayName: profile?.displayName ?? null,
      pictureUrl: profile?.pictureUrl ?? null,
      statusMessage: profile?.statusMessage ?? null,
    });

    // 本フォロー確認済み → 先行作成マーカーを消す
    if (pendingFollow) {
      await db.prepare(`UPDATE friends SET metadata = json_remove(metadata, '$.pendingFollow') WHERE id = ?`).bind(friend.id).run();
    }

    // Set line_account_id for multi-account tracking
    if (lineAccountId) {
      await db.prepare('UPDATE friends SET line_account_id = ? WHERE id = ? AND line_account_id IS NULL')
        .bind(lineAccountId, friend.id).run();
    }

    // 試用キーコードは Worker が先に生成して D1 に持つ（Capsec #243）。GAS setCustomerData には
    // automation の args {{key_code}} で渡し、シートにも同じ値が書かれる。GAS が遅くても
    // 「キーコード発行」タップは D1 から即返せる。再フォロー・生成済みなら触らない
    if (isNewUser) {
      try {
        const nowMs = Date.now();
        const existingCustomer = await getFurimCustomer(db, userId);
        const patch: FurimCustomerPatch = {};
        if (!existingCustomer?.key_code) patch.key_code = generateTrialKeyCode();
        if (!existingCustomer?.subscription_end_at) {
          patch.subscription_start_at = formatJstIso(nowMs);
          patch.subscription_end_at = formatJstIso(nowMs + FRIEND_TRIAL_DAYS * 24 * 60 * 60_000);
        }
        if (Object.keys(patch).length) await upsertFurimCustomer(db, userId, patch);
        // 試用プランの機能フラグも Worker が先に D1 へ書く（TB-300）。GAS→シート→30 分毎の差分 cron を
        // 待つと最初の 5〜47 分だけショップ調査が無料枠のままで「友だち追加すれば無制限」とズレる。
        // キーワード経路（legacy-keywords.applyTrialCampaign）と同じ 4 行・同じ source='plan'
        if (patch.key_code) {
          const plan = await loadPlanPayload(db, TRIAL_PLAN_NAME);
          if (plan?.features) {
            await upsertFeatureFlags(db, userId, planFeaturesToFlags(plan.features, nowMs), 'plan');
            await invalidateExtCache(env?.FURIM_EXT_CACHE, patch.key_code);
          }
        }
      } catch (err) {
        console.error('[webhook] trial keycode/period write failed:', userId, err);
      }
    }

    // タグ付与・リッチメニュー設定・ウェルカムメッセージ・リフォロー処理は friend_add Automation で管理
    // 「対応しない」の友だちはオートメーションを動かさない（TB-2236）
    if (await isIgnoredFriend(db, friend.id)) return;

    // イベントバス発火: friend_add（replyToken を渡してオートメーション内で使用）
    // 新規フォロー時だけ広告CV（line_friend_add）を送る。再フォローで二重計上しないよう isNewUser で絞る。
    // 広告クリックID(gclid等)が ref_tracking に無い友だちは ad-conversion 側で送信スキップされる。
    await fireEvent(db, 'friend_add', {
      friendId: friend.id,
      eventData: { displayName: friend.display_name, isNewUser },
      replyToken: event.replyToken,
      ...(isNewUser ? { conversionEventName: 'line_friend_add' } : {}),
    }, lineAccessToken, lineAccountId, {
      lineAccessToken,
      stripeSecretKey: env?.STRIPE_SECRET_KEY,
    });
    return;
  }

  if (event.type === 'unfollow') {
    const userId =
      event.source.type === 'user' ? event.source.userId : undefined;
    if (!userId) return;

    await updateFriendFollowStatus(db, userId, false);

    // タグ操作・通知は unfollow Automation で管理
    const unfollowedFriend = await getFriendByLineUserId(db, userId);
    if (unfollowedFriend) {
      await fireEvent(db, 'unfollow', { friendId: unfollowedFriend.id, eventData: {} }, lineAccessToken, lineAccountId, { lineAccessToken });
    }
    return;
  }

  // Postback events — triggered by Flex buttons with action.type: "postback"
  // Uses the same auto_replies matching but without displaying text in chat
  if (event.type === 'postback') {
    const userId = event.source.type === 'user' ? event.source.userId : undefined;
    if (!userId) return;

    const friend = await ensureFriendFromWebhookUser(db, lineClient, userId, lineAccountId);
    if (!friend) return;

    if (await isIgnoredFriend(db, friend.id)) return;

    const postbackData = (event as unknown as { postback: { data: string } }).postback.data;

    // セミナー日程アンケートの投票（Capsec #331）。auto_replies のマッチより前に処理する
    // （auto_replies は contains マッチもあるので、後ろに置くと取り違える）
    const { parseSeminarVoteData, recordSeminarVote, voteReplyText, parseSeminarTopicData, recordSeminarTopicVote, topicReplyText } = await import('../furim/seminar.js');
    // 聞きたい内容アンケート（TB-821）。日程の票と同じく auto_replies より前に処理する
    const topic = parseSeminarTopicData(postbackData);
    if (topic) {
      try {
        const result = await recordSeminarTopicVote(db, { weekId: topic.weekId, topicId: topic.topicId, friendId: friend.id, lineUserId: userId });
        await lineClient.replyMessage(event.replyToken, [{ type: 'text', text: topicReplyText(result) }]);
      } catch (err) {
        console.error('[furim/seminar] topic vote failed', err);
      }
      return;
    }
    const vote = parseSeminarVoteData(postbackData);
    if (vote) {
      try {
        const result = await recordSeminarVote(db, { weekId: vote.weekId, slotId: vote.slotId, friendId: friend.id, lineUserId: userId });
        await lineClient.replyMessage(event.replyToken, [{ type: 'text', text: voteReplyText(result) }]);
      } catch (err) {
        console.error('[furim/seminar] vote failed', err);
      }
      return;
    }

    // 年払いの「この内容で申し込む」→ 登録済みのカードで決済（TB-3964・TB-3963）
    const { parseConfirmPostback } = await import('../furim/annual-prepay-line.js');
    const annualConfirm = parseConfirmPostback(postbackData);
    if (annualConfirm && env) {
      const { replyAnnualConfirm } = await import('../furim/annual-prepay-line-handler.js');
      try {
        await replyAnnualConfirm(db, env, lineClient, event.replyToken, friend, lineAccountId, annualConfirm.expectedAnnual);
      } catch (err) {
        console.error('[annual-prepay-line] confirm failed', err);
      }
      return;
    }

    // Match postback data against auto_replies (exact match on keyword)
    const autoReplyQuery = lineAccountId
      ? `SELECT * FROM auto_replies WHERE is_active = 1 AND (line_account_id IS NULL OR line_account_id = ?) ORDER BY created_at ASC`
      : `SELECT * FROM auto_replies WHERE is_active = 1 AND line_account_id IS NULL ORDER BY created_at ASC`;
    const autoReplyStmt = db.prepare(autoReplyQuery);
    const autoReplies = await (lineAccountId ? autoReplyStmt.bind(lineAccountId) : autoReplyStmt)
      .all<{
        id: string;
        keyword: string;
        match_type: 'exact' | 'contains';
        response_type: string;
        response_content: string;
        template_id: string | null;
      }>();

    for (const rule of autoReplies.results) {
      const isMatch = rule.match_type === 'exact'
        ? postbackData === rule.keyword
        : postbackData.includes(rule.keyword);

      if (isMatch) {
        try {
          const { resolveMetadata } = await import('../services/step-delivery.js');
          const resolvedMeta = await resolveMetadata(db, { user_id: (friend as unknown as Record<string, string | null>).user_id, metadata: (friend as unknown as Record<string, string | null>).metadata });
          const resolved = await resolveAutoReplyContent(db, {
            template_id: rule.template_id,
            response_type: rule.response_type,
            response_content: rule.response_content,
          });
          const expandedContent = expandVariables(resolved.content, { ...friend, metadata: resolvedMeta } as Parameters<typeof expandVariables>[1], workerUrl, resolved.messageType);
          const replyMsg = buildMessage(resolved.messageType, expandedContent);
          await lineClient.replyMessage(event.replyToken, [replyMsg]);

          // 送信ログ — Rich Menu 経由の Flex 応答もチャット詳細に残るようにする。
          // テキスト auto_reply (line ~390) と同じパターン。
          const { messageToLogPayload: logPayload } = await import('../services/step-delivery.js');
          const replyPayload = logPayload(replyMsg);
          await db
            .prepare(
              `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, delivery_type, source, line_account_id, created_at)
               VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, 'reply', 'auto_reply', ?, ?)`,
            )
            .bind(crypto.randomUUID(), friend.id, replyPayload.messageType, replyPayload.content, lineAccountId ?? null, jstNow())
            .run();
        } catch (err) {
          console.error('Failed to send postback reply', err);
        }
        break;
      }
    }
    return;
  }

  // 非テキストの受信メッセージ（スタンプ/画像/音声/動画/ファイル/位置情報等）もログに残す。
  // ここで早期 return することで、テキスト用の auto_reply / scenario 判定には進まない
  // （スタンプ単体に対するキーワードマッチは意味を持たないため）。inbox 抜けだけ防ぐ。
  if (event.type === 'message' && event.message.type !== 'text') {
    const userId = event.source.type === 'user' ? event.source.userId : undefined;
    if (!userId) return;
    const friend = await ensureFriendFromWebhookUser(db, lineClient, userId, lineAccountId);
    if (!friend) return;

    const msg = event.message as {
      id: string;
      type: string;
      fileName?: string;
      title?: string;
      packageId?: string | number;
      package_id?: string | number;
      stickerId?: string | number;
      sticker_id?: string | number;
      stickerResourceType?: string | number;
      sticker_resource_type?: string | number;
    };
    const labels: Record<string, string> = {
      sticker: '[スタンプ]',
      image: '[画像]',
      audio: '[音声]',
      video: '[動画]',
      file: msg.fileName ? `[ファイル: ${msg.fileName}]` : '[ファイル]',
      location: msg.title ? `[位置情報: ${msg.title}]` : '[位置情報]',
    };
    const content = labels[msg.type] ?? `[${msg.type}]`;

    // image / video の場合は LINE Content API でバイナリを取得 → R2 → JSON URL に置換。
    // 失敗時は labels[msg.type] のラベル文字列のまま (フォールバック)。
    let finalContent = content;
    if (msg.type === 'sticker') {
      const stickerContent = createStickerMessageContent(msg);
      if (stickerContent) {
        finalContent = JSON.stringify(stickerContent);
      }
    }
    if ((msg.type === 'image' || msg.type === 'video') && r2 && workerUrl) {
      const lineMessageId = msg.id;
      const { fetchAndStoreIncomingMedia } = await import('../services/incoming-image.js');
      const refs = await fetchAndStoreIncomingMedia({
        r2,
        workerUrl,
        channelAccessToken: lineAccessToken,
        accountId: lineAccountId ?? 'unknown',
        messageId: lineMessageId,
        messageType: msg.type as 'image' | 'video',
      });
      if (refs) {
        finalContent = JSON.stringify(refs);
      }
    }

    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, source, created_at)
         VALUES (?, ?, 'incoming', ?, ?, NULL, NULL, 'user', ?)`,
      )
      .bind(crypto.randomUUID(), friend.id, msg.type, finalContent, jstNow())
      .run();
    // 「対応しない」の友だちは記録だけ。未読・通知にしない（TB-2236）
    if (await isIgnoredFriend(db, friend.id)) return;
    // text と同様、非 text の自発メッセージ (画像/スタンプ等) でも chat を unread に戻す。
    // これが無いと resolved 除外 (unanswered-inbox CANDIDATES_SQL) が「解決済み後に
    // 画像だけ送ってきた友だち」をバッジ・未対応一覧から永久に落としてしまう。
    // 非 text は auto_reply keyword にマッチし得ないので常に要対応扱いで正しい。
    await upsertChatOnMessage(db, friend.id);
    if (env) {
      await notifyStaffOfIncomingMessage(db, env, {
        friendId: friend.id,
        friendName: friend.display_name,
        accountId: lineAccountId,
        preview: content,
      });
    }
    return;
  }

  if (event.type === 'message' && event.message.type === 'text') {
    const textMessage = event.message as TextEventMessage;
    const userId =
      event.source.type === 'user' ? event.source.userId : undefined;
    if (!userId) return;

    const friend = await ensureFriendFromWebhookUser(db, lineClient, userId, lineAccountId);
    if (!friend) return;

    // furim系ハンドラーのreply/push送信をチャット履歴(messages_log)に残す
    const loggingClient = withOutgoingLog(lineClient, db, friend.id);

    // 振り分けは表記ゆれをそろえた文で行い、履歴には受け取ったままの文を残す（Capsec #298）
    const incomingText = normalizeBotCommand(textMessage.text);
    const now = jstNow();
    const logId = crypto.randomUUID();

    // 受信メッセージをログに記録
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, quote_token, created_at)
         VALUES (?, ?, 'incoming', 'text', ?, NULL, NULL, ?, ?)`,
      )
      .bind(logId, friend.id, textMessage.text, textMessage.quoteToken ?? null, now)
      .run();
    // 「対応しない」の友だちは記録だけ。返信・AI チャット・通知・オートメーションに進まない（TB-2236）
    if (await isIgnoredFriend(db, friend.id)) return;

    // 【プラン変更】PB-XXXXXX: 既存契約者のLIFF申込。新規Checkoutではなく
    // 既存サブスクをin-place更新し、残り期間の差額を日割りで即時決済する
    if (incomingText.startsWith('【プラン変更】') && env?.STRIPE_SECRET_KEY) {
      const { handlePlanChangeMessage } = await import('../furim/plan-change.js');
      // handler 自身も失敗を記録・通知するが、その外側（import や record）で落ちた場合も
      // 本人に push が届くように runHandlerSafely で包む（Capsec #240）
      const stripeKey = env.STRIPE_SECRET_KEY;
      await runHandlerSafely('handlePlanChangeMessage', loggingClient, userId, 'リッチメニューの「プラン診断」からもう一度お手続きください', () =>
        handlePlanChangeMessage(db, loggingClient, userId, event.replyToken, incomingText, {
          STRIPE_SECRET_KEY: stripeKey,
          WORKER_PUBLIC_URL: workerUrl,
          FURIM_EXT_CACHE: env.FURIM_EXT_CACHE,
        }), db);
      return;
    }

    // 【プラン申し込み】PB-XXXXXX: plan-builder LIFFの申込ボタンから送られる申込メッセージ。
    // 申込コードで選択内容を引き、Checkoutリンク（12時間有効）をFlexで返信する
    if (incomingText.startsWith('【プラン申し込み】') && env?.STRIPE_SECRET_KEY) {
      const { handlePlanApplyMessage } = await import('../furim/plan-apply.js');
      await handlePlanApplyMessage(db, loggingClient, userId, event.replyToken, incomingText, {
        STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY,
        WORKER_PUBLIC_URL: workerUrl,
        DB: db,
      });
      return;
    }

    // キーコード未受領の人への返事の最後に「キーコードを受け取る」を 1 回だけ付ける（TB-7068）。対象外のボタンでは何も読まない
    const nudge = withKeycodeNudge(loggingClient, db, friend, incomingText);

    // 【ボタン】アクション（TB-765）: Flex・リッチメニューのボタンが送る文。Worker だけで捌き、GAS の有無に依らない。
    // handleButtonAction の分岐に無い語は、AIモード判定より前に exact の auto_reply を引いて返す
    // （AIモード中でもボタンの返事が届くように）。どちらにも無ければ今までどおり「準備中」を返す
    if (incomingText.includes('【ボタン】') && env) {
      const buttonEnv = env;
      await runHandlerSafely('handleButtonAction', loggingClient, userId, 'もう一度ボタンをタップしてください', async () => {
        const handled = await handleButtonAction(nudge.client, userId, event.replyToken, incomingText, {
          STRIPE_SECRET_KEY: buttonEnv.STRIPE_SECRET_KEY,
          FURIM_EXT_CACHE: buttonEnv.FURIM_EXT_CACHE,
          PLAN_BUILDER_LIFF_URL: buttonEnv.PLAN_BUILDER_LIFF_URL,
          WORKER_PUBLIC_URL: buttonEnv.WORKER_PUBLIC_URL || workerUrl,
          WORKER_NAME: buttonEnv.WORKER_NAME,
          FURIM_TICKET_LIFF_URL: buttonEnv.FURIM_TICKET_LIFF_URL,
          FURIM_TICKET_PRICE_IDS: buttonEnv.FURIM_TICKET_PRICE_IDS,
          FURIM_PLAN_DOWN: buttonEnv.FURIM_PLAN_DOWN,
          FURIM_ANNUAL_PREPAY_COUPON_ID: buttonEnv.FURIM_ANNUAL_PREPAY_COUPON_ID,
        }, db);
        if (handled) return;
        const rule = await findExactAutoReply(db, incomingText, lineAccountId);
        if (rule) {
          await replyWithAutoReply(db, lineClient, event.replyToken, friend, rule, workerUrl);
          return;
        }
        await loggingClient.replyMessage(event.replyToken, [{ type: 'text', text: '現在急ピッチで準備中です！' } as never]);
      }, db);
      return;
    }

    // リッチメニュー切り替え: 【リッチメニュー】プレフィックスのメッセージを処理
    if (env) {
      const richMenuHandled = await handleRichMenuSwitch(db, nudge.client, userId, friend.id, incomingText, event.replyToken, env);
      if (richMenuHandled) {
        await nudge.replyAlone(event.replyToken).catch((err) => console.error('[keycode-nudge] タブへの返事に失敗:', userId, err));
        return;
      }
    }

    // FurimAutoアクション: キーコード発行・会員ページ等の業務処理
    if (env) {
      const furimHandled = await runHandlerSafely('handleFurimAction', loggingClient, userId, 'もう一度お試しください', () => handleFurimAction(nudge.client, userId, event.replyToken, incomingText, {
        FIREBASE_DATABASE_URL: env.FIREBASE_DATABASE_URL,
        STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY,
        PLAN_BUILDER_LIFF_URL: env.PLAN_BUILDER_LIFF_URL,
        WORKER_URL: env.WORKER_URL,
        WORKER_PUBLIC_URL: workerUrl,
        FURIM_AMBASSADOR_OFFER_ID: env.FURIM_AMBASSADOR_OFFER_ID,
        FURIM_PLAN_DOWN: env.FURIM_PLAN_DOWN,
      }, db), db);
      if (furimHandled) return;
    }

    // 【キーワード】アクション（"キーコードリセット"のみプレフィックスなしの単体文字列でも動く特別対応）
    // リセットの依頼は 40 字以下・バグ報告のひな形以外に限る（isKeycodeResetRequest・Capsec #298）。
    // 長い文に「キーコードリセット」が含まれても、ここに入れず未返信に残して人が判断する
    const keycodeReset = isKeycodeResetRequest(incomingText);
    const keywordOnly = incomingText.includes('【キーワード】') && !incomingText.includes('キーコードリセット');
    if ((keywordOnly || keycodeReset) && env) {
      const retryHint = keycodeReset
        ? 'もう一度「キーコードリセット」と送信してください'
        : 'もう一度お試しください';
      await runHandlerSafely('handleKeywordAction', loggingClient, userId, retryHint, () =>
        handleKeywordAction(loggingClient, userId, event.replyToken, incomingText, { STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY, FURIM_EXT_CACHE: env.FURIM_EXT_CACHE, LIFF_URL: env.LIFF_URL, WORKER_NAME: env.WORKER_NAME }, db), db);
      return;
    }

    // X口コミクーポン申請: ポストURLの受け取り口（AIチャットモード中でも通す）。
    // ガイドタブ「クーポンGET」でポストURLの送信を案内している（2026-08-18〜スクショ運用を廃止）。
    // 受付返信＋タグ付けをし、スタッフへURL直リンク付きで通知する（検索・照合の手間をなくす）
    const xPostUrl = incomingText.match(/https?:\/\/(?:www\.)?(?:x\.com|twitter\.com|mobile\.twitter\.com)\/[A-Za-z0-9_]+\/status\/\d+\S*/)?.[0];
    if (xPostUrl) {
      try {
        const tagName = 'X口コミ申請';
        let tag = await db.prepare('SELECT id FROM tags WHERE name = ?').bind(tagName).first<{ id: string }>();
        if (!tag) {
          await db.prepare('INSERT OR IGNORE INTO tags (id, name, created_at) VALUES (?, ?, ?)').bind(crypto.randomUUID(), tagName, jstNow()).run();
          tag = await db.prepare('SELECT id FROM tags WHERE name = ?').bind(tagName).first<{ id: string }>();
        }
        if (tag) await db.prepare('INSERT OR IGNORE INTO friend_tags (friend_id, tag_id, assigned_at) VALUES (?, ?, ?)').bind(friend.id, tag.id, jstNow()).run();
      } catch (e) {
        console.error('[webhook] X口コミ申請タグ付け失敗:', e);
      }
      await runHandlerSafely('xReviewCouponIntake', loggingClient, userId, 'もう一度ポストのURLをお送りください', async () => {
        await loggingClient.replyMessage(event.replyToken, [{
          type: 'text',
          text: '📮 ポストのURLを受け付けました！\n\n内容を確認のうえ、次回のお支払いに適用される500円OFFクーポンを付与いたします。確認完了まで少しお待ちください😊\n\n（毎月1回ご利用いただけます。翌月もぜひご投稿ください！）',
        } as never]);
        // スタッフ通知: URL直リンクで確認・リポスト・付与コマンドまでワンストップ
        await loggingClient.pushMessage(X_REVIEW_STAFF_LINE_USER_ID, [{
          type: 'text',
          text: `📣 X口コミクーポン申請\n${friend.display_name ?? '(名前不明)'} さん\n${xPostUrl}\n\n確認OKなら付与コマンド:\nnode scripts/grant-coupon.mjs ${userId} --amount=500 --name=X口コミ感謝クーポン --prod --yes`,
        } as never]);
      }, db);
      return;
    }

    // Furimanですクーポン（AIチャットモード中でも通す）
    if ((incomingText.includes('furimanです') || incomingText.includes('Furimanです')) && env?.STRIPE_SECRET_KEY) {
      try {
        await actionFurimanCoupon(loggingClient, userId, event.replyToken, { FIREBASE_DATABASE_URL: env.FIREBASE_DATABASE_URL, STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY }, db);
      } catch (err) {
        // GAS/Stripeの一時障害で無言のまま終わらせない（2026-08-02 すがやさんの事例）。
        // replyTokenは消費済みの可能性があるためpushで通知する
        console.error('[webhook] actionFurimanCoupon failed:', userId, err);
        try {
          await loggingClient.pushMessage(userId, [{ type: 'text', text: '申し訳ございません。クーポン処理中に一時的なエラーが発生しました。お手数ですが、少し時間をおいてもう一度「Furimanです」と送信してください🙇' } as never]);
        } catch (pushErr) {
          console.error('[webhook] actionFurimanCoupon fallback push failed:', pushErr);
        }
      }
      return;
    }

    // 解説見た/解説みたキーワード（AIチャットモード中でも通す）
    if ((incomingText.trim() === '解説見た' || incomingText.trim() === '解説みた') && env) {
      try {
        await actionExtendTrial(loggingClient, userId, event.replyToken, db, env.FURIM_EXT_CACHE);
      } catch (err) {
        // GASの応答遅延でreplyTokenが失効すると延長成功後でも無言死する
        // (2026-08-05 すがやさんの事例)。pushで結果を届ける
        console.error('[webhook] actionExtendTrial failed:', userId, err);
        try {
          await loggingClient.pushMessage(userId, [{ type: 'text', text: '申し訳ございません。処理に時間がかかっております。「解説見た」の特典が反映されているかこちらで確認いたしますので、少々お待ちください🙇' } as never]);
        } catch (pushErr) {
          console.error('[webhook] actionExtendTrial fallback push failed:', pushErr);
        }
      }
      return;
    }

    // ボタンタップ等の自動応答キーワードの判定（下のチャット作成/更新と解約理由の記録で共通に使う）
    // 条件は furim/bot-routed-message.ts と共通（未対応の判定と揃える・Capsec #295）
    const isRichMenuMessage = incomingText.startsWith(RICHMENU_MESSAGE_PREFIX);
    const isAutoKeyword = AUTO_KEYWORDS.includes(incomingText);
    const isTimeCommand = TIME_COMMAND_PATTERN.test(incomingText);
    const isBotRoutedMessage = isAutoKeyword || isTimeCommand || isRichMenuMessage;

    // 解約理由の自由記述（TB-740）: 5択を押してから24時間以内の最初のテキストだけを
    // furim_cancellations.reason_text に控える。ここまで来た文は定型コマンドではない自由文。
    // 拾えたらお礼を返して打ち切る（AIチャット・auto_reply へ流さない）。
    // ただしチャットの作成/更新（unread）は必ず通す。2通目で「もう少し詳しく」と誘っている以上、
    // 返ってくる文には「返金してもらえますか」等の問い合わせが混ざる。
    // ここで return してスタッフの受信箱に残らなかったのが TB-760 の穴。
    // 拾えなければ何もせず今までどおりの経路へ落とす（問い合わせの流れは変えない）
    let cancellationFreeText = false;
    if (!isBotRoutedMessage) {
      try {
        const { recordCancellationReasonText, CANCELLATION_FREE_TEXT_REPLY } = await import('../furim/cancellation-reason.js');
        cancellationFreeText = await recordCancellationReasonText(db, userId, incomingText);
        if (cancellationFreeText) {
          await loggingClient.replyMessage(event.replyToken, [{ type: 'text', text: CANCELLATION_FREE_TEXT_REPLY } as never]);
        }
      } catch (e) {
        console.error('[webhook] 解約理由（自由記述）の記録に失敗:', userId, e);
      }
    }
    // 聞きたい内容アンケートの「6 その他」（TB-821）: 押してから 1 時間以内の最初の自由文を控える。
    // 解約理由と同じく、拾えたらお礼を返し、チャットの作成/更新とスタッフ通知は通して打ち切る
    let seminarTopicNote = false;
    if (!isBotRoutedMessage && !cancellationFreeText) {
      try {
        const { recordSeminarTopicNote, TOPIC_NOTE_REPLY } = await import('../furim/seminar.js');
        seminarTopicNote = await recordSeminarTopicNote(db, friend.id, incomingText);
        if (seminarTopicNote) {
          await loggingClient.replyMessage(event.replyToken, [{ type: 'text', text: TOPIC_NOTE_REPLY } as never]);
        }
      } catch (e) {
        console.error('[webhook] セミナーの聞きたい内容（その他）の記録に失敗:', userId, e);
      }
    }
    // お試し終了後の「合わなかった・ほかの理由」（TB-6004）: 押してから 24 時間以内の最初の自由文を控える。扱いは解約理由と同じ
    let trialEndFreeText = false;
    if (!isBotRoutedMessage && !cancellationFreeText && !seminarTopicNote) {
      try {
        const { recordTrialEndReasonText } = await import('../furim/trial-end-reason.js');
        trialEndFreeText = await recordTrialEndReasonText(db, userId, incomingText, async () => !!(await findExactAutoReply(db, incomingText, lineAccountId)));
        if (trialEndFreeText) {
          const { CANCELLATION_FREE_TEXT_REPLY } = await import('../furim/cancellation-reason.js');
          await loggingClient.replyMessage(event.replyToken, [{ type: 'text', text: CANCELLATION_FREE_TEXT_REPLY } as never]);
        }
      } catch (e) {
        console.error('[webhook] お試し終了後の理由（自由記述）の記録に失敗:', userId, e);
      }
    }
    if (cancellationFreeText || seminarTopicNote || trialEndFreeText) {
      // お礼の送信が失敗していてもここは通す（人に届かないのが一番まずい）
      await upsertChatOnMessage(db, friend.id);
      if (env) {
        await notifyStaffOfIncomingMessage(db, env, {
          friendId: friend.id,
          friendName: friend.display_name,
          accountId: lineAccountId,
          preview: incomingText,
        });
      }
      return;
    }

    // 契約中の人が「キーコード」とだけ送ったときは、AI モードかどうかに関係なく、発行とリセットの決まった案内を返す（TB-7052）。
    // 未読・スタッフ通知・message_received は今までどおり
    const keycodeGuide = await keycodeGuideFor(db, friend.id, incomingText);

    // AIチャットモード
    // exact マッチの auto_replies（Flex・リッチメニューのボタン文言）は AIモード中でも素通りさせ、
    // 下の自動返信チェックで処理する。ai_mode は「AIチャットボットを終了する」を押すまで true の
    // ままなので、ここで return するとボタンを押しても URL が返らない（TB-718 / TB-662）。
    // contains マッチは AIチャット中の自由文とぶつかるため対象外（今までどおり AI が答える）。
    // AI が答える手打ちの文も管理画面の「未読」には入れる（TB-2371）。スタッフ通知は送らない
    // faq.md は KV から読むので GITHUB_PAT は要らない。月額会員かどうかを渡し、非会員の解約の問い合わせに会員向けの案内を出さない（TB-2976）
    if (env?.FIREBASE_DATABASE_URL && env?.AI) {
      const isAIMode = await getAiMode(env.FIREBASE_DATABASE_URL, userId);
      if (isAIMode && !(await findExactAutoReply(db, incomingText, lineAccountId))) {
        if (!isBotRoutedMessage) {
          await upsertChatOnMessage(db, friend.id);
        }
        const member = await isMember(db, friend.id).catch((e) => {
          console.error('[webhook] AI チャットの会員判定に失敗（会員として扱う）:', userId, e);
          return undefined;
        });
        await handleAIChat(loggingClient, userId, event.replyToken, incomingText, { AI: env.AI, FIREBASE_DATABASE_URL: env.FIREBASE_DATABASE_URL, FURIM_EXT_CACHE: env.FURIM_EXT_CACHE, DB: db }, keycodeGuide ? { member, fixedAnswer: keycodeGuide } : { member });
        return;
      }
    }

    // チャットを作成/更新（ユーザーの自発的メッセージのみ unread にする）
    // ボタンタップ等の自動応答キーワードは除外
    if (!isBotRoutedMessage) {
      await upsertChatOnMessage(db, friend.id);
      if (env) {
        await notifyStaffOfIncomingMessage(db, env, {
          friendId: friend.id,
          friendName: friend.display_name,
          accountId: lineAccountId,
          preview: incomingText,
        });
      }
    }

    // 配信時間設定: 「配信時間は○時」「○時に届けて」等のパターンを検出
    const timeMatch = incomingText.match(/(?:配信時間|配信|届けて|通知)[はを]?\s*(\d{1,2})\s*時/);
    if (timeMatch) {
      const hour = parseInt(timeMatch[1], 10);
      if (hour >= 6 && hour <= 22) {
        // Save preferred_hour to friend metadata
        const existing = await db.prepare('SELECT metadata FROM friends WHERE id = ?').bind(friend.id).first<{ metadata: string }>();
        const meta = JSON.parse(existing?.metadata || '{}');
        meta.preferred_hour = hour;
        await db.prepare('UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?')
          .bind(JSON.stringify(meta), jstNow(), friend.id).run();

        // Reply with confirmation
        try {
          const period = hour < 12 ? '午前' : '午後';
          const displayHour = hour <= 12 ? hour : hour - 12;
          await loggingClient.replyMessage(event.replyToken, [
            buildMessage('flex', JSON.stringify({
              type: 'bubble',
              body: { type: 'box', layout: 'vertical', contents: [
                { type: 'text', text: '配信時間を設定しました', size: 'lg', weight: 'bold', color: '#1e293b' },
                { type: 'box', layout: 'vertical', contents: [
                  { type: 'text', text: `${period} ${displayHour}:00`, size: 'xxl', weight: 'bold', color: '#f59e0b', align: 'center' },
                  { type: 'text', text: `（${hour}:00〜）`, size: 'sm', color: '#64748b', align: 'center', margin: 'sm' },
                ], backgroundColor: '#fffbeb', cornerRadius: 'md', paddingAll: '20px', margin: 'lg' },
                { type: 'text', text: '今後のステップ配信はこの時間以降にお届けします。', size: 'xs', color: '#64748b', wrap: true, margin: 'lg' },
              ], paddingAll: '20px' },
            })),
          ]);
        } catch (err) {
          console.error('Failed to reply for time setting', err);
        }
        return;
      }
    }

    // Cross-account trigger: send message from another account via UUID
    if (incomingText === '体験を完了する' && lineAccountId) {
      try {
        const friendRecord = await db.prepare('SELECT user_id FROM friends WHERE id = ?').bind(friend.id).first<{ user_id: string | null }>();
        if (friendRecord?.user_id) {
          // Find the same user on other accounts
          const otherFriends = await db.prepare(
            'SELECT f.line_user_id, la.channel_access_token FROM friends f INNER JOIN line_accounts la ON la.id = f.line_account_id WHERE f.user_id = ? AND f.line_account_id != ? AND f.is_following = 1'
          ).bind(friendRecord.user_id, lineAccountId).all<{ line_user_id: string; channel_access_token: string }>();

          for (const other of otherFriends.results) {
            const otherClient = new LineClient(other.channel_access_token);
            const { buildMessage: bm } = await import('../services/step-delivery.js');
            await otherClient.pushMessage(other.line_user_id, [bm('flex', JSON.stringify({
              type: 'bubble', size: 'giga',
              header: { type: 'box', layout: 'vertical', paddingAll: '20px', backgroundColor: '#fffbeb',
                contents: [{ type: 'text', text: `${friend.display_name || ''}さんへ`, size: 'lg', weight: 'bold', color: '#1e293b' }],
              },
              body: { type: 'box', layout: 'vertical', paddingAll: '20px',
                contents: [
                  { type: 'text', text: '別アカウントからのアクションを検知しました。', size: 'sm', color: '#06C755', weight: 'bold', wrap: true },
                  { type: 'text', text: 'アカウント連携が正常に動作しています。体験ありがとうございました。', size: 'sm', color: '#1e293b', wrap: true, margin: 'md' },
                  { type: 'separator', margin: 'lg' },
                  { type: 'text', text: 'ステップ配信・フォーム即返信・アカウント連携・リッチメニュー・自動返信 — 全て無料、全てOSS。', size: 'xs', color: '#64748b', wrap: true, margin: 'lg' },
                ],
              },
              footer: { type: 'box', layout: 'vertical', paddingAll: '16px',
                contents: [
                  { type: 'button', action: { type: 'message', label: '導入について相談する', text: '導入支援を希望します' }, style: 'primary', color: '#06C755' },
                  ...(env?.LIFF_URL ? [{ type: 'button', action: { type: 'uri', label: 'フィードバックを送る', uri: `${env.LIFF_URL}?page=form` }, style: 'secondary', margin: 'sm' }] : []),
                ],
              },
            }))]);
          }

          // Reply on Account ② confirming
          await lineClient.replyMessage(event.replyToken, [buildMessage('flex', JSON.stringify({
            type: 'bubble',
            body: { type: 'box', layout: 'vertical', paddingAll: '20px',
              contents: [
                { type: 'text', text: 'Account ① にメッセージを送りました', size: 'sm', color: '#06C755', weight: 'bold', align: 'center' },
                { type: 'text', text: 'Account ① のトーク画面を確認してください', size: 'xs', color: '#64748b', align: 'center', margin: 'md' },
              ],
            },
          }))]);
          return;
        }
      } catch (err) {
        console.error('Cross-account trigger error:', err);
      }
    }

    // 自動返信チェック（このアカウントのルール + グローバルルールのみ）
    // NOTE: Auto-replies use replyMessage (free, no quota) instead of pushMessage
    // The replyToken is only valid for ~1 minute after the message event
    const autoReplyQuery = lineAccountId
      ? `SELECT * FROM auto_replies WHERE is_active = 1 AND (line_account_id IS NULL OR line_account_id = ?) ORDER BY created_at ASC`
      : `SELECT * FROM auto_replies WHERE is_active = 1 AND line_account_id IS NULL ORDER BY created_at ASC`;
    const autoReplyStmt = db.prepare(autoReplyQuery);
    const autoReplies = await (lineAccountId ? autoReplyStmt.bind(lineAccountId) : autoReplyStmt)
      .all<AutoReplyRule>();

    let matched = false;
    let replyTokenConsumed = false;
    if (keycodeGuide) {
      matched = true;
      replyTokenConsumed = true;
      await runHandlerSafely('keycodeGuide', loggingClient, userId, 'もう一度お送りください', async () => {
        const messages = [{ type: 'text', text: keycodeGuide } as never];
        try {
          await loggingClient.replyMessage(event.replyToken, messages);
        } catch (err) {
          console.warn('[webhook] キーコードの案内の reply に失敗。push で送り直す:', userId, err);
          await loggingClient.pushMessage(userId, messages);
        }
      }, db);
    }
    for (const rule of keycodeGuide ? [] : autoReplies.results) {
      const isMatch =
        rule.match_type === 'exact'
          ? incomingText === rule.keyword
          : incomingText.includes(rule.keyword);

      if (isMatch) {
        // 「年払い」は行の文面ではなく、その人の金額の案内を返す（TB-3964）。タグは下の message_received で付く
        const { ANNUAL_KEYWORD } = await import('../furim/annual-prepay-line.js');
        if (rule.match_type === 'exact' && rule.keyword === ANNUAL_KEYWORD && env) {
          const { replyAnnualQuote } = await import('../furim/annual-prepay-line-handler.js');
          replyTokenConsumed = await replyAnnualQuote(db, env, lineClient, event.replyToken, friend, lineAccountId);
        } else {
          replyTokenConsumed = await replyWithAutoReply(db, lineClient, event.replyToken, friend, rule, workerUrl);
        }
        matched = true;
        break;
      }
    }

    // イベントバス発火: message_received
    // Pass replyToken only when auto_reply didn't actually consume it
    await fireEvent(db, 'message_received', {
      friendId: friend.id,
      eventData: { text: incomingText, matched },
      replyToken: replyTokenConsumed ? undefined : event.replyToken,
    }, lineAccessToken, lineAccountId, {
      lineAccessToken,
      stripeSecretKey: env?.STRIPE_SECRET_KEY,
    });

    return;
  }
}


/**
 * 受信文に exact マッチする有効な auto_reply があるか。AIチャットモードを素通りさせる判定に使う
 * （TB-718）。lookup が落ちても AIチャットの応答は止めない（false を返す）。
 */
type AutoReplyRule = {
  id: string;
  keyword: string;
  match_type: 'exact' | 'contains';
  response_type: string;
  response_content: string;
  template_id: string | null;
  is_active: number;
  created_at: string;
};

async function findExactAutoReply(
  db: D1Database,
  text: string,
  lineAccountId: string | null,
): Promise<AutoReplyRule | null> {
  try {
    const sql = lineAccountId
      ? `SELECT * FROM auto_replies WHERE is_active = 1 AND match_type = 'exact' AND keyword = ? AND (line_account_id IS NULL OR line_account_id = ?) ORDER BY created_at ASC LIMIT 1`
      : `SELECT * FROM auto_replies WHERE is_active = 1 AND match_type = 'exact' AND keyword = ? AND line_account_id IS NULL ORDER BY created_at ASC LIMIT 1`;
    const stmt = db.prepare(sql);
    const bound = lineAccountId ? stmt.bind(text, lineAccountId) : stmt.bind(text);
    return (await bound.first<AutoReplyRule>()) ?? null;
  } catch (err) {
    console.error('[webhook] exact auto_reply lookup failed', err);
    return null;
  }
}

/** auto_reply 1 行を replyMessage で返し、messages_log に残す。replyToken を使えたら true */
async function replyWithAutoReply(
  db: D1Database,
  lineClient: LineClient,
  replyToken: string,
  friend: Friend,
  rule: AutoReplyRule,
  workerUrl: string | undefined,
): Promise<boolean> {
  try {
    const { resolveMetadata: resolveMeta2 } = await import('../services/step-delivery.js');
    const resolvedMeta2 = await resolveMeta2(db, { user_id: (friend as unknown as Record<string, string | null>).user_id, metadata: (friend as unknown as Record<string, string | null>).metadata });
    const resolved = await resolveAutoReplyContent(db, {
      template_id: rule.template_id,
      response_type: rule.response_type,
      response_content: rule.response_content,
    });
    const expandedContent = expandVariables(resolved.content, { ...friend, metadata: resolvedMeta2 } as Parameters<typeof expandVariables>[1], workerUrl, resolved.messageType);
    const replyMsg = buildMessage(resolved.messageType, expandedContent);
    await lineClient.replyMessage(replyToken, [replyMsg]);

    // 送信ログ（replyMessage = 無料）
    const outLogId = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO messages_log (id, friend_id, direction, message_type, content, broadcast_id, scenario_step_id, delivery_type, created_at)
         VALUES (?, ?, 'outgoing', ?, ?, NULL, NULL, 'reply', ?)`,
      )
      .bind(outLogId, friend.id, rule.response_type, rule.response_content, jstNow())
      .run();
    return true;
  } catch (err) {
    console.error('Failed to send auto-reply', err);
    // replyToken may still be unused if replyMessage threw before LINE accepted it
    return false;
  }
}

/**
 * auto_reply 行の content/type を resolve する。template_id が set なら templates
 * から取得、参照切れや NULL のときは inline response_content/response_type を使う。
 */
async function resolveAutoReplyContent(
  db: D1Database,
  rule: { template_id: string | null; response_type: string; response_content: string },
): Promise<{ messageType: string; content: string }> {
  if (rule.template_id) {
    const { getTemplateById } = await import('@line-crm/db');
    const tpl = await getTemplateById(db, rule.template_id);
    if (tpl) {
      return { messageType: tpl.message_type, content: tpl.message_content };
    }
  }
  return { messageType: rule.response_type, content: rule.response_content };
}

export { webhook };
