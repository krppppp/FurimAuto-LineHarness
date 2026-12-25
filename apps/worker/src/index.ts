import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { LineClient } from '@line-crm/line-sdk';
import {
  getLineAccounts,
  getTrafficPoolBySlug,
  getTrafficPoolById,
  getRandomPoolAccount,
  getPoolAccounts,
  getEntryRouteByRefCode,
  getLineAccountById,
  getAffiliateLinkByRefCode,
  incrementAffiliateLinkClick,
} from '@line-crm/db';
import { processStepDeliveries } from './services/step-delivery.js';
import { processScheduledBroadcasts, processQueuedBroadcasts } from './services/broadcast.js';
import { processReminderDeliveries } from './services/reminder-delivery.js';
import { checkAccountHealth } from './services/ban-monitor.js';
import { refreshLineAccessTokens } from './services/token-refresh.js';
import { processInsightFetch } from './services/insight-fetcher.js';
import { processDueReminders } from './services/booking-reminders.js';
import { runExpirer } from './services/booking-expirer.js';
import { processDueEventReminders } from './services/event-booking-reminders.js';
import { runEventBookingExpirer } from './services/event-booking-expirer.js';
import { sendEventBookingNotification } from './services/event-booking-notifier.js';
import { sendBookingNotification } from './services/booking-notifier.js';
import { DEFAULT_ACCOUNT_SETTINGS } from './services/booking-types.js';
import { authMiddleware } from './middleware/auth.js';
import { setFirebaseAuthToken } from './furim/firebase-client.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import { webhook } from './routes/webhook.js';
import { friends } from './routes/friends.js';
import { tags } from './routes/tags.js';
import { scenarios } from './routes/scenarios.js';
import { broadcasts } from './routes/broadcasts.js';
import { users } from './routes/users.js';
import { lineAccounts } from './routes/line-accounts.js';
import { followerInsight } from './routes/follower-insight.js';
import { conversions } from './routes/conversions.js';
import { affiliates } from './routes/affiliates.js';
import { affiliateOffers } from './routes/affiliate-offers.js';
import { duplicates } from './routes/duplicates.js';
import { usersGrouped } from './routes/users-grouped.js';
import { inbox } from './routes/inbox.js';
import { openapi } from './routes/openapi.js';
import { liffRoutes } from './routes/liff.js';
import { affiliateSelfRoutes } from './routes/affiliate-self.js';
// Round 3 ルート
import { webhooks } from './routes/webhooks.js';
import { calendar } from './routes/calendar.js';
import { reminders } from './routes/reminders.js';
import { scoring } from './routes/scoring.js';
import { templates } from './routes/templates.js';
import { chats } from './routes/chats.js';
import { conversations } from './routes/conversations.js';
// notifications ルート (notification_rules CRUD + notifications 一覧) は
// インボックス機能 (/api/inbox/unanswered) に置き換えたため削除。
// DB テーブル notification_rules / notifications は archive 目的で残してある。
import { stripe } from './routes/stripe.js';
import { health } from './routes/health.js';
import { automations } from './routes/automations.js';
import { richMenus } from './routes/rich-menus.js';
import { trackedLinks } from './routes/tracked-links.js';
import { entryRoutes } from './routes/entry-routes.js';
import { lpBeacon, recordServerHop } from './routes/lp-beacon.js';
import { buildPcLoginHref, pcLoginBlockHtml, PC_LOGIN_CSS } from './furim/pc-login.js';
import { lpAnalytics } from './routes/lp-analytics.js';
import { furim } from './routes/furim.js';
import { furimCoupons } from './routes/furim-coupons.js';
import { furimChats } from './routes/furim-chats.js';
import { furimMasters } from './routes/furim-masters.js';
import { furimAdmin } from './routes/furim-admin.js';
import { furimDashboard } from './routes/furim-dashboard.js';
import { furimAnnualPrepay } from './routes/furim-annual-prepay.js';
import { furimTalk } from './routes/furim-talk.js';
import { extApi } from './routes/ext-api.js';
import { furimBackfill } from './routes/furim-backfill.js';
import { processPendingCouponNotifications } from './services/coupon-notifications.js';
import { planBuilder } from './routes/plan-builder.js';
import { messagesRoute } from './routes/messages.js';
import { processKaisetsuDeliveries } from './services/kaisetsu-delivery.js';
import { syncSegments } from './services/segment-sync.js';
import { sweepPendingStripeEvents } from './services/stripe-processor.js';
import { watchPlanChangeIntents } from './furim/plan-change-watch.js';
import { forms } from './routes/forms.js';
import { adPlatforms } from './routes/ad-platforms.js';
import { staff } from './routes/staff.js';
import { capabilities } from './routes/capabilities.js';
import { images } from './routes/images.js';
import { accountSettings } from './routes/account-settings.js';
import { setup } from './routes/setup.js';
import { autoReplies } from './routes/auto-replies.js';
import { adminAuth } from './routes/admin-auth.js';
import { resolveCorsOrigin } from './middleware/admin-auth-config.js';
import booking from './routes/booking.js';
import events from './routes/events.js';
import { trafficPools } from './routes/traffic-pools.js';
import { meetCallback } from './routes/meet-callback.js';
import { messageTemplates } from './routes/message-templates.js';
import dedupPreview from './routes/dedup-preview.js';
import { profileRefresh } from './routes/profile-refresh.js';
import { richMenuGroups } from './routes/rich-menu-groups.js';
import { push } from './routes/push.js';
import adminVersion from './routes/admin-version.js';
import adminUpdate from './routes/admin-update.js';
import { isLinkPreviewBot } from './lib/og-bot.js';
import { buildOgHtml } from './lib/og-html.js';
import {
  resolveOgForEvent,
  resolveOgForForm,
  resolveOgForAccount,
} from './lib/og-resolver.js';
import { isJstMinuteWindow } from './furim/cron-window.js';

export type Env = {
  Bindings: {
    DB: D1Database;
    IMAGES: R2Bucket;
    ASSETS: Fetcher;
    // 拡張の認証キャッシュ（Capsec #245）。未バインドでも D1 だけで動く
    FURIM_EXT_CACHE?: KVNamespace;
    LINE_CHANNEL_SECRET: string;
    LINE_CHANNEL_ACCESS_TOKEN: string;
    API_KEY: string;
    LEGACY_API_KEY?: string;
    LIFF_URL: string;
    LINE_CHANNEL_ID: string;
    LINE_LOGIN_CHANNEL_ID: string;
    LINE_LOGIN_CHANNEL_SECRET: string;
    WORKER_URL: string;
    // Admin auth topology (see middleware/admin-auth-config.ts):
    ADMIN_ORIGIN?: string;          // Comma-separated admin web origin allowlist for credentialed CORS
    ADMIN_COOKIE_SAMESITE?: string; // Optional override: 'Strict' | 'Lax' | 'None'
    ADMIN_ALLOW_CROSS_SITE?: string; // 'true' opts into SameSite=None cross-site cookies
    X_HARNESS_URL?: string;  // Optional: X Harness API URL for account linking
    IG_HARNESS_URL?: string;  // Optional: IG Harness API URL for cross-platform linking
    IG_HARNESS_LINK_SECRET?: string;  // Shared secret for IG Harness link-line webhook
    // Phase 5 self-update — consumed by /admin/update/*. Defaults live in
    // wrangler.toml [vars]; secrets (CF_API_TOKEN, ADMIN_API_KEY) come from
    // `wrangler secret put`. All are optional at the type level so the rest
    // of the worker still type-checks in test environments that don't set
    // them; the /admin/update/* route guards on their presence at runtime.
    ADMIN_API_KEY?: string;
    CF_API_TOKEN?: string;
    CF_ACCOUNT_ID?: string;
    WORKER_NAME?: string;
    ADMIN_PAGES_PROJECT?: string;
    LIFF_PAGES_PROJECT?: string;
    D1_DATABASE_ID?: string;
    MANIFEST_URL?: string;
    WORKER_PUBLIC_URL?: string;
    ADMIN_PUBLIC_URL?: string;
    LIFF_PUBLIC_URL?: string;
    // アンバサダー紹介offer の id（環境ごとに別値）。ref がこの offer の affiliate_link
    // なら紹介URL経由の紹介成立処理を走らせる。未設定なら URL経由紹介は静かに無効。
    FURIM_AMBASSADOR_OFFER_ID?: string;
    // コピー出品チケット決済 LIFF と単価別 PriceID（furim/ticket-checkout.ts。環境ごとに別値）
    FURIM_TICKET_LIFF_URL?: string;
    FURIM_TICKET_PRICE_IDS?: string;
    // 更新 7 日前の全機能開放（furim/renewal-unlock.ts）。'on' の環境だけ cron が開放と案内を行う
    FURIM_RENEWAL_UNLOCK?: string;
    PLAN_BUILDER_LIFF_URL?: string;
    FURIM_RENEWAL_UNLOCK_EXCLUDE_SUBS?: string;
    FURIM_RENEWAL_UNLOCK_ROUND_FROM?: string;
    FURIM_RENEWAL_UNLOCK_ROUND_UNTIL?: string;
    // 年払いプラン（furim/annual-prepay.ts・TB-3929）。未設定なら既定値（annual-prepay-12m・2026-12-01 0:00 JST・10% 外税を一覧から）
    FURIM_ANNUAL_PREPAY_COUPON_ID?: string;
    FURIM_ANNUAL_PREPAY_DEADLINE?: string;
    FURIM_ANNUAL_TAX_RATE_ID?: string;
    // 「料金を下げて続ける」（furim/plan-down.ts・TB-5779）。未設定・off = 止まっている／on = 全員／U…,U… = その人だけ
    FURIM_PLAN_DOWN?: string;
    FIREBASE_DATABASE_URL?: string;
    FIREBASE_DB_SECRET?: string;
    STRIPE_SECRET_KEY?: string;
    GEMINI_API_KEY?: string;
    // LINE の AI チャットボット（furim/ai-chat.ts・TB-2156 で Gemini から切り替え）
    AI?: { run(model: string, input: unknown): Promise<unknown> };
    GITHUB_PAT?: string;
    RICHMENU_DEFAULT_HOME?: string;
    RICHMENU_MEMBER_HOME?: string;
    RICHMENU_GUIDE?: string;
    RICHMENU_QANDA?: string;
    // Web Push (iOS PWA 通知)。未設定なら push 機能は静かに無効。
    VAPID_PUBLIC_KEY?: string;
    VAPID_PRIVATE_KEY?: string;
    VAPID_SUBJECT?: string;
  };
  Variables: {
    staff: { id: string; name: string; role: 'owner' | 'admin' | 'staff' };
  };
};

