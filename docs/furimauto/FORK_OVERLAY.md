# FORK_OVERLAY — FurimAuto がフォーク元の既存ファイルに入れている改変レジストリ

**これは「今この瞬間の状態(state)」。upstream をマージ/取り込みする前に必ず読む。**
ここに挙がっているファイルは upstream(Shudesu/line-harness-oss) にも存在し、FurimAuto が独自フックを注入しているため **マージでコンフリクトしやすい**。各行の「再適用方針」に従って手当てする。

- フォーク隔離の原則: 独自ロジックは `apps/worker/src/furim/` ・ `apps/web/src/components/furim/` に閉じ込め、共有ファイルへの注入は「数行 + furim/側の関数呼び出し」に留める。
- 新規ファイル（`apps/worker/src/furim/`・`apps/web/src/components/furim/`・`docs/furimauto/`・`scripts/seed-*` 等）は upstream に無いので **コンフリクトしない**。本レジストリは「共有ファイル」だけを扱う。
- マージ手順は `scripts/merge-upstream.sh` を使う（このファイルを自動表示する）。
- 履歴・載せ替え経緯は `docs/furimauto/upstream-rebase-reapply-analysis.md`（2026-06-11 時点の分析）を参照。本ファイルはその state 版で、常に最新に保つ。

---

## 共有ファイル改変レジストリ

> 形式: `- <path> — <注入内容> | 再適用方針`
> （`scripts/merge-upstream.sh` はこの `- ` 行からパスを抽出してコンフリクト判定に使う）

