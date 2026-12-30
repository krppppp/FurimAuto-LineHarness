import type { LineClient } from '@line-crm/line-sdk';
import { jstNow } from '@line-crm/db';
import { getChatHistory, saveChatHistory } from './firebase-client.js';
import { loadHowtoText } from './howto-source.js';
import { loadFaqText } from './faq-source.js';
import { recordBotHandlerError } from './bot-routed-message.js';

/**
 * LINE の AI チャットボット（Capsec #307）。
 *
 * 2026-09-17 くろさんの方針変更:
 * - 回答はつらつら説明せず、要点だけをテキストで返す
 * - 根拠にした説明書の章の URL（アンカー付き）を別の吹き出しで返す。画像やデザインのあるページで読む方が分かりやすいため
 * - 機能ごとの解説動画の案内（旧 FUNCTION_URLS）と、「答えが見つからないとき」の長尺動画への誘導はやめる
 * - AI が出した章の id は、説明書を取得したときに作った見出し id の一覧にあるときだけ URL にする（作り話の id で飛ばないリンクを送らない）
 * - 1 問 1 答で furim_ai_chat_logs に 1 行残す（くろさん「誰がどの質問でどういった回答をしたのかを D1 で」）
 *
 * 2026-10-23（TB-2156）: Gemini の前払いクレジット切れ（402）で止まったため、補充せず Cloudflare Workers AI（無料枠）に切り替えた。
 * モデルは Gemma 4 26B。思考（reasoning）を切らないと 1 回 45 秒かかり webhook の打ち切りに間に合わないので enable_thinking=false で呼ぶ
 *
 * 2026-11-03（TB-2976）: faq.md は実行時に GitHub へ取りに行かず KV から読む（faq-source.ts）。読めなければ botHandler（faq_load）で D1 に残す。
 * 月額会員でない人には解約不要・請求なしと答えさせ、会員向けの章（MEMBER_ONLY_HOWTO_IDS）の URL は付けない
 */

export type AIChatEnv = {
  AI: { run(model: string, input: unknown): Promise<unknown> };
  FIREBASE_DATABASE_URL: string;
  /** 説明書の本文のキャッシュ・faq.md の本文・直近の使用量の記録に使う */
  FURIM_EXT_CACHE?: KVNamespace;
  /** 会話の記録（furim_ai_chat_logs）と、取得・送信の失敗の記録に使う */
  DB?: D1Database;
};

export type ChatMessage = { role: 'user' | 'model'; text: string; ts: number };

export const HOWTO_BASE_URL = 'https://furimauto.com/howto/';
const KEYCODE_RESET_TOKEN = '[キーコードリセット]';
const ANCHOR_TOKEN_RE = /\[\[howto:([^\]\s]+)\]\]/g;

export const FALLBACK_TEXT =
  'お問い合わせありがとうございます。恐れ入りますが、AIでのご案内は難しい内容のようです。\n\nリッチメニュー下部の「AIチャットボットを終了する」ボタンを押した後、「追加サポートを希望する」ボタンをタップしてご連絡ください。担当者より確認の上、返信させていただきます。';
const FALLBACK_MARKER = 'AIでのご案内は難しい内容のようです';
export const JOIN_STEPS_TEXT =
  '有料プランは次の4ステップでお申し込みいただけます。\n1. リッチメニューの「ガイド」タブ →「プラン診断」をタップ\n2. 自動返信で届くURLをタップ\n3. プランを選択して申し込み\n4. その後LINEに送られてくる決済URLからクレジットカード決済';
export const PLAN_CHANGE_STEPS_TEXT =
  'ご契約中のプランの変更・機能やサイトの追加は、次の4ステップでお手続きいただけます。\n1. リッチメニューの「ガイド」タブ →「プラン診断」をタップ\n2. 自動返信で届くURLをタップ（今のご契約内容が選ばれた状態で開きます）\n3. 変更したい内容に選び直して「この内容にプラン変更する」をタップし、確認画面の金額を見て確定\n4. LINEに「プラン変更が完了しました」が届いたら、続けて届く新しいキーコードを拡張機能に入力し直してください\n・決済URLは届きません。月額が上がる変更は、残り期間の差額（日割り）が登録済みのカードに請求され、すぐに切り替わります。下がる変更は返金なしで、次回の更新日に切り替わります（新しいキーコードは更新日に届きます）。\n・一度解約して申し込み直す必要はありません。\n・開いた画面で今のご契約内容が選ばれていない場合や、ご契約中なのに「決済ページへ進む」ボタンが届いた場合は、申し込み・決済をせずに、リッチメニュー下部の「AIチャットボットを終了する」→「追加サポートを希望する」からご連絡ください。';