const app = new Hono<Env>();

// CORS — credentialed cookie auth cannot use a wildcard origin. Reflect only
// same-origin requests and origins on the ADMIN_ORIGIN allowlist; everything
// else gets no Access-Control-Allow-Origin header (browser blocks it). Bearer
// SDK/MCP callers send no Origin header and are unaffected.
const adminCors = cors({
  origin: (origin, c) => resolveCorsOrigin(c.env, origin, c.req.url),
  credentials: true,
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'x-admin-api-key'],
  maxAge: 600,
});

// Chrome 拡張の認証・ログ API（/api/ext/v1・Capsec #245）専用の CORS。拡張の origin は
// chrome-extension://<拡張ID>（本番・STG・dev で ID が違う）で管理画面の allowlist には載らないので、
// chrome-extension:// で始まる origin だけ反射する。Cookie は使わないので credentials なし。
// プリフライト（OPTIONS）はここで 204 を返し、rateLimit / auth / X-FurimAuto-Client 検査には届かない。
const extCors = cors({
  origin: (origin) => (origin.startsWith('chrome-extension://') ? origin : null),
  credentials: false,
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'X-FurimAuto-Client'],
  maxAge: 600,
});

app.use('*', (c, next) =>
  new URL(c.req.url).pathname.startsWith('/api/ext/v1/') ? extCors(c, next) : adminCors(c, next),
);

// Rate limiting — runs before auth to block abuse early
app.use('*', rateLimitMiddleware);

// Auth middleware — skips /webhook and /docs automatically
app.use('*', authMiddleware);

// Firebase RTDB auth — ルール非公開のためRESTに?auth=が必要
app.use('*', async (c, next) => {
  setFirebaseAuthToken(c.env.FIREBASE_DB_SECRET);
  await next();
});

// Mount route groups — MVP & Round 2
app.route('/', webhook);
app.route('/', friends);
app.route('/', tags);
app.route('/', scenarios);
app.route('/', broadcasts);
app.route('/', users);
app.route('/', lineAccounts);
app.route('/', followerInsight);
app.route('/', conversions);
app.route('/', affiliates);
app.route('/', affiliateOffers);
app.route('/', duplicates);
app.route('/', usersGrouped);
app.route('/', inbox);
app.route('/', openapi);
app.route('/', liffRoutes);
app.route('/', affiliateSelfRoutes);

// Mount route groups — Round 3
app.route('/', webhooks);
app.route('/', calendar);
app.route('/', reminders);
app.route('/', scoring);
app.route('/', templates);
app.route('/', chats);
app.route('/', conversations);
app.route('/', stripe);
app.route('/', health);
app.route('/', automations);
app.route('/', richMenus);
app.route('/', trackedLinks);
app.route('/', entryRoutes);
app.route('/', lpBeacon);
app.route('/', lpAnalytics);
app.route('/', furim);
app.route('/', furimCoupons);
app.route('/', furimChats);
app.route('/', furimMasters);
app.route('/', furimAdmin);
app.route('/', furimDashboard);
app.route('/', furimAnnualPrepay);
app.route('/', furimTalk);
app.route('/', extApi);
app.route('/', furimBackfill);
app.route('/', planBuilder);
app.route('/', messagesRoute);
app.route('/', forms);
app.route('/', adPlatforms);
app.route('/', staff);
app.route('/', capabilities);
app.route('/', images);
app.route('/', setup);
app.route('/', autoReplies);
app.route('/', adminAuth);
app.route('/', trafficPools);
app.route('/', booking);
app.route('/', events);
app.route('/', accountSettings);
app.route('/', meetCallback);
app.route('/', messageTemplates);
app.route('/', dedupPreview);
app.route('/', profileRefresh);
app.route('/', richMenuGroups);
app.route('/', push);

// Phase 5 (upgrade flow) — public build metadata endpoint. Mounted under
// /admin/ but intentionally unauthenticated: the dashboard fetches /admin/version
// before login to render the upgrade banner, and the returned hashes are
// derivable from the deployed bundle. /admin/update/* (Task 18) layers
// ADMIN_API_KEY middleware on subpaths.
app.route('/admin', adminVersion);
// Phase 5 Task 18 — self-update endpoints guarded by x-admin-api-key.
// authMiddleware skips non-/api/ paths so this router owns its own auth gate.
app.route('/admin/update', adminUpdate);

// Self-hosted QR code proxy — prevents leaking ref tokens to third-party services
app.get('/api/qr', async (c) => {
  const data = c.req.query('data');
  if (!data) return c.text('Missing data param', 400);
  const size = c.req.query('size') || '240x240';
  const upstream = `https://api.qrserver.com/v1/create-qr-code/?size=${encodeURIComponent(size)}&data=${encodeURIComponent(data)}`;
  const res = await fetch(upstream);
  if (!res.ok) return c.text('QR generation failed', 502);
  return new Response(res.body, {
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'image/png',
      'Cache-Control': 'public, max-age=86400',
    },
  });
});