### worker
- apps/worker/src/index.ts — cron に `watchPlanChangeIntents`（furim/plan-change-watch.ts・2026-09-13 #240）。furim/messages/entry-routes/furim-coupons/furim-chats の import & `app.route` 追加。`processKaisetsuDeliveries`・`processPendingCouponNotifications`（クーポン付与LINE通知）を cron に。毎時0分 GAS `sendStepMessages`（セグメント判定の心臓）。GAS 関連の cron（ping・再実行キュー・シート差分検知・シート取り込み・GAS 認可ヘルス）は TB-940 で撤去。Env Bindings に FIREBASE_DATABASE_URL / STRIPE_SECRET_KEY / GEMINI_API_KEY / GITHUB_PAT / RICHMENU_* 追加 | upstream index.ts に同フックを再注入。理想は furim/mount.ts に集約し1〜2行で差し込む
- apps/worker/src/routes/webhook.ts — 【プラン変更】の dispatch は `runHandlerSafely` で包む（2026-09-13 #240）。follow/unfollow で `fireEvent`。メッセージ振り分け（【ボタン】【キーワード】・リッチメニュー切替・AIチャット・Furimanクーポン・解説見た）。handler は全て furim/ 側。WebhookEnv 型。チャットを未読にしない判定（リッチメニュー・autoKeywords・配信時間コマンド）は furim/bot-routed-message.ts の定数を使う（2026-09-17 #295）。テキスト受信の振り分けは `normalizeBotCommand` で表記ゆれ（接頭辞なし・空白・かぎ括弧）をそろえた文で行い、messages_log には受け取ったままの文を残す（2026-09-17 #298）。キーコードリセットの振り分けは `isKeycodeResetRequest`（30 字以下・バグ報告のひな形を除く）。runHandlerSafely は失敗を `recordBotHandlerError` で furim_ext_errors に残す（#300） | upstream の follow/message ハンドラに furim handler 呼び出しを再注入
- apps/worker/src/services/unanswered-inbox.ts — 未対応の判定で、webhook が bot に回す入力（リッチメニュー・ボタン・キーワード・プラン変更/申し込み等。furim/bot-routed-message.ts の `isBotRoutedIncoming`）を人の返事待ちから外す。ただし返信するはずの押下は、60 秒以内に bot の送信記録（source IS NULL・失敗の案内を除く）があるときだけ外す（`isBotHandledIncoming`・`BOT_OUTGOINGS_SQL` を Promise.all に 1 本追加・2026-09-17 #300）。チャット画面の「未対応のみ」・/api/inbox・トップの未返信警告が同じ関数なので件数は揃う | 2 行を再注入。upstream が判定を変えたら furim 側の条件が効いているか unanswered-inbox.test.ts の #295 ブロックで確認
- apps/worker/src/services/ad-conversion.ts — `sendAdConversions` の先頭で、検証用アカウント（furim/segments.ts の `TEST_LINE_IDS`）なら送信しない（import 1 行＋数行・2026-09-17 #301。あじゃぱーの実機テストが Google 広告の成果として送られたため）。Google 送信は本文の組み立て（`buildGoogleConversionEvent`）と送信を分け、照合用の項目だけを許可リストで取り出して（`googleConversionRecord`）`request_body` に残す（#305。個人情報は保存しない） | 数行と 2 関数を再注入
- apps/worker/src/services/event-bus.ts — 独自アクション: call_gas / call_gas_post / call_gas_get / send_messages / create_stripe_customer / add_tag_by_name / remove_tag_by_name / complete_active_scenarios / code_managed。call_gas 系は TB-940 で何もしない case に（本番データに残っているため case は残す）。ActionEnv で env を action へ | upstream の executeAction switch に独自 case を追加
- apps/worker/src/routes/stripe.ts — gasGet(LINE_ID↔Stripe_ID 変換)・updateIntroductionCoupon。stripe_invoice_paid / stripe_payment_failed / stripe_subscription_deleted / stripe_ticket_purchased / cv_fire で fireEvent | upstream stripe.ts の各イベント処理に GAS連携＋fireEvent を再注入
- apps/worker/src/middleware/auth.ts — `/liff` を auth 除外に追加（upstream は `/setup` 除外。両方残す） | 1行再適用
- apps/worker/src/services/step-delivery.ts — `buildMessage` に video 分岐を追加（ステップ配信に解説動画を含むため。upstreamは text/image/flex のみ）。DB側は migration 047_scenario_steps_allow_video.sql で `scenario_steps.message_type` CHECK に 'video' を追加 | video case を再適用。schema.sql は無改変、video許可は 047 migration が担う
- apps/worker/src/routes/webhook.ts / services/event-bus.ts / services/step-delivery.ts / services/broadcast.ts / services/segment-query.ts / services/dedup-broadcast.ts / services/unanswered-inbox.ts — 「対応しない」タグの友だちを無視する（TB-2236・2026-10-25）。webhook は受信を messages_log に書いた直後に `isIgnoredFriend` で return（text・非 text・postback・follow の fireEvent 前）。`fireEvent` 先頭・ステップ配信の is_following 判定に同じ確認。セグメントの SQL・複数アカウント配信の 2 本・未返信の CANDIDATES_SQL に `notIgnoredSql()`、タグ配信の 2 か所は `getIgnoredFriendIds` で除く。中身は furim/ignored-friend.ts | 各 1〜3 行を再注入。テストは furim/ignored-friend.test.ts・routes/webhook-ignored.test.ts

### db / shared
- packages/db/src/scenarios.ts — getScenarioByName / completeFriendActiveScenarios を追記（upstream は getScenarioById / completeFriendScenario）。**呼び出し側(furim/)を upstream API に寄せる方針なので、ここは将来削除候補** | upstream採用。乖離が出たら furim/ 側を upstream API に合わせる
- packages/db/src/friends.ts — UpsertFriendInput に `createdAt`（顧客import時の登録日引き継ぎ）。INSERT で `input.createdAt ?? now` | upstream friends.ts に再適用
- packages/db/src/index.ts — `export * from './messages'` ・ `export * from './furim'`（移植した独自db関数のexport） | export 2行を再追加
- packages/shared/src/types.ts — AutomationEventType に `closing_daily`（旧 kaisetsu_daily。試用終盤クロージング配信イベント） | 型に再追加