// プラン診断からお申し込みまでの流れの案内画像（2 枚）。StaticHP の howto/images/ にある（TB-4107）
export const PLAN_GUIDE_IMAGE_URLS = [
  'https://furimauto.com/howto/images/planGuide1.png',
  'https://furimauto.com/howto/images/planGuide2.png',
] as const;

// 答えが「プラン診断」からの申し込み・プラン変更の案内のときだけ、案内画像を添える。
// 入会・プラン変更の定型文（JOIN_STEPS_TEXT・PLAN_CHANGE_STEPS_TEXT）はどちらも「プラン診断」を含む
export function planGuideImageMessages(answerText: string, fallback: boolean): unknown[] {
  if (fallback || !answerText.includes('プラン診断')) return [];
  return PLAN_GUIDE_IMAGE_URLS.map((url) => ({ type: 'image', originalContentUrl: url, previewImageUrl: url }));
}

const AI_ERROR_TEXT ='AIからの応答中にエラーが発生しました。少し時間をおいて、もう一度お試しください。';

/** 月額会員だけが使う章（会員情報の確認・確認ページの発行・請求先・月額プランのキャンセル）。非会員には URL を付けない（TB-2976） */
export const MEMBER_ONLY_HOWTO_IDS: ReadonlySet<string> = new Set(['billing', 'billingUrl', 'controllBillingInfo', 'planCancel']);

const NON_MEMBER_NOTE = `【このお客様の契約状況】
このお客様は有料会員（月額会員）ではありません（無料お試し中か、まだお申し込みをしていない方です）。
- 解約・退会・キャンセル・請求を止めたい趣旨のメッセージには、「有料会員ではないため、解約のお手続きは不要です。無料期間が終わっても自動で請求されることはありません。」という趣旨で答えてください。
- 資料1の「会員情報の確認」「会員情報確認ページの発行」「請求先情報確認・変更」「月額プランのキャンセル」の章と、リッチメニューの「会員情報の確認」ボタン（会員情報の確認ページ）は、このお客様のメニューに無いので案内しないでください。[[howto:…]] にもこれらの章の id は書かないでください。
----------------------------
`;

export const AI_MODEL = '@cf/google/gemma-4-26b-a4b-it';
/** webhook の処理は応答後の約 30 秒で打ち切られるため、それより前に諦めてエラーの返信と記録を残す */
const AI_DEADLINE_MS = 27_000;

type WorkersAIResult = {
  choices?: Array<{ message?: { content?: string | null } }>;
  response?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
};