// Short link: /r/:ref → universal landing page with LINE open button
// Supports query params: ?form=FORM_ID (auto-push form after friend add)
// Mobile: single CTA → LIFF URL (Universal Link) / Android intent. In-app browsers
// (Android WebView, iOS without Safari in UA) get extra escape buttons (TB-1826).
// Desktop: QR code encodes LIFF URL.
// Stuck users opt into /r/:ref/help for Safari escape instructions.
app.get('/r/:ref', async (c) => {
  const ref = c.req.param('ref');
  recordServerHop(c, 'gate_hit', ref);
  const formId = c.req.query('form') || '';

  // Resolve LIFF URL — priority:
  //   1. entry_route.pool_id (if ref maps to a referral link)
  //   2. URL query ?pool=
  //   3. 'main' fallback
  let liffUrl = c.env.LIFF_URL;
  let pool: Awaited<ReturnType<typeof getTrafficPoolBySlug>> | null = null;

  // 1. entry_route lookup. getTrafficPoolById (unlike getTrafficPoolBySlug)
  // does not filter on is_active, so we ignore disabled pools explicitly to
  // honor the operator's pause action.
  //
  // NOTE: we intentionally do NOT record a ref_tracking row here. The
  // /auth/callback + /api/liff/link path already writes a tracking row when
  // OAuth/LIFF completes, and writing a second landing-page row would
  // double-count every successful click in getEntryRouteFunnel. Landing-page
  // drop-off (clicks that never reach OAuth) is therefore not visible in the
  // funnel; that limitation is intentional pending a dedicated click table.
  const route = await getEntryRouteByRefCode(c.env.DB, ref);
  if (route?.pool_id) {
    const candidate = await getTrafficPoolById(c.env.DB, route.pool_id);
    if (candidate?.is_active) pool = candidate;
  }

  // 1b. affiliate_links fallback (ASP). Only when the ref is NOT a known
  // entry_route: entry_routes owns the ref namespace, so an existing route
  // (even one whose pool is paused) keeps its behavior unchanged. An affiliate
  // ref resolves its LINE account directly (no pool) and lands on that
  // account's LIFF. is_active=0 links still redirect (spec §8) — pausing an
  // affiliate link only stops NEW attribution, never breaks existing links.
  // The click is counted here (the landing page hit), and `ref` still rides
  // through to LIFF state below so the existing ref_tracking flow attributes
  // the eventual friend-add via /auth/callback + /api/liff/link.
  let affiliateResolved = false;
  if (!route) {
    const affiliateLink = await getAffiliateLinkByRefCode(c.env.DB, ref);
    if (affiliateLink) {
      await incrementAffiliateLinkClick(c.env.DB, ref);
      affiliateResolved = true;
      if (affiliateLink.line_account_id) {
        const account = await getLineAccountById(c.env.DB, affiliateLink.line_account_id);
        if (account?.liff_id) liffUrl = `https://liff.line.me/${account.liff_id}`;
      }
      // line_account_id === null → keep the default LIFF_URL (既定アカウント).
    }
  }

  // 2 / 3. fallback to URL query or 'main'. Skipped for affiliate refs, whose
  // account is already resolved above; falling through to the 'main' pool would
  // override the affiliate's chosen account.
  if (!pool && !affiliateResolved) {
    const poolSlug = c.req.query('pool') || 'main';
    pool = await getTrafficPoolBySlug(c.env.DB, poolSlug);
  }

  if (pool) {
    const account = await getRandomPoolAccount(c.env.DB, pool.id);
    if (account) {
      if (account.liff_id) liffUrl = `https://liff.line.me/${account.liff_id}`;
    } else {
      const allAccounts = await getPoolAccounts(c.env.DB, pool.id);
      if (allAccounts.length === 0) {
        if (pool.liff_id) liffUrl = `https://liff.line.me/${pool.liff_id}`;
      }
    }
  }

  // Build LIFF URL with params (direct link for Universal Link)
  const liffIdMatch = liffUrl.match(/liff\.line\.me\/([0-9]+-[A-Za-z0-9]+)/);
  const liffParams = new URLSearchParams();
  if (liffIdMatch) liffParams.set('liffId', liffIdMatch[1]);
  if (ref) liffParams.set('ref', ref);
  if (formId) liffParams.set('form', formId);
  // 広告クリックID・UTM・LPセッションIDをLIFF URLへ引き継ぐ。
  // /auth/line(モバイル)は全クエリをここへ転送してくるが、以前はこの再構築で
  // 落ちていたため、モバイル友だち追加の ref_tracking にクリックIDが入らず
  // オフラインCVが発火しなかった。
  for (const k of ['gclid', 'gbraid', 'wbraid', 'yclid', 'fbclid', 'twclid', 'ttclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'sid']) {
    const v = c.req.query(k);
    if (v) liffParams.set(k, v);
  }
  // sid 無し（note 等の外部リンクからの初訪問）でも gate_view を残し、友だち追加の
  // ref_tracking.lp_session_id と繋がるよう、ここで sid を発行して LIFF にも渡す。
  const gateSid = c.req.query('sid') ? '' : crypto.randomUUID();
  if (gateSid) liffParams.set('sid', gateSid);
  const beaconEndpoint = `${c.env.WORKER_PUBLIC_URL ?? 'https://line-harness-prod.furimuato.workers.dev'}/api/lp-beacon`;
  const gate = c.req.query('gate');
  if (gate) liffParams.set('gate', gate);
  const xh = c.req.query('xh');
  if (xh) liffParams.set('xh', xh);
  const ig = c.req.query('ig');
  if (ig) liffParams.set('ig', ig);
  const iga = c.req.query('iga');
  if (iga) liffParams.set('iga', iga);
  const igan = c.req.query('igan');
  if (igan) liffParams.set('igan', igan);
  // LIFF in-app navigation passthrough — OpenChat strips raw liff.line.me
  // URLs, so we accept `page` / `id` here and forward them to the resolved
  // LIFF target. Limited to pages whose client initializer enforces the
  // friend-add gate (initSalonBooking, initEventBooking); page=book/form
  // would bypass that gate and bypass ref-based attribution, so they are
  // intentionally excluded until those initializers are unified.
  const PAGE_PASSTHROUGH_ALLOWED = new Set(['salon-book', 'event', 'event-me']);
  const page = c.req.query('page');
  if (page && PAGE_PASSTHROUGH_ALLOWED.has(page)) liffParams.set('page', page);
  const id = c.req.query('id');
  if (id) liffParams.set('id', id);
  const liffTarget = liffParams.toString() ? `${liffUrl}?${liffParams.toString()}` : liffUrl;

  // Help link carries the *resolved* liff target as `t=` so the help page
  // displays the exact URL the user should paste into a real browser. Without
  // this, pooled refs would re-roll the random pool account on each /r/:ref
  // visit and the help-page paste URL could end up at a different LINE
  // account than the one originally chosen for this user.
  const helpUrl = `/r/${encodeURIComponent(ref)}/help?t=${encodeURIComponent(liffTarget)}`;

  const ua = (c.req.header('user-agent') || '').toLowerCase();
  const isMobile = /iphone|ipad|android|mobile/.test(ua);
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const isAndroid = /android/.test(ua);

  if (isMobile) {
    // OS-aware mobile UI. Per-browser detection (X / IG / FB) intentionally avoided —
    // we only branch on iOS vs Android because the recovery primitives differ:
    //   iOS: long-press the link → iOS context menu shows "LINEで開く" even inside
    //        WKWebView in-app browsers that block tap-driven Universal Links.
    //   Android: intent:// URL launches LINE directly via Android's intent system,
    //        which works even when in-app browsers swallow https links.
    // The same liff.line.me URL still drives Universal Link on the iOS button —
    // long-press is a recovery hint, not a replacement.

    // Build Android intent URL — strips the https:// prefix and appends the intent
    // metadata so Chrome / in-app browsers hand off to the LINE app package.
    // L-Step uses the same shape: jp.naver.line.android with browsable category.
    // S.browser_fallback_url makes Chrome fall back to plain HTTPS when LINE
    // isn't installed or the WebView refuses the intent, so Android users
    // never hit a dead end (they at least land on liff.line.me web).
    const liffPath = liffTarget.replace(/^https:\/\//, '');
    const intentFallback = encodeURIComponent(liffTarget);
    const androidIntent = `intent://${liffPath}#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;package=jp.naver.line.android;S.browser_fallback_url=${intentFallback};end`;
    // TB-1826: アプリ内ブラウザだけ出し分ける（TB-1819 案1）。
    //   Android WebView（UA に "; wv)"）は intent:// を中止して画面が止まるので、
    //   liff.line.me の普通のリンクを主ボタンにし、Chrome で開く・URL コピーを並べる。
    //   iPhone アプリ内（UA に Safari が無い）は Universal Link が効かないことがあるので、
    //   長押しの案内と Safari で開く（URL コピー）を最初から大きく出す。
    // それ以外（Android Chrome・iPhone Safari 等）は今までどおり。
    const isAndroidWebView = isAndroid && /; wv\)/.test(ua);
    const isIOSInApp = isIOS && !/safari/.test(ua);
    const variant = isAndroidWebView ? 'android_wv' : isIOSInApp ? 'ios_inapp' : isAndroid ? 'android' : isIOS ? 'ios' : 'mobile';
    const buttonHref = isAndroid && !isAndroidWebView ? androidIntent : liffTarget;
    const buttonKind = buttonHref === androidIntent ? 'intent' : 'liff';
    const chromeIntent = `intent://${liffPath}#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;package=com.android.chrome;end`;
    const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const copyUrl = escapeAttr(liffTarget);
    // iOS shows long-press hint; Android relies on intent URL alone (long-press
    // on Android opens "Open with…" which is noisier than the intent route).
    const longPressHint = isIOS && !isIOSInApp
      ? '<p class="hint">※開かない場合はボタンを<strong>長押し</strong>して「LINEで開く」を選択</p>'
      : '';
    const inAppGuide = isIOSInApp
      ? '<div class="guide">このアプリの中では<br>LINE が開かないことがあります。<br>下の緑のボタンを<strong>長押し</strong>して<br>「LINEで開く」を選んでください</div>'
      : '';
    const extraButtons = isAndroidWebView
      ? `<a href="${chromeIntent}" class="btn-sub" data-gate="chrome">Chrome で開く</a>
<button type="button" class="btn-sub copy-btn" data-gate="copy" data-url="${copyUrl}">URLをコピー</button>
<p class="hint">コピーしたURLを Chrome のアドレスバーに貼り付けて開いてください</p>`
      : isIOSInApp
        ? `<button type="button" class="btn-sub copy-btn" data-gate="copy" data-url="${copyUrl}">URLをコピーして Safari で開く</button>
<p class="hint">Safari を開き、アドレスバーに貼り付けて開いてください</p>`
        : '';

    return c.html(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINE で開く</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hiragino Sans','Helvetica Neue',system-ui,sans-serif;background:#f5f7f5;display:flex;justify-content:center;align-items:center;min-height:100vh}
.card{background:#fff;border-radius:20px;box-shadow:0 2px 20px rgba(0,0,0,0.06);text-align:center;max-width:360px;width:90%;padding:40px 28px 32px;border:1px solid rgba(0,0,0,0.04)}
.line-icon{width:48px;height:48px;margin:0 auto 20px}
.line-icon svg{width:48px;height:48px}
.msg{font-size:15px;color:#444;font-weight:500;margin-bottom:28px;line-height:1.6}
.btn{display:block;width:100%;padding:16px;border:none;border-radius:12px;font-size:16px;font-weight:700;text-decoration:none;text-align:center;color:#fff;background:#06C755;box-shadow:0 2px 12px rgba(6,199,85,0.2);transition:all .15s}
.btn:active{transform:scale(0.98);opacity:.9}
.hint{font-size:11px;color:#888;margin-top:10px;line-height:1.6}
.hint strong{color:#06C755;font-weight:700}
.help{font-size:12px;color:#999;margin-top:18px;line-height:1.5}
.help a{color:#999;text-decoration:underline}
.guide{font-size:14px;color:#333;background:#f0faf4;border:1px solid #bfe9cf;border-radius:12px;padding:14px 12px;margin-bottom:16px;line-height:1.7}
.guide strong{color:#06C755;font-weight:700}
.btn-sub{display:block;width:100%;padding:14px;margin-top:12px;border:1.5px solid #06C755;border-radius:12px;font-size:15px;font-weight:700;text-decoration:none;text-align:center;color:#06C755;background:#fff;cursor:pointer;font-family:inherit;transition:all .15s}
.btn-sub:active{transform:scale(0.98);opacity:.9}
.btn-sub.copied{color:#fff;background:#999;border-color:#999}
</style>
</head>
<body>
<div class="card">
<div class="line-icon">
<svg viewBox="0 0 48 48" fill="none"><rect width="48" height="48" rx="12" fill="#06C755"/><path d="M24 12C17.37 12 12 16.58 12 22.2c0 3.54 2.35 6.65 5.86 8.47-.2.74-.76 2.75-.87 3.17-.14.55.2.54.42.39.18-.12 2.84-1.88 4-2.65.84.13 1.7.22 2.59.22 6.63 0 12-4.58 12-10.2S30.63 12 24 12z" fill="#fff"/></svg>
</div>
<p class="msg">友達追加して始める</p>
${inAppGuide}
<a href="${buttonHref}" class="btn" data-gate="${buttonKind}">LINEで開く</a>
${longPressHint}
${extraButtons}
<p class="help">うまく開けない方は <a href="${helpUrl}">こちら</a></p>
</div>
<script>
(function(){
  var btns=document.querySelectorAll('.copy-btn');
  function copied(btn,ok){
    var label=btn.textContent;
    btn.textContent=ok?'コピーしました':'下の「こちら」からURLをコピー';
    btn.classList.add('copied');
    setTimeout(function(){ btn.textContent=label; btn.classList.remove('copied'); },2500);
  }
  function execCopy(text){
    try{
      var ta=document.createElement('textarea');
      ta.value=text; ta.style.position='fixed'; ta.style.opacity='0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      var ok=document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    }catch(e){ return false; }
  }
  for(var i=0;i<btns.length;i++){
    btns[i].addEventListener('click',function(){
      var btn=this, url=btn.getAttribute('data-url');
      if(navigator.clipboard&&navigator.clipboard.writeText){
        navigator.clipboard.writeText(url).then(function(){ copied(btn,true); },function(){ copied(btn,execCopy(url)); });
      }else{ copied(btn,execCopy(url)); }
    });
  }
})();
(function(){
  // 中継ページ(/r/:ref)の計測。LPから引き継いだ sid で lp_events に繋ぐ。
  // gate_view=表示（detail=mobile:<端末の種類>）/ gate_open=ボタンを押した（detail=mobile:<端末の種類>:<data-gate>）。
  // 端末の種類: android_wv / ios_inapp / android / ios。ボタン: intent / liff / chrome / copy（TB-1826）。
  var V='${variant}';
  try{
    var p=new URLSearchParams(location.search);
    var sid=p.get('sid');
    if(!sid){ try{ sid=localStorage.getItem('fa_lp_sid'); }catch(e){} }
    if(!sid) sid='${gateSid}';
    if(!sid) return;
    var EP='${beaconEndpoint}';
    var mob=/iphone|ipad|android|mobile/i.test(navigator.userAgent);
    function send(type,detail){
      try{
        var b=JSON.stringify({sid:sid,page:location.pathname,events:[{type:type,detail:detail}],
          hasClickId:!!(p.get('gclid')||p.get('gbraid')||p.get('wbraid')||p.get('fbclid')||p.get('twclid')||p.get('ttclid')),
          utmCampaign:p.get('utm_campaign'),utmContent:p.get('utm_content'),
          mobile:mob,referrer:document.referrer||null});
        if(navigator.sendBeacon){navigator.sendBeacon(EP,b);}else{var x=new XMLHttpRequest();x.open('POST',EP,true);x.send(b);}
      }catch(e){}
    }
    send('gate_view', 'mobile:'+V);
    document.addEventListener('click',function(ev){
      var el=ev.target;
      while(el&&el!==document){
        if(el.getAttribute&&el.getAttribute('data-gate')){ send('gate_open', 'mobile:'+V+':'+el.getAttribute('data-gate')); break; }
        el=el.parentNode;
      }
    },true);
  }catch(e){}
})();
</script>
</body>
</html>`);
  }

  // PC: show QR code page — QR encodes LIFF URL directly
  // TB-3475: QR の下に「このパソコンで LINE にログイン」（/auth/oauth）を置く。QR はそのまま
  const pcLoginHref = buildPcLoginHref(c.env.WORKER_PUBLIC_URL, { ...c.req.query(), ref }, c.req.query('sid') || gateSid);
  return c.html(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINE で開く</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hiragino Sans','Helvetica Neue',system-ui,sans-serif;background:#f5f7f5;display:flex;justify-content:center;align-items:center;min-height:100vh}
.card{background:#fff;border-radius:20px;box-shadow:0 2px 20px rgba(0,0,0,0.06);text-align:center;max-width:480px;width:90%;padding:48px;border:1px solid rgba(0,0,0,0.04)}
.line-icon{width:48px;height:48px;margin:0 auto 20px}
.line-icon svg{width:48px;height:48px}
.msg{font-size:15px;color:#444;font-weight:500;margin-bottom:32px;line-height:1.6}
.qr{background:#f9f9f9;border-radius:16px;padding:24px;display:inline-block;margin-bottom:24px;border:1px solid rgba(0,0,0,0.04)}
.qr img{display:block;width:240px;height:240px}
.hint{font-size:13px;color:#999;line-height:1.6}
.footer{font-size:11px;color:#bbb;margin-top:24px;line-height:1.5}
${PC_LOGIN_CSS}
</style>
</head>
<body>
<div class="card">
<div class="line-icon">
<svg viewBox="0 0 48 48" fill="none"><rect width="48" height="48" rx="12" fill="#06C755"/><path d="M24 12C17.37 12 12 16.58 12 22.2c0 3.54 2.35 6.65 5.86 8.47-.2.74-.76 2.75-.87 3.17-.14.55.2.54.42.39.18-.12 2.84-1.88 4-2.65.84.13 1.7.22 2.59.22 6.63 0 12-4.58 12-10.2S30.63 12 24 12z" fill="#fff"/></svg>
</div>
<p class="msg">スマートフォンで QR コードを読み取ってください</p>
<div class="qr">
<img src="${c.env.WORKER_PUBLIC_URL ?? ''}/api/qr?size=240x240&data=${encodeURIComponent(liffTarget)}" alt="QR Code">
</div>
<p class="hint">LINE アプリのカメラまたは<br>スマートフォンのカメラで読み取れます</p>
${pcLoginBlockHtml(pcLoginHref)}
<p class="footer">友だち追加で全機能を無料体験できます</p>
</div>
<script>
(function(){
  // 中継ページ(/r/:ref)の計測。LPから引き継いだ sid で lp_events に繋ぐ。
  // gate_view=表示 / gate_open=「LINEで開く」クリック。CTA→LINE認証の離脱切り分け用。
  try{
    var p=new URLSearchParams(location.search);
    var sid=p.get('sid');
    if(!sid){ try{ sid=localStorage.getItem('fa_lp_sid'); }catch(e){} }
    if(!sid) sid='${gateSid}';
    if(!sid) return;
    var EP='${beaconEndpoint}';
    var mob=/iphone|ipad|android|mobile/i.test(navigator.userAgent);
    function send(type,detail){
      try{
        var b=JSON.stringify({sid:sid,page:location.pathname,events:[{type:type,detail:detail}],
          hasClickId:!!(p.get('gclid')||p.get('gbraid')||p.get('wbraid')||p.get('fbclid')||p.get('twclid')||p.get('ttclid')),
          utmCampaign:p.get('utm_campaign'),utmContent:p.get('utm_content'),
          mobile:mob,referrer:document.referrer||null});
        if(navigator.sendBeacon){navigator.sendBeacon(EP,b);}else{var x=new XMLHttpRequest();x.open('POST',EP,true);x.send(b);}
      }catch(e){}
    }
    send('gate_view', 'pc');
    document.addEventListener('click',function(ev){
      var el=ev.target;
      while(el&&el!==document){
        if(el.getAttribute&&el.getAttribute('data-gate')){ send('gate_open', 'pc:'+el.getAttribute('data-gate')); break; }
        el=el.parentNode;
      }
    },true);
  }catch(e){}
})();
</script>
</body>
</html>`);
});

// /r/:ref/help — opt-in recovery page when "LINEで開く" didn't launch the app.
// Method 1 (long-press) is iOS's escape hatch — works inside X / IG / FB
// in-app browsers because iOS's context menu is system-level UI floating
// above the WKWebView, so it surfaces "LINEで開く" even when tap-driven
// Universal Links are blocked. This is the L-Step approach.
// Method 2 (URL copy → external browser) is the universal fallback.
// No LINE-Login-web fallback exposed — friction kills conversion.
app.get('/r/:ref/help', (c) => {
  const ref = c.req.param('ref');
  const reqUrl = new URL(c.req.url);
  // Prefer the resolved liff target passed by /r/:ref via ?t= so pooled refs
  // do not re-roll on retry. Fall back to the short /r/:ref URL only when
  // ?t= is missing (e.g. direct navigation to /help without coming from /r/).
  // Reject anything that is not an https://liff.line.me/* URL — never trust
  // user-supplied open redirects.
  const tParam = c.req.query('t') || '';
  let displayUrl: string;
  if (tParam && /^https:\/\/liff\.line\.me\//.test(tParam)) {
    displayUrl = tParam;
  } else {
    // Strip ?t= if it sneaks in unvalidated, but keep other query params
    // (form, gate, xh, ig, pool) for the /r/:ref re-entry.
    const safeParams = new URLSearchParams(reqUrl.search);
    safeParams.delete('t');
    const qs = safeParams.toString();
    displayUrl = `${reqUrl.origin}/r/${encodeURIComponent(ref)}${qs ? '?' + qs : ''}`;
  }
  // Escape URL for safe embedding in HTML attributes and a visible <code>-style block.
  const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const urlForHtml = escapeHtml(displayUrl);

  const ua = (c.req.header('user-agent') || '').toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const isAndroid = /android/.test(ua);
  const browserName = isIOS ? 'Safari' : isAndroid ? 'Chrome' : 'ブラウザ（iPhoneは Safari／Androidは Chrome）';

  // Long-press recovery is iOS-only. On Android the intent:// URL on the
  // main page already handles the equivalent recovery without help-page UI.
  const longPressBlock = isIOS ? `<div class="method">
<div class="method-num">1</div>
<div class="method-body">
<div class="method-title">長押しで開く（最も簡単）</div>
<div class="method-desc">前のページに戻り、緑の「LINEで開く」ボタンを<strong>長押し</strong>。表示されたメニューから「<strong>LINEで開く</strong>」を選択してください。</div>
</div>
</div>` : '';
  const copyMethodNum = isIOS ? '2' : '1';

  return c.html(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINEを開く方法</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hiragino Sans','Helvetica Neue',system-ui,sans-serif;background:#f5f7f5;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:16px}
.card{background:#fff;border-radius:20px;box-shadow:0 2px 20px rgba(0,0,0,0.06);max-width:400px;width:100%;padding:28px 24px;border:1px solid rgba(0,0,0,0.04)}
.title{font-size:17px;color:#333;font-weight:700;margin-bottom:20px;text-align:center;line-height:1.5}
.method{display:flex;gap:12px;margin-bottom:20px;align-items:flex-start}
.method-num{flex-shrink:0;width:28px;height:28px;border-radius:50%;background:#06C755;color:#fff;font-weight:700;font-size:14px;display:flex;align-items:center;justify-content:center;margin-top:1px}
.method-body{flex:1}
.method-title{font-size:14px;font-weight:700;color:#333;margin-bottom:6px}
.method-desc{font-size:13px;color:#666;line-height:1.7}
.method-desc strong{color:#06C755;font-weight:700}
.copy-section{background:#f9f9f9;border-radius:12px;padding:16px;margin-top:8px}
.url-box{background:#fff;border:1px solid #e5e7e5;border-radius:8px;padding:10px 12px;margin-bottom:10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:#333;word-break:break-all;line-height:1.5;user-select:all;-webkit-user-select:all}
.copy-btn{display:block;width:100%;padding:12px;border:none;border-radius:10px;font-size:13px;font-weight:600;text-align:center;color:#fff;background:#06C755;cursor:pointer;margin-bottom:10px;transition:all .15s;font-family:inherit}
.copy-btn:active{transform:scale(0.98);opacity:.9}
.copy-btn.copied{background:#999}
.copy-hint{font-size:11px;color:#aaa;text-align:center;margin-bottom:8px;line-height:1.5}
.steps{font-size:12px;color:#666;line-height:1.8;padding-left:18px;margin-top:6px}
.steps li::marker{color:#06C755;font-weight:700}
</style>
</head>
<body>
<div class="card">
<p class="title">LINEを開く方法</p>
${longPressBlock}
<div class="method">
<div class="method-num">${copyMethodNum}</div>
<div class="method-body">
<div class="method-title">${browserName}で開く</div>
<div class="method-desc">URLをコピーして${browserName}のアドレスバーに貼り付け</div>
<div class="copy-section">
<div class="url-box" id="urlBox">${urlForHtml}</div>
<button class="copy-btn" id="copyBtn" type="button" data-url="${urlForHtml}">URLをコピー</button>
<p class="copy-hint">うまくコピーできない場合は上のURLを長押しで選択</p>
<ol class="steps">
<li>ホームに戻る</li>
<li>${browserName}を開く</li>
<li>アドレスバーに貼り付け</li>
<li>「LINEで開く」をタップ</li>
</ol>
</div>
</div>
</div>
</div>
<script>
(function(){
  var btn = document.getElementById('copyBtn');
  var url = btn.getAttribute('data-url');
  function showCopied(){
    btn.textContent = '✓ コピーしました';
    btn.classList.add('copied');
    setTimeout(function(){
      btn.textContent = 'URLをコピー';
      btn.classList.remove('copied');
    }, 2000);
  }
  function showFailed(){
    btn.textContent = '上のURLを長押しでコピー';
    btn.classList.add('copied');
    setTimeout(function(){
      btn.textContent = 'URLをコピー';
      btn.classList.remove('copied');
    }, 3000);
  }
  function execFallback(text){
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }
  btn.addEventListener('click', function(){
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(showCopied, function(){
        if (execFallback(url)) { showCopied(); } else { showFailed(); }
      });
    } else if (execFallback(url)) {
      showCopied();
    } else {
      showFailed();
    }
  });
})();
</script>
</body>
</html>`);
});

// /o — `/r/:ref` の ref 解決・追跡を一切行わない明示 liffId 版の open page。
// admin UI が OpenChat / IG DM 等で `liff.line.me` を弾かれるチャネル向けに
// 配布するラップ URL のためのルート。`/r/main` を使うと (a) traffic_pool の
// ランダム pool account に再解決されて選択中アカウントから外れる、
// (b) `ref=main` として ref_tracking / friends.ref_code に書き込まれて
// attribution を汚染する、という 2 つの問題があるため別ルートに分けている。
// 仕様:
// - クエリ: liffId (必須, `<digits>-<id>` 形式) / page / id
// - page は `/r/:ref` と同じ allowlist (salon-book / event / event-me)
// - mobile UA は「LINEで開く」ボタン、desktop は QR を返す (`/r/:ref` 同等)
app.get('/o', async (c) => {
  if (isLinkPreviewBot(c.req.header('user-agent') || '')) {
    return c.html(await buildOgForLiffPath(c.env.DB, new URL(c.req.url)));
  }

  const liffId = c.req.query('liffId') || '';
  if (!/^[0-9]+-[A-Za-z0-9]+$/.test(liffId)) {
    return c.text('Invalid liffId', 400);
  }

  const liffParams = new URLSearchParams();
  liffParams.set('liffId', liffId);
  const PAGE_PASSTHROUGH_ALLOWED = new Set(['salon-book', 'event', 'event-me']);
  const page = c.req.query('page');
  if (page && PAGE_PASSTHROUGH_ALLOWED.has(page)) liffParams.set('page', page);
  const id = c.req.query('id');
  if (id) liffParams.set('id', id);
  const liffTarget = `https://liff.line.me/${liffId}?${liffParams.toString()}`;

  const ua = (c.req.header('user-agent') || '').toLowerCase();
  const isMobile = /iphone|ipad|android|mobile/.test(ua);
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const isAndroid = /android/.test(ua);

  if (isMobile) {
    const liffPath = liffTarget.replace(/^https:\/\//, '');
    const intentFallback = encodeURIComponent(liffTarget);
    const androidIntent = `intent://${liffPath}#Intent;scheme=https;action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;package=jp.naver.line.android;S.browser_fallback_url=${intentFallback};end`;
    const buttonHref = isAndroid ? androidIntent : liffTarget;
    const longPressHint = isIOS
      ? '<p class="hint">※開かない場合はボタンを<strong>長押し</strong>して「LINEで開く」を選択</p>'
      : '';
    return c.html(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINE で開く</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hiragino Sans','Helvetica Neue',system-ui,sans-serif;background:#f5f7f5;display:flex;justify-content:center;align-items:center;min-height:100vh}
.card{background:#fff;border-radius:20px;box-shadow:0 2px 20px rgba(0,0,0,0.06);text-align:center;max-width:360px;width:90%;padding:40px 28px 32px;border:1px solid rgba(0,0,0,0.04)}
.line-icon{width:48px;height:48px;margin:0 auto 20px}
.line-icon svg{width:48px;height:48px}
.msg{font-size:15px;color:#444;font-weight:500;margin-bottom:28px;line-height:1.6}
.btn{display:block;width:100%;padding:16px;border:none;border-radius:12px;font-size:16px;font-weight:700;text-decoration:none;text-align:center;color:#fff;background:#06C755;box-shadow:0 2px 12px rgba(6,199,85,0.2);transition:all .15s}
.btn:active{transform:scale(0.98);opacity:.9}
.hint{font-size:11px;color:#888;margin-top:10px;line-height:1.6}
.hint strong{color:#06C755;font-weight:700}
</style>
</head>
<body>
<div class="card">
<div class="line-icon">
<svg viewBox="0 0 48 48" fill="none"><rect width="48" height="48" rx="12" fill="#06C755"/><path d="M24 12C17.37 12 12 16.58 12 22.2c0 3.54 2.35 6.65 5.86 8.47-.2.74-.76 2.75-.87 3.17-.14.55.2.54.42.39.18-.12 2.84-1.88 4-2.65.84.13 1.7.22 2.59.22 6.63 0 12-4.58 12-10.2S30.63 12 24 12z" fill="#fff"/></svg>
</div>
<p class="msg">LINE で開く</p>
<a href="${buttonHref}" class="btn">LINEで開く</a>
${longPressHint}
</div>
</body>
</html>`);
  }

  return c.html(`<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINE で開く</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Hiragino Sans','Helvetica Neue',system-ui,sans-serif;background:#f5f7f5;display:flex;justify-content:center;align-items:center;min-height:100vh}
.card{background:#fff;border-radius:20px;box-shadow:0 2px 20px rgba(0,0,0,0.06);text-align:center;max-width:480px;width:90%;padding:48px;border:1px solid rgba(0,0,0,0.04)}
.line-icon{width:48px;height:48px;margin:0 auto 20px}
.line-icon svg{width:48px;height:48px}
.msg{font-size:15px;color:#444;font-weight:500;margin-bottom:32px;line-height:1.6}
.qr{background:#f9f9f9;border-radius:16px;padding:24px;display:inline-block;margin-bottom:24px;border:1px solid rgba(0,0,0,0.04)}
.qr img{display:block;width:240px;height:240px}
.hint{font-size:13px;color:#999;line-height:1.6}
</style>
</head>
<body>
<div class="card">
<div class="line-icon">
<svg viewBox="0 0 48 48" fill="none"><rect width="48" height="48" rx="12" fill="#06C755"/><path d="M24 12C17.37 12 12 16.58 12 22.2c0 3.54 2.35 6.65 5.86 8.47-.2.74-.76 2.75-.87 3.17-.14.55.2.54.42.39.18-.12 2.84-1.88 4-2.65.84.13 1.7.22 2.59.22 6.63 0 12-4.58 12-10.2S30.63 12 24 12z" fill="#fff"/></svg>
</div>
<p class="msg">スマートフォンで QR コードを読み取ってください</p>
<div class="qr">
<img src="${c.env.WORKER_PUBLIC_URL ?? ''}/api/qr?size=240x240&data=${encodeURIComponent(liffTarget)}" alt="QR Code">
</div>
<p class="hint">LINE アプリのカメラまたは<br>スマートフォンのカメラで読み取れます</p>
</div>
</body>
</html>`);
});

// Convenience redirect for /book path
app.get('/book', (c) => c.redirect('/?page=book'));

// URL（パス or クエリ）からイベント/フォーム等のレコードを引いて OGP HTML を組み立てる。
// LIFF アプリの共有 URL は実際には `https://liff.line.me/<LIFF_ID>/?page=event&id=<id>`
// 形式で、Worker に届くときは pathname が `/`、クエリに `page` `id` `liffId` が乗る。
// 旧形式の `/events/:id` パスも残しているのでパスマッチも合わせて見る。
async function buildOgForLiffPath(db: D1Database, url: URL): Promise<string> {
  const pathname = url.pathname;
  const liffIdFromQuery = url.searchParams.get('liffId');
  const pageFromQuery = url.searchParams.get('page');
  const idFromQuery = url.searchParams.get('id');
  const absoluteUrl = url.toString();

  const lookupAccountByLiff = async (liffId: string | null): Promise<any> => {
    if (!liffId) return null;
    return db
      .prepare(`SELECT * FROM line_accounts WHERE liff_id = ?`)
      .bind(liffId)
      .first<any>();
  };
  const lookupAccountById = async (id: string | null): Promise<any> => {
    if (!id) return null;
    return db.prepare(`SELECT * FROM line_accounts WHERE id = ?`).bind(id).first<any>();
  };

  // event: パス `/events/:id` または クエリ `?page=event&id=`
  let eventId: string | null = null;
  const eventPathMatch = pathname.match(/^\/events\/([^/]+)(?:\/(?:confirm|done))?\/?$/);
  if (eventPathMatch) eventId = eventPathMatch[1];
  else if (pageFromQuery === 'event' && idFromQuery) eventId = idFromQuery;

  if (eventId) {
    // liffId クエリでアカウントが特定できる場合は /api/liff/events/:id と
    // 同じ可視性条件（deleted_at IS NULL, is_published=1, target アカウント所属）
    // で event を取得する。未公開・削除済みのイベント情報を bot プレビューに
    // 漏らさない。liffId が無いか不一致なら、最低限の公開条件のみ適用。
    let event: any = null;
    let account: any = null;

    if (liffIdFromQuery) {
      account = await lookupAccountByLiff(liffIdFromQuery);
      if (account) {
        event = await db
          .prepare(
            `SELECT * FROM events
              WHERE id = ? AND deleted_at IS NULL AND is_published = 1 AND (
                (target_type = 'single' AND line_account_id = ?)
                OR (target_type = 'multi-account-dedup'
                    AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
              )`,
          )
          .bind(eventId, account.id, account.id)
          .first<any>();
      }
    }

    if (!event && !liffIdFromQuery) {
      // liffId 指定が URL に無い場合（旧 /events/:id パス等）のみ、event 単独
      // lookup と event 所属 account からの branding を許可する。
      //
      // liffId 指定があるのに strict query が空ということは「URL の liffId
      // アカウントに属さない event」なので、ここで event 単独 lookup に落とすと
      // 他アカの event 詳細・branding が bot プレビューに漏れる。event=null の
      // まま外側のアカウントデフォルト OG（liffId 由来 account）にフォールバック
      // させて漏洩を防ぐ。
      account = null;
      event = await db
        .prepare(
          `SELECT * FROM events WHERE id = ? AND deleted_at IS NULL AND is_published = 1`,
        )
        .bind(eventId)
        .first<any>();
      if (event && event.target_type === 'single' && event.line_account_id) {
        // multi-account-dedup のときは line_account_id が sentinel なので
        // branding に使わない（og:site_name は 'LINE' フォールバック）。
        account = await lookupAccountById(event.line_account_id);
      }
    }

    if (event) {
      const og = resolveOgForEvent(event, account, absoluteUrl);
      return buildOgHtml(og);
    }
  }

  // form: クエリ `?page=form&id=`
  if (pageFromQuery === 'form' && idFromQuery) {
    const form = await db
      .prepare(`SELECT * FROM forms WHERE id = ?`)
      .bind(idFromQuery)
      .first<any>();
    if (form) {
      const account = await lookupAccountByLiff(liffIdFromQuery);
      const og = resolveOgForForm(form, account, absoluteUrl);
      return buildOgHtml(og);
    }
  }

  // フォールバック: アカウントデフォルトのみ
  const account = await lookupAccountByLiff(liffIdFromQuery);
  const og = resolveOgForAccount(account, absoluteUrl);
  return buildOgHtml(og);
}

// 404 fallback — API paths return JSON 404, everything else serves from static assets (LIFF/admin)
export async function notFoundHandler(
  c: import('hono').Context<Env>,
): Promise<Response> {
  const url = new URL(c.req.url);
  const path = url.pathname;
  if (path.startsWith('/api/') || path === '/webhook' || path === '/docs' || path === '/openapi.json') {
    return c.json({ success: false, error: 'Not found' }, 404);
  }

  // Bot UA (LINE/X/Facebook 等のリンクプレビュー) → OGP HTML を返す
  const ua = c.req.header('user-agent') || '';
  if (isLinkPreviewBot(ua)) {
    const html = await buildOgForLiffPath(c.env.DB, url);
    return c.html(html);
  }

  // Serve static assets (admin dashboard, LIFF pages).
  // ASSETS binding is missing when wrangler runs without a built `dist/client`
  // (fresh clone, vitest, or a deploy where the assets directive was stripped).
  // Without this guard every GET / surfaces as
  // "TypeError: Cannot read properties of undefined (reading 'fetch')".
  if (!c.env.ASSETS || typeof c.env.ASSETS.fetch !== 'function') {
    return c.json({ success: false, error: 'Not found' }, 404);
  }
  return c.env.ASSETS.fetch(c.req.raw);
}
app.notFound(notFoundHandler);

// Scheduled handler for cron triggers — runs for all active LINE accounts
async function scheduled(
  event: ScheduledEvent,
  env: Env['Bindings'],
  ctx: ExecutionContext,
): Promise<void> {
  setFirebaseAuthToken(env.FIREBASE_DB_SECRET);
  // FurimAuto: 毎時0分のセグメント判定・シナリオ切替は syncSegments（D1 算出）が担う。
  // 旧 GAS sendStepMessages の POST は段階2.5（Capsec #250）で廃止

  // アンバサダー紹介URLの再試行（毎回）: 友だち追加時の processReferral が、被紹介者の
  // GASマスター登録(CF eventFollow)より先に走って保留になったケースを catch-up で成立させる。
  // タイミング非依存で確実に紹介成立させるための機構（冪等・silent）。
  if (env.FURIM_AMBASSADOR_OFFER_ID) {
    ctx.waitUntil(
      import('./furim/keyword-actions.js')
        .then(({ retryPendingAmbassadorReferrals }) => retryPendingAmbassadorReferrals(env, env.DB))
        .catch((err) => console.error('[cron] ambassador referral retry error:', err)),
    );
  }

  // 広告CVのcatch-up再送（毎回・冪等）: follow webhook の CV送信が ref_tracking
  // 書き込みとのサブ秒レースでスキップされた分を回収する（2026-08-18監査で実害確認）。
  ctx.waitUntil(
    import('./services/ad-conversion.js')
      .then(({ retryMissedAdConversions }) => retryMissedAdConversions(env.DB))
      .catch((err) => console.error('[cron] ad-conversion retry error:', err)),
  );

  // LIFF ID 取り違え検知: 案内先(env.LIFF_URL)とフロントに焼かれたIDの突き合わせ。
  // 比較のみで外部通信は無いので毎tick走らせ、通知だけ毎時15分に絞る
  // （2026-08-18の事故は丸2日誰も気づけなかった）
  ctx.waitUntil(
    import('./services/liff-health.js')
      .then(({ checkLiffIdConsistency }) =>
        checkLiffIdConsistency(env.DB, env, { notify: isJstMinuteWindow(event.scheduledTime, 15) }),
      )
      .catch((err) => console.error('[cron] liff-health error:', err)),
  );

  // Get all active accounts from DB
  const dbAccounts = await getLineAccounts(env.DB);

  // Build LineClient map for insight fetching (keyed by account id)
  const lineClients = new Map<string, LineClient>();
  for (const account of dbAccounts) {
    if (account.is_active) {
      lineClients.set(account.id, new LineClient(account.channel_access_token));
    }
  }
  const defaultLineClient = new LineClient(env.LINE_CHANNEL_ACCESS_TOKEN);

  // 配信系は1回だけ実行（内部でfriendのline_account_idから正しいlineClientを動的解決）
  // 以前はアカウントごとにループしていたが、アカウントフィルタなしのDBクエリで
  // 全アカウントの配信が各ループで重複実行されていたバグを修正
  // Phase 1: 復旧処理 (batch_offset=-1 → 0 にする軽量な UPDATE のみ) を queue 処理より
  // 先に await 完了させる。これで stalled/stuck から復旧した配信が同じ cron tick の
  // processQueuedBroadcasts に拾われ、復旧レイテンシが 1 tick 縮む。recover は inline 送信を
  // 含まない高速処理なので、先に await しても他ジョブを starve させない。
  const { recoverStalledBroadcasts, recoverStuckDeliveries } = await import('@line-crm/db');
  await Promise.allSettled([
    recoverStalledBroadcasts(env.DB),
    recoverStuckDeliveries(env.DB),
  ]);

  // Booking / event-booking リマインドは時刻厳守 + 軽量 (数件/tick、上限100件) なので、
  // 重い配信・insight ジョブより先に実行する。以前は最後に置かれていたため、
  // 手前のジョブが invocation を止めると数時間分のリマインドが未送信のまま
  // starts_at を過ぎ、「開始後は送らない」ガードで永久 pending になる事故が
  // 発生した (2026-06-01 / 2026-06-15、計 10 件送り漏れ)。
  // token refresh はリマインドより先に済ませる (失効直後トークンでの 401 送信を防ぐ。
  // 旧順序では refresh が先だった invariant の維持)。
  try {
    await refreshLineAccessTokens(env.DB);
  } catch (e) {
    console.error('token refresh error:', e);
  }

  try {
    const result = await processDueReminders(env.DB, {
      now: new Date(),
      sender: sendBookingNotification,
      reminderHoursBefore: DEFAULT_ACCOUNT_SETTINGS.reminder_hours_before,
    });
    if (result.sent + result.failed > 0) {
      console.log(`[booking-reminders] sent=${result.sent} failed=${result.failed}`);
    }
  } catch (e) {
    console.error('booking-reminders error:', e);
  }

  try {
    const result = await processDueEventReminders(env.DB, {
      now: new Date(),
      sender: sendEventBookingNotification,
    });
    if (result.sent + result.failed > 0) {
      console.log(`[event-booking-reminders] sent=${result.sent} failed=${result.failed}`);
    }
  } catch (e) {
    console.error('event-booking-reminders error:', e);
  }

  // Phase 2: 配信系と定期ジョブを並列実行する。processScheduledBroadcasts は tag/all の
  // inline 送信を含み時間がかかり得るため、queue 処理と並列にして互いを block しない
  // (barrier 化すると長い scheduled 送信が queue 処理を待たせる)。scheduled dedup は
  // status='sending', batch_offset=0 に enqueue され、同 tick もしくは次 tick (最大5分、
  // 5分 cron の粒度内) で processQueuedBroadcasts に拾われて分割送信される。
  const jobs = [];
  jobs.push(
    processStepDeliveries(env.DB, defaultLineClient, env.WORKER_URL),
    processScheduledBroadcasts(env.DB, defaultLineClient, env.WORKER_URL),
    processReminderDeliveries(env.DB, defaultLineClient),
    processKaisetsuDeliveries(env.DB, env.LINE_CHANNEL_ACCESS_TOKEN, { syncTrials: true }), // furim: 試用終盤クロージング配信（対象は D1 から）
    syncSegments(env.DB), // furim: 毎時セグメント同期（D1 算出・内部で毎時:00ゲート・旧GASトリガーの置き換え）
    processPendingCouponNotifications(env.DB, env), // furim: クーポン付与のLINE通知 (3分猶予後)
  );
  jobs.push(processQueuedBroadcasts(env.DB, defaultLineClient, env.WORKER_URL));
  jobs.push(checkAccountHealth(env.DB));
  // pendingのまま滞留したstripe_eventsの再処理（052/054のdurable設計の消費側。
  // 未配線のままpendingが永久放置される事故が2026-08-01〜05に8件発生した対策）
  jobs.push(sweepPendingStripeEvents(env.DB, env));
  // プラン変更（PB-…）の未反映検知: LINE でコード送信済みなのに 30分経っても used_at が無い、
  // または used なのに Stripe に反映が無いものを1回だけ通知する（Capsec #240）
  jobs.push(watchPlanChangeIntents(env.DB, defaultLineClient, env));
  // 日次ヘルス巡回そのものが止まっていないか（Capsec #292）。巡回は Mac の launchd で動くので、
  // 見張りは Worker 側に置く（Mac が落ちても鳴るように）。3/24/48 時間で 1 通ずつ
  jobs.push(
    import('./furim/patrol-watch.js')
      .then(({ watchPatrolHeartbeat }) => watchPatrolHeartbeat(env.DB, defaultLineClient))
      .catch((err) => console.error('[cron] patrol-watch error:', err)),
  );
  // 週1セミナーの日程アンケート（Capsec #331 → TB-821）。土曜 9:00 JST に翌日曜からの週ぶんを有料/未課金の2種で送る。
  // 曜日・時刻の判定と二重送信の枠取りは sendSeminarSurvey の中で行う（日曜 9:00 にはもう送らない）
  jobs.push(
    import('./furim/seminar.js')
      .then(({ sendSeminarSurvey }) => sendSeminarSurvey(env.DB, defaultLineClient, env, { nowMs: event.scheduledTime }))
      .then(async (r) => {
        if (r.sent || r.reason === 'quota' || r.reason === 'noSlots') console.log('[cron] seminar survey', JSON.stringify(r));
        // 送信量が確かめられない・足りないときは送らずにくろさんへ1行（仕様: weekly-seminar-funnel.md）
        if (!r.sent && r.reason === 'quota') {
          const { notifyStaff } = await import('./furim/staff-notify.js');
          await notifyStaff(env.DB, defaultLineClient, env, { title: 'セミナーのアンケートを送れませんでした', body: `LINE の送信量を確認できませんでした（${r.note ?? ''}）。プランの確認をお願いします。` }, 'furim/seminar');
        }
      })
      .catch((err) => console.error('[cron] seminar survey error:', err)),
  );
  // 同・日曜 17:00 の集計と、日程アンケートに答えた人だけへの告知＋聞きたい内容アンケート（TB-821）
  jobs.push(
    import('./furim/seminar.js')
      .then(async ({ announceSeminar, countNoFitVotes }) => {
        const r = await announceSeminar(env.DB, defaultLineClient, env, { nowMs: event.scheduledTime });
        if (r.sent) {
          const noFit = await countNoFitVotes(env.DB, r.weekId);
          const { notifyStaff } = await import('./furim/staff-notify.js');
          const lines = r.chosen.map((c, i) => `${i + 1}. ${c.starts_at.slice(0, 16)} … ${c.votes} 票`).join('\n');
          await notifyStaff(env.DB, defaultLineClient, env, { title: `今週のセミナー日程が決まりました（${r.weekId}）`, body: `${lines}\n「どれも合わない」${noFit} 人。回答者 ${r.recipients} 人のうち ${r.delivered} 人へ告知と内容アンケートを送りました。` }, 'furim/seminar');
        } else if (r.reason === 'noVotes' || r.reason === 'noStreamUrl') {
          // 5 分ごとに鳴らさないよう :00 の tick だけ通知する
          if (isJstMinuteWindow(event.scheduledTime, 0)) {
            const { notifyStaff } = await import('./furim/staff-notify.js');
            const body = r.reason === 'noVotes' ? `${r.note ?? ''}。今週は開催なしとして、告知は送っていません。` : '配信 URL（YouTube の /live）が未登録のため告知を送れません。';
            await notifyStaff(env.DB, defaultLineClient, env, { title: `セミナーの告知を送れませんでした（${r.weekId}）`, body }, 'furim/seminar');
          }
        }
      })
      .catch((err) => console.error('[cron] seminar announce error:', err)),
  );
  jobs.push(
    import('./furim/seminar.js')
      .then(({ remindSeminarSlots }) => remindSeminarSlots(env.DB, defaultLineClient, env, { nowMs: event.scheduledTime }))
      .then(async (r) => {
        if (r.reminded.length > 0) console.log('[cron] seminar url', JSON.stringify(r));
        const short = r.reminded.filter((x) => x.quotaNote);
        if (short.length > 0) {
          const { notifyStaff } = await import('./furim/staff-notify.js');
          const body = short.map((x) => `${x.slotId}: 投票者 ${x.recipients} 人だけに送り、残り ${x.others} 人には送っていません（${x.quotaNote}）`).join('\n');
          await notifyStaff(env.DB, defaultLineClient, env, { title: '生配信の URL を全員には送れませんでした', body }, 'furim/seminar');
        }
      })
      .catch((err) => console.error('[cron] seminar url error:', err)),
  );
  // 同・各枠の開始 1 時間前に、聞きたい内容アンケートの集計（票数＋その他の本文）をくろさんへ（TB-821）
  jobs.push(
    import('./furim/seminar.js')
      .then(({ collectSeminarTopicReports }) => collectSeminarTopicReports(env.DB, { nowMs: event.scheduledTime }))
      .then(async (r) => {
        if (r.reported.length === 0) return;
        const { notifyStaff } = await import('./furim/staff-notify.js');
        for (const x of r.reported) {
          await notifyStaff(env.DB, defaultLineClient, env, { title: '生配信の聞きたい内容（集計）', body: x.text.split('\n').slice(0, 3).join(' / '), lineText: x.text }, 'furim/seminar');
        }
      })
      .catch((err) => console.error('[cron] seminar topic report error:', err)),
  );
  // 更新 7 日前の全機能開放と案内 3 通（TB-1009）。FURIM_RENEWAL_UNLOCK=on の環境だけ動く
  if (event.cron !== '0 */6 * * *') {
    jobs.push(
      import('./furim/renewal-unlock.js')
        .then(({ runRenewalUnlock }) => runRenewalUnlock(env.DB, defaultLineClient, env.FURIM_EXT_CACHE, env, { nowMs: event.scheduledTime }))
        .then((r) => { if (r.granted.length || r.sent.length || r.rejected.length) console.log('[cron] renewal-unlock', JSON.stringify(r)); })
        .catch((err) => console.error('[cron] renewal-unlock error:', err)),
    );
  }

  // お試しが終わった翌日 19:00 に理由を 1 問だけ聞く（TB-6004）。furim_trial_end_survey.enabled が 1 のときだけ動く
  jobs.push(
    import('./furim/trial-end-reason.js')
      .then(({ sendTrialEndQuestions }) => sendTrialEndQuestions(env.DB, defaultLineClient, event.scheduledTime))
      .then((r) => { if (r.sent || r.rejected || r.failed) console.log('[cron] trial-end-reason', JSON.stringify(r)); })
      .catch((err) => console.error('[cron] trial-end-reason error:', err)),
  );

  // 1 対 1 の 30 分の前日の知らせ（TB-6407）。誘いは processStepDeliveries の中で送る
  jobs.push(
    import('./furim/talk.js')
      .then(({ sendTalkReminders, talkPageUrl }) => sendTalkReminders(env.DB, defaultLineClient, talkPageUrl(env.LIFF_URL), event.scheduledTime))
      .then((sent) => { if (sent) console.log('[cron] talk reminders', sent); })
      .catch((err) => console.error('[cron] talk reminder error:', err)),
  );

  await Promise.allSettled(jobs);

  // Fetch broadcast insights (runs daily, self-throttled)
  try {
    await processInsightFetch(env.DB, lineClients, defaultLineClient);
  } catch (e) {
    console.error('Insight fetch error:', e);
  }

  // Booking expirer — runs only on the 6h cron tick.
  if (event.cron === '0 */6 * * *') {
    try {
      const result = await runExpirer(env.DB, {
        now: new Date(),
        sender: sendBookingNotification,
      });
      console.log(
        `[booking-expirer] expired=${result.expired} idempotency_purged=${result.idempotencyPurged}`,
      );
    } catch (e) {
      console.error('booking-expirer error:', e);
    }
  }

  // プロフィール画像 URL の 404 化スイープ — 6h cron tick。
  if (event.cron === '0 */6 * * *') {
    try {
      const { sweepStalePictureUrls } = await import('./routes/profile-refresh.js');
      const result = await sweepStalePictureUrls(env.DB, env);
      console.log(
        `[profile-sweep] checked=${result.checked} stale=${result.stale} updated=${result.updated} notFound=${result.notFound} otherErrors=${result.otherErrors}`,
      );
    } catch (e) {
      console.error('profile-sweep error:', e);
    }
  }

  // Event-booking expirer — 6h cron tick.
  if (event.cron === '0 */6 * * *') {
    try {
      const result = await runEventBookingExpirer(env.DB, { now: new Date() });
      console.log(
        `[event-booking-expirer] expired=${result.expired} idempotency_purged=${result.idempotencyPurged}`,
      );
    } catch (e) {
      console.error('event-booking-expirer error:', e);
    }
  }

  // Cross-account duplicate detection — disabled.
  // The cron used to materialize duplicates into the tag system but the 1k-subrequest
  // budget can't drain a 1k+ candidate backlog, and a live SELECT against
  // friends.picture_url / display_name / status_message gives the same answer
  // on demand. Replacement: a /api/duplicates endpoint plus a dashboard view
  // (planned alongside the multi-provider UI work). Keeping the service file
  // (apps/worker/src/services/duplicate-detect.ts) and the existing
  // `重複:` tag rows untouched until that replacement lands.
}

export default {
  fetch: app.fetch,
  scheduled,
};
// redeploy trigger