### web
- apps/web/src/components/app-shell.tsx — upstream の `UpdateBanner`(改造検知) を furim の `UpstreamUpdateBanner`(フォーク元更新通知のみ) に差し替え（import + タグの2行） | upstream UpdateBanner は無改変で残す。差し替え2行を再適用
- apps/web/src/components/layout/sidebar.tsx — メインセクションに `/tags`「タグ管理」項目を1行追加（FurimAuto独自ページ）。加えて2026-07-16: upstream の `/notifications`「未対応」メニュー項目を**削除**し、バッジを「個別チャット(/chats)」に移設＝意味を「未対応(messages_log計算)」→「未読(chats.status='unread')」に変更。カウント取得を `api.inbox.unanswered.count()`→`api.furimChats.unreadCount()` に差し替え、ポーリング 5分→60秒。2026-10-08 TB-1189: メインセクションの「ダッシュボード」の次に `/monthly`「月次ダッシュボード」を1行追加 | メニュー配列の /tags・/monthly 各1行再追加＋/notifications 削除＋バッジの href='/chats'・unreadCount 化を再適用。upstream が /notifications を残す場合は本フォークでは非表示のまま
- apps/web/next.config.ts — `typescript.ignoreBuildErrors:true` ・ `eslint.ignoreDuringBuilds:true`（upstream管理UIの型strict起因のビルド停止を回避する暫定） | 暫定措置。upstream側の型が直れば外す
- apps/web/src/app/page.tsx — 管理画面トップを全面差し替え（Capsec #282 段階2 / #285・2026-09-16）。upstream の 6 枚のカードとデモバナーと Claude 用プロンプトは全部消し、D1 だけを読む区画（異常・友だち追加と流入別・自動化の日別件数と人数（#296・2026-09-17 追加）・月次課金実績・広告費と実CPA・解約・試用中）に作り替えた。中身がフォーク元と完全に別物なので upstream の変更は取り込まない（ours 固定） | 衝突したら常に ours を採用する（`git checkout --ours apps/web/src/app/page.tsx`）。upstream 側に必要な変更があるかは git diff で読んでから個別に入れる
- apps/web/src/app/chats/page.tsx — モバイルUX一式（2026-07-14〜: タイトル削除・全画面固定・5s/15sポーリング・LINE準拠描画・入力欄・pull-to-refresh）。2026-09-17 #308: 右パネルを upstream の `FriendInfoSidebar` から `components/furim/chat-customer-panel.tsx` に差し替え（1280px 以上は 3 列目・未満はヘッダーの「顧客」ボタンで重ねて出す・Esc で閉じる）。friend-info-sidebar.tsx 自体は変えておらず未使用。upstream改修が入ると競合大 | 差分が大きいのでマージ時は git diff で当該コミット群を個別再適用
- apps/web/src/components/friends/friend-list-table.tsx — 展開パネル内に `<CouponManager>`（Stripeクーポン付与）を1ブロック追加。実体は components/friends/coupon-manager.tsx（fork独自）。2026-09-17 #308: タグの付け外しの UI（select・追加・TagBadge の×）を `components/friends/tag-editor.tsx`（fork独自・個別チャットの顧客パネルと共用）に切り出し、`<TagEditor>` 1 ブロックに置き換えた（行ごとの addingTagForFriend / selectedTagId / loading の state と handleAddTag / handleRemoveTag を削除） | import + JSX 1ブロックを再適用。upstream がタグ UI を変えたら tag-editor.tsx 側に取り込む
- apps/worker/src/routes/friends.ts — 2026-09-17 #308: `POST /api/friends/:id/tags`・`DELETE /api/friends/:id/tags/:tagId` の付け外しの前後に `friendHasTag` / `recordFriendTagAudit`（furim/person-audit.ts）を 1 行ずつ。付け外しを furim_admin_audit（table_name=friend_tags・row_id=line_user_id）に残す | import 1 行＋各ハンドラ 2 行を再適用
- apps/web/src/components/friends/friend-list-row.tsx — ボタンラベル「タグ編集」→「タグ・クーポン」（1語） | 1行再適用
- apps/web/src/lib/api.ts — `api.furimCoupons`（list/get/apply/remove）+ StripeCouponItem/FriendCouponState 型を追加。`api.furimChats.unreadCount()`（サイドバー未読バッジ用）を追加 | 各ブロック再適用
- packages/db/schema.sql — coupon_notifications テーブル追記（migration 051 と対）。migration 番号は upstream が同番号を採番する可能性あり（046-048で衝突実績） | テーブル定義を再追記