async function callWorkersAI(ai: AIChatEnv['AI'], content: string): Promise<WorkersAIResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout ${AI_DEADLINE_MS}ms`)), AI_DEADLINE_MS);
  });
  try {
    return (await Promise.race([
      ai.run(AI_MODEL, {
        messages: [{ role: 'user', content }],
        max_completion_tokens: 1024,
        chat_template_kwargs: { enable_thinking: false },
      }),
      deadline,
    ])) as WorkersAIResult;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * AI に渡すプロンプト。固定の指示・説明書・faq.md を先頭（prefix）、会話履歴とお客様のメッセージを末尾（suffix）に置く。
 * systemInstruction と contents を分けると履歴が増えたときに不安定だった（2026-04-24・Gemini）ため、1 つの user メッセージにつなげて送る
 */
export function buildAIChatPrompt(input: { howtoText: string; faqText: string; history: ChatMessage[]; queryText: string; member?: boolean }): { prefix: string; suffix: string } {
  const hasHowto = Boolean(input.howtoText);
  const sources = [
    hasHowto ? `【資料1: 利用方法説明書（https://furimauto.com/howto/ の本文・最新の仕様）】\n見出しの末尾の〔id: …〕は、その章のページ内リンクの id です。\n\n${input.howtoText}` : '',
    input.faqText ? `【資料2: よくある質問（faq.md）】\n${input.faqText}` : '',
  ].filter(Boolean).join('\n\n----------------------------\n\n');

  const prefix = `あなたは、当社のサービスである、メルカリやラクマなどのフリマサイトを自動化するツールFurimAuto(フリマート)について熟知した、親切で丁寧なカスタマーサポート担当者です。
このあとに続く「サービス仕様情報」だけを根拠に、最後に書かれている「お客様からのメッセージ」に回答してください。

**資料の優先順位:**
${hasHowto ? '資料1（利用方法説明書）が最新の仕様です。資料1と資料2（よくある質問）の内容が食い違う場合は、必ず資料1を正として回答してください。資料2は、料金・キーコード・LINEの操作・症状別の対応など資料1に書かれていない内容の根拠として使ってください。' : '今回は資料2（よくある質問）だけを根拠に回答してください。'}

**回答の書き方（必ず守ってください）:**
- 1行目は必ず【AIチャットボット】とだけ書いてください。
- 2行目から、要点だけを書いてください。結論を1文で書き、補足が必要なら「・」で始まる行を最大3つまで続けます。全体で200文字以内を目安にしてください。
- 手順の細かい説明や画面の操作の一つ一つは書かないでください（説明書のページで案内します）。
- 「**」などの装飾記号や見出し記号は使わないでください（LINEではそのまま表示されてしまいます）。
- 動画の案内はしないでください。
${hasHowto ? `- 回答の根拠にした資料1の章が1つに決まる場合は、回答の最後の行に [[howto:その章のid]] を1つだけ書いてください（idは資料1の見出しの〔id: …〕に書かれているものをそのまま使い、作らないでください）。資料2だけを根拠にした場合や、該当する章が無い場合は書かないでください。
` : ''}- キーコードが認証されない、無効になる、などの趣旨の場合は、回答の最後に ${KEYCODE_RESET_TOKEN} と書いてください。
- 上の ${hasHowto ? '[[howto:…]] と ' : ''}${KEYCODE_RESET_TOKEN} 以外に、[ ] で囲んだ文字は書かないでください。

**答えられないとき:**
提供されたサービス仕様情報の中に、お客様のメッセージへの適切な回答が見つからない場合は、1行目の【AIチャットボット】のあとに、次の文だけを返してください。
${FALLBACK_TEXT}

**エラーやバグの報告のとき:**
お客様のメッセージがエラーやバグの報告のように思える場合は、要点に「リッチメニューのガイドタブから、「バグ・エラー報告」をタップして、指示に従ってご報告ください。」という案内を含めてください。

**有料プランの申し込み方法（入会方法）を聞かれたとき:**
「有料プランに入りたい」「入会方法は？」「有料プランを購入したい」「月額会員になりたい」のように有料プランへの新規の申し込み方法を聞かれた場合は、資料1の「月額プラン決済ページの発行」の章（旧手順）は使わず、上の「回答の書き方」の補足3行・手順を書かない決まりの例外として、2行目から次の4ステップをそのまま書いてください。[[howto:…]] は書かないでください。契約中のプランの変更・機能の追加はこの例外に当てはめず、次の「プランの変更・機能の追加を聞かれたとき」のとおりに答えてください。解約は資料2のとおりに答えてください。
${JOIN_STEPS_TEXT}

**プランの変更・機能の追加を聞かれたとき:**
「プランを変更したい」「機能を追加したい」「オプションを足したい」「上のプランにしたい」「今のプランにサイトを追加したい」「サブスクの内容を変えたい」「アップグレード／ダウングレードしたい」のように、契約中のプランの変更や、サイト・機能・オプションの追加・削除を聞かれた場合は、上の「回答の書き方」の補足3行・手順を書かない決まりの例外として、2行目から次の文をそのまま書いてください。[[howto:…]] は書かないでください。資料1の「会員情報の確認」「月額プランのキャンセル」の章はプランの変更には使わず、「会員情報の確認ページ（月額会員ページ）でプランを変更する」「一度解約（キャンセル）してから申し込み直す」「決済URLから決済する」とは決して書かないでください。お客様が無料期間中・まだ有料プランに入っていないと分かる場合だけは、こちらではなく上の4ステップ（新規の申し込み）を書いてください。
${PLAN_CHANGE_STEPS_TEXT}

会話履歴がある場合は、その流れを踏まえて回答してください。

==============================
サービス仕様情報:

${sources}
==============================
`;

  const historyText = input.history.length > 0
    ? '【これまでの会話履歴】\n' +
      input.history.map((msg) => {
        const time = new Date(msg.ts).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
        const role = msg.role === 'user' ? 'ユーザー' : 'AI';
        return `[${time}] ${role}: ${msg.text}`;
      }).join('\n') +
      '\n----------------------------\n'
    : '';

  const memberNote = input.member === false ? NON_MEMBER_NOTE : '';
  const suffix = `${historyText}${memberNote}お客様からのメッセージ: ${input.queryText}`;
  return { prefix, suffix };
}

/** 説明書の章の URL。全角の id（ｍCommentDelete 等）も LINE で押せるようパーセントエンコードする */
export function howtoAnchorUrl(id: string): string {
  return `${HOWTO_BASE_URL}#${encodeURIComponent(id)}`;
}

export type ParsedAIReply = {
  text: string;
  anchorId: string | null;
  anchorRejected: string | null;
  keycodeReset: boolean;
  fallback: boolean;
};

/**
 * AI の返答から、章の id とキーコードリセットの札を取り出し、本文から消す。
 * id は説明書の見出し id の一覧（validIds）にあるときだけ採用する。無ければ URL を付けず、作り話として anchorRejected に残す。
 * ほかの [ ] だけの行（「[下書き予約出品機能]」のような札）は消す
 */
export function parseAIReply(raw: string, validIds: ReadonlySet<string>): ParsedAIReply {
  let text = raw;
  const found = [...text.matchAll(ANCHOR_TOKEN_RE)].map((m) => m[1]);
  text = text.replace(ANCHOR_TOKEN_RE, '');
  const first = found[0] ?? null;
  const anchorId = first && validIds.has(first) ? first : null;
  const anchorRejected = first && !validIds.has(first) ? first : null;

  const keycodeReset = text.includes(KEYCODE_RESET_TOKEN);
  text = text.split(KEYCODE_RESET_TOKEN).join('');

  text = text
    .split('\n')
    .filter((line) => !/^\s*(\[[^\]\n]+\]\s*)+$/.test(line))
    .join('\n')
    .replace(/\*\*/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text, anchorId, anchorRejected, keycodeReset, fallback: text.includes(FALLBACK_MARKER) };
}

export type AIUsage = {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
};

const USAGE_LOG_KEY = 'furim:ai-chat:recent-usage';
const USAGE_LOG_KEEP = 30;

/** 直近の応答時間と使用量を KV に 30 件だけ残す（本番の確認用・wrangler kv key get で読める） */
async function recordUsage(kv: KVNamespace | undefined, entry: Record<string, unknown>): Promise<void> {
  console.log('[furim/ai-chat] usage', JSON.stringify(entry));
  if (!kv) return;
  try {
    const prev = JSON.parse((await kv.get(USAGE_LOG_KEY)) ?? '[]') as unknown[];
    await kv.put(USAGE_LOG_KEY, JSON.stringify([entry, ...prev].slice(0, USAGE_LOG_KEEP)));
  } catch (e) {
    console.warn('[furim/ai-chat] usage record failed:', e);
  }
}

type GeneratedReply = {
  messages: unknown[];
  answer: string;
  parsed: ParsedAIReply | null;
  howtoSource: string;
  usage: AIUsage;
  error: string | null;
};