### 設定
- apps/worker/wrangler.toml — account_id(f2b335f4…)・D1(line-crm / line-crm-prod 24650d0d… / 検証中は line-crm-rebase)・[env.prod]・[vars](self-update)・nodejs_compat・[assets]・ADMIN_ORIGIN / ADMIN_ALLOW_CROSS_SITE（管理UIクロスサイトCORS+cookie） | FurimAuto値を再適用。upstream のキー追加があればマージ

---

## マージ後チェックリスト
- [ ] worker ビルド: `pnpm --filter './packages/*' run build && pnpm --filter worker run build`
- [ ] web ビルド: `NEXT_PUBLIC_API_URL=… pnpm --filter web run build`
- [ ] トップ（apps/web/src/app/page.tsx）がフォーク版のままか確認（7 区画のダッシュボード。upstream のカード群に戻っていないこと）
- [ ] 上記レジストリの各フックが残っているか grep 確認（fireEvent / furim import / 独自action case / ADMIN_ORIGIN）
- [ ] 型エラー境界（completeFriendActiveScenarios→completeFriendScenario / getScenarioByName→getScenarioById 等、reapply-analysis C節）
- [ ] `apps/web/src/components/furim/upstream-update-banner.tsx` のベースライン(APP_VERSION=package.json version)が新upstream版に追従しているか

- TB-363 (2026-09-27): `index.ts` / `routes/liff.ts` / `client/main.ts` のクリック ID 引き継ぎ、`packages/db/src/entry-routes.ts` の保存・取得、`services/ad-conversion.ts` の Google payload・ログ・catch-up に gbraid / wbraid を追加。Google は gclid > gbraid > wbraid の 1 個のみ。migration 086 と合わせて保持する。

- TB-367 (2026-09-27): `services/ad-conversion.ts` の Google builder に friendId/eventName を渡し、決定的な transactionId を送信・request_body 許可リストへ追加。braid/gclid 共通で保持する。

- TB-1801 (2026-10-18): `services/ad-conversion.ts` の `sendAdConversions` で、`line_friend_add` だけはクリック ID の記録を `pickFriendAddClickRef`（友だち作成から 10 分以内に記録されたもの）で選ぶ。既存の友だちが後から広告を押しても友だち追加の CV にしない。upstream の `getRefTrackingWithClickIds`（最新の 1 件）はそれ以外のイベントで使う。friends の読み取りに created_at を足した。

- TB-1009 (2026-10-05): `index.ts` の 5 分 cron に `runRenewalUnlock`（furim/renewal-unlock.ts・更新 7 日前の全機能開放と案内 3 通）を追加。Env Bindings に FURIM_RENEWAL_UNLOCK / PLAN_BUILDER_LIFF_URL / FURIM_RENEWAL_UNLOCK_EXCLUDE_SUBS（TB-1014）。cron は FURIM_RENEWAL_UNLOCK=on の環境だけ動く。migration 089 と合わせて保持する。

- TB-1727 (2026-10-16): `index.ts`（/r/:ref）/ `routes/liff.ts`（/auth/line・/auth/oauth・/auth/callback・/api/liff/link）/ `client/main.ts` のクリック ID 引き継ぎと `packages/db/src/entry-routes.ts` の保存に yclid（LINEヤフー広告）を追加。migration 091。`getRefTrackingWithClickIds` には入れない（Google/Meta の自動送信の対象外。LINEヤフーへの戻しは D1 から CSV/API で別に行う）。

- TB-5779 (2026-12-24): `routes/webhook.ts` の handleButtonAction / handleFurimAction に渡す env に FURIM_PLAN_DOWN（と FURIM_ANNUAL_PREPAY_COUPON_ID）を追加、`index.ts` の Env Bindings に FURIM_PLAN_DOWN を追加（furim/plan-down.ts・会員ページの 2 通目「料金を下げて続ける」）

- TB-6407 (2026-12-25): `index.ts` に `furimTalk` の import・`app.route` と、cron の `sendTalkReminders`（前日の知らせ）を追加。`client/main.ts` に `?page=talk`（1 対 1 の 30 分の予約・client/talk/）を追加。誘いは furim/step-swap.ts の中なので共有ファイルは変えていない。migration 099 と合わせて保持する。