async function generateAIResponse(queryText: string, lineUserId: string, env: AIChatEnv, startedAt: number, member: boolean | undefined): Promise<GeneratedReply> {
  const [faq, howto, history] = await Promise.all([
    loadFaqText(env.FURIM_EXT_CACHE),
    loadHowtoText(env.FURIM_EXT_CACHE, env.DB),
    getChatHistory(env.FIREBASE_DATABASE_URL, lineUserId),
  ]);
  const faqText = faq.text;
  if (faq.error) {
    console.error('[furim/ai-chat] faq.md load failed:', faq.error);
    await recordBotHandlerError(env.DB, lineUserId, 'handleAIChat', 'faq_load', new Error(faq.error));
  }

  if (!faqText && !howto.text) {
    const answer = '申し訳ありません、関連する情報が見つかりませんでした。';
    return { messages: [{ type: 'text', text: answer }], answer, parsed: null, howtoSource: howto.source, usage: {}, error: 'no sources' };
  }

  const { prefix, suffix } = buildAIChatPrompt({ howtoText: howto.text, faqText, history, queryText, member });
  let result: WorkersAIResult;
  try {
    result = await callWorkersAI(env.AI, `${prefix}\n${suffix}`);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error('[furim/ai-chat] Workers AI error:', detail);
    return { messages: [{ type: 'text', text: AI_ERROR_TEXT }], answer: AI_ERROR_TEXT, parsed: null, howtoSource: howto.source, usage: {}, error: `workers-ai: ${detail.slice(0, 200)}` };
  }

  const rawReply = result.choices?.[0]?.message?.content ?? result.response ?? '';
  const usage: AIUsage = {
    promptTokenCount: result.usage?.prompt_tokens,
    cachedContentTokenCount: result.usage?.prompt_tokens_details?.cached_tokens,
    candidatesTokenCount: result.usage?.completion_tokens,
    totalTokenCount: result.usage?.total_tokens,
  };
  if (!rawReply) {
    return { messages: [{ type: 'text', text: AI_ERROR_TEXT }], answer: AI_ERROR_TEXT, parsed: null, howtoSource: howto.source, usage, error: 'workers-ai empty reply' };
  }

  const validIds = member === false ? howto.ids.filter((id) => !MEMBER_ONLY_HOWTO_IDS.has(id)) : howto.ids;
  const parsed = parseAIReply(rawReply, new Set(validIds));

  // 履歴には、利用者に見せた本文を残す
  const now = Date.now();
  await saveChatHistory(env.FIREBASE_DATABASE_URL, lineUserId, [
    ...history,
    { role: 'user', text: queryText, ts: now },
    { role: 'model', text: parsed.text, ts: now },
  ]);

  const messages: unknown[] = [{ type: 'text', text: parsed.text }];
  if (parsed.anchorId) {
    messages.push({ type: 'text', text: `詳しい手順は説明書（画像つき）をご覧ください👇\n${howtoAnchorUrl(parsed.anchorId)}` });
  }
  if (parsed.keycodeReset) {
    messages.push({ type: 'text', text: '【キーワード】キーコードリセット' });
  }
  messages.push(...planGuideImageMessages(parsed.text, parsed.fallback));

  await recordUsage(env.FURIM_EXT_CACHE, {
    at: new Date(startedAt).toISOString(),
    latencyMs: Date.now() - startedAt,
    model: AI_MODEL,
    howto: howto.source,
    howtoChars: howto.text.length,
    howtoIds: howto.ids.length,
    faq: faq.source,
    faqChars: faqText.length,
    member: member ?? null,
    historyCount: history.length,
    anchorId: parsed.anchorId,
    anchorRejected: parsed.anchorRejected,
    fallback: parsed.fallback,
    ...usage,
  });

  return { messages, answer: parsed.text, parsed, howtoSource: howto.source, usage, error: null };
}

/** 1 問 1 答で 1 行（furim_ai_chat_logs）。受けた時点で質問だけ書き、送り終えたら回答と結果で埋める（途中で打ち切られた回は pending のまま残る） */
async function insertChatLog(db: D1Database | undefined, id: string, lineUserId: string, question: string): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare(
        `INSERT INTO furim_ai_chat_logs (id, line_user_id, question, reply_status, created_at)
         VALUES (?, ?, ?, 'pending', ?)`,
      )
      .bind(id, lineUserId, question, jstNow())
      .run();
  } catch (e) {
    console.error('[furim/ai-chat] chat log insert failed:', e);
  }
}

async function finishChatLog(
  db: D1Database | undefined,
  id: string,
  r: { answer: string; parsed: ParsedAIReply | null; latencyMs: number; replyStatus: 'replied' | 'pushed' | 'failed'; error: string | null; howtoSource: string; usage: AIUsage },
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare(
        `UPDATE furim_ai_chat_logs
         SET answer = ?, howto_anchor = ?, anchor_rejected = ?, fallback = ?, latency_ms = ?, reply_status = ?, error = ?,
             howto_source = ?, prompt_tokens = ?, cached_tokens = ?
         WHERE id = ?`,
      )
      .bind(
        r.answer,
        r.parsed?.anchorId ?? null,
        r.parsed?.anchorRejected ?? null,
        r.parsed?.fallback ? 1 : 0,
        r.latencyMs,
        r.replyStatus,
        r.error ? r.error.slice(0, 500) : null,
        r.howtoSource,
        r.usage.promptTokenCount ?? null,
        r.usage.cachedContentTokenCount ?? null,
        id,
      )
      .run();
  } catch (e) {
    console.error('[furim/ai-chat] chat log update failed:', e);
  }
}

/** AI を呼ばずに決まった文を返す。会話の続きで AI が流れを踏まえられるよう、履歴には残す */
async function fixedReply(queryText: string, answer: string, lineUserId: string, env: AIChatEnv): Promise<GeneratedReply> {
  try {
    const history = await getChatHistory(env.FIREBASE_DATABASE_URL, lineUserId);
    const now = Date.now();
    await saveChatHistory(env.FIREBASE_DATABASE_URL, lineUserId, [
      ...history,
      { role: 'user', text: queryText, ts: now },
      { role: 'model', text: answer, ts: now },
    ]);
  } catch (e) {
    console.warn('[furim/ai-chat] history save failed:', e);
  }
  return { messages: [{ type: 'text', text: answer }], answer, parsed: null, howtoSource: 'fixed', usage: {}, error: null };
}

export async function handleAIChat(
  lineClient: LineClient,
  lineUserId: string,
  replyToken: string,
  text: string,
  env: AIChatEnv,
  opts: { member?: boolean; fixedAnswer?: string } = {},
): Promise<void> {
  console.log('[furim/ai-chat] handling:', lineUserId);
  const startedAt = Date.now();
  const logId = crypto.randomUUID();
  await insertChatLog(env.DB, logId, lineUserId, text);

  const generated = opts.fixedAnswer
    ? await fixedReply(text, opts.fixedAnswer, lineUserId, env)
    : await generateAIResponse(text, lineUserId, env, startedAt, opts.member);
  const messages = generated.messages.slice(0, 5) as never[];

  // reply トークンは受信から約 1 分で失効する。失効や一時的な失敗で無返信にならないよう、reply が落ちたら push で送り直す
  let replyStatus: 'replied' | 'pushed' | 'failed' = 'replied';
  let error = generated.error;
  try {
    await lineClient.replyMessage(replyToken, messages);
  } catch (replyErr) {
    console.warn('[furim/ai-chat] reply failed, falling back to push:', replyErr);
    try {
      await lineClient.pushMessage(lineUserId, messages);
      replyStatus = 'pushed';
      error = error ?? `reply failed: ${replyErr instanceof Error ? replyErr.message : String(replyErr)}`;
    } catch (pushErr) {
      replyStatus = 'failed';
      error = `reply and push failed: ${pushErr instanceof Error ? pushErr.message : String(pushErr)}`;
      await recordBotHandlerError(env.DB, lineUserId, 'handleAIChat', 'fallback_push', pushErr);
    }
  }

  await finishChatLog(env.DB, logId, {
    answer: generated.answer,
    parsed: generated.parsed,
    latencyMs: Date.now() - startedAt,
    replyStatus,
    error,
    howtoSource: generated.howtoSource,
    usage: generated.usage,
  });
}
