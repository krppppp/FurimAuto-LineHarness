import type { LineClient } from '@line-crm/line-sdk';
import { jstNow } from '@line-crm/db';
import {
  buildItemsFromSelection,
  existingSubscriptionBlock,
  getLiveSubscriptionForLine,
  getSubDiscounts,
  includedFeatureKeys,
  loadPlanBuilderMaster,
  resolvePlanSelectionFrom,
  type PlanBuilderMaster,
} from '../routes/plan-builder.js';
import { annualCouponId } from './annual-prepay.js';
import type { FurimCustomer } from './customer-store.js';

// 「料金を下げて続ける」（TB-5779）。
// 9/24〜12/24 に解約した 30 人のうち 29 人が、解約の 60 分以内に「月額会員ページ」を押していた。
// その返信（Stripe の会員ページへの画像）はそのまま残し、2 通目に小さな案内を足す。
//   1. 月額会員ページ → 画像 ＋「料金を下げて続ける」ボタン（下げ先がある人だけ）
//   2. ボタン → 今のプランと下のプランの料金・使えなくなる機能・残る機能
//   3. プランを選ぶ → 切り替わる日と金額の確認
//   4. 「この内容で予約する」→【プラン変更】PB-XXXXXX（plan-change.ts の今ある流れ。次回更新日に切り替わる）
// 4 を押すまで Stripe には何も書かない。

export const PLAN_DOWN_OPEN_TEXT = '【ボタン】料金を下げて続ける';
export const PLAN_DOWN_PICK_PREFIX = '【ボタン】料金を下げる：';
export const PLAN_DOWN_SOURCE = 'plan-down';

const INTENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_OPTIONS = 3;
const PROD_PLAN_BUILDER_LIFF_URL = 'https://liff.line.me/1660804123-ZfTZnrBV';
const ACCENT = '#f27d0c';
const PLAN_RANK: Record<string, number> = { premium: 4, full: 3, semi: 2, basic: 1 };
const SITE_LABELS: Record<string, string> = {
  mercari: 'メルカリ',
  mercariShops: 'メルカリShops',
  rakuma: 'ラクマ',
  yahooFlea: 'ヤフフリ',
};

export type PlanDownEnv = {
  // 未設定・'off' = 止まっている（返信は今までと同じ）／ 'on' = 全員 ／ 'U…,U…' = その人だけ（実機確認用）
  FURIM_PLAN_DOWN?: string;
  STRIPE_SECRET_KEY?: string;
  PLAN_BUILDER_LIFF_URL?: string;
  FURIM_ANNUAL_PREPAY_COUPON_ID?: string;
};

export type Selection = { packages: string[]; features: string[]; multiChannelSites: string[] };
export type PlanDownOption = Selection & { label: string; total: number; lost: string[]; kept: string[] };

export function isPlanDownEnabled(env: PlanDownEnv, lineUserId: string): boolean {
  const v = (env.FURIM_PLAN_DOWN ?? '').trim();
  if (!v || v === 'off') return false;
  if (v === 'on') return true;
  return v.split(',').map((s) => s.trim()).includes(lineUserId);
}

export const yen = (n: number) => `${n.toLocaleString('ja-JP')}円`;

// ── 下げ先の計算 ──

function labelOf(master: PlanBuilderMaster, sel: Selection): string {
  const pkgs = sel.packages.map((k) => String(master.packages.find((p) => p.package_key === k)?.display_name ?? k));
  const feats = sel.features.map((k) => {
    const f = master.features.find((x) => x.feature_key === k);
    return `${SITE_LABELS[f?.site ?? ''] ? `${SITE_LABELS[f!.site]} ` : ''}${f?.display_name ?? k}`;
  });
  if (pkgs.length === 0) return feats.length === 1 ? `${feats[0]}のみ` : feats.length > 3 ? `単品 ${feats.length} 機能` : feats.join('＋');
  return [...pkgs, ...(feats.length > 2 ? [`追加 ${feats.length} 機能`] : feats)].join('＋');
}

function featureKeys(master: PlanBuilderMaster, sel: Selection): Set<string> {
  const pkgs = master.packages.filter((p) => sel.packages.includes(p.package_key));
  return new Set([...includedFeatureKeys(pkgs), ...sel.features]);
}

// チケットで使うコピー出品は、どのプランでも（解約しても）使えるので比べない
function describeFeatures(master: PlanBuilderMaster, keys: Set<string>, whole: Set<string>): string[] {
  const lines: string[] = [];
  const subs = master.features.filter((f) => f.billing_type === 'subscription');
  for (const site of [...Object.keys(SITE_LABELS), 'cross']) {
    const hit = subs.filter((f) => f.site === site && keys.has(f.feature_key));
    if (hit.length === 0) continue;
    const prefix = SITE_LABELS[site] ? `【${SITE_LABELS[site]}】` : '【在庫管理】';
    const allOfSite = subs.filter((f) => f.site === site && whole.has(f.feature_key));
    if (hit.length === allOfSite.length && hit.length >= 5) lines.push(`${prefix}今お使いの全 ${hit.length} 機能`);
    else lines.push(`${prefix}${hit.map((f) => f.display_name).join('・')}`);
  }
  return lines;
}

/** mainSite: プレミアム（全サイト入り）の人がいちばん使っているサイト。決められなければ null にし、決め打ちのプランは出さない */
export function planDownOptions(master: PlanBuilderMaster, cur: Selection, currentTotal: number, mainSite: string | null): PlanDownOption[] {
  if (cur.packages.includes('premium') && !mainSite) return [];
  const pkgOf = (k: string) => master.packages.find((p) => p.package_key === k);
  const raw: Selection[] = [];
  const add = (packages: string[], features: string[]) => raw.push({ packages, features, multiChannelSites: cur.multiChannelSites });

  cur.packages.forEach((key, i) => {
    const pkg = pkgOf(key);
    if (!pkg) return;
    const others = cur.packages.filter((_, j) => j !== i);
    const planType = String(pkg.plan_type);
    const site = planType === 'premium' ? mainSite : pkg.site;
    for (const p of master.packages) {
      if (p.site === site && (PLAN_RANK[p.plan_type] ?? 99) < (PLAN_RANK[planType] ?? 0)) add([...others, p.package_key], cur.features);
    }
    if (others.length > 0) add(others, cur.features);
  });
  if (cur.packages.length > 0 && cur.features.length > 0) add(cur.packages, []);
  // これ以上下のプランが 1 つ以下の人には、いちばん使われている「値段変更」だけの形も見せる
  if (cur.packages.length === 1 && cur.features.length === 0) {
    const pkg = pkgOf(cur.packages[0])!;
    if (pkg && ['semi', 'basic'].includes(pkg.plan_type)) {
      const cp = [...includedFeatureKeys([pkg])].find((k) => /^[a-z]+ChangePrice$/.test(k));
      if (cp) add([], [cp]);
    }
  }

  const before = featureKeys(master, cur);
  const byLabel = new Map<string, PlanDownOption>();
  for (const r of raw) {
    const features = [...r.features];
    const have = featureKeys(master, r);
    for (const k of r.features) {
      for (const need of String(master.features.find((f) => f.feature_key === k)?.requires ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!have.has(need)) { features.push(need); have.add(need); }
      }
    }
    const sel = resolvePlanSelectionFrom(master, { ...r, features });
    if (sel.total >= currentTotal) continue;
    const next: Selection = {
      packages: r.packages,
      features: sel.feats.map((f) => f.feature_key),
      multiChannelSites: sel.feats.some((f) => f.feature_key === 'AutoMultiChannel') ? cur.multiChannelSites : [],
    };
    const after = featureKeys(master, next);
    const lost = describeFeatures(master, new Set([...before].filter((k) => !after.has(k))), before);
    if (cur.packages.includes('premium') && !next.packages.includes('premium')) lost.push('毎月のコピー出品チケット 200 枚');
    const label = labelOf(master, next);
    byLabel.set(label, { ...next, label, total: sel.total, lost, kept: describeFeatures(master, new Set([...before].filter((k) => after.has(k))), new Set()) });
  }
  const all = [...byLabel.values()].sort((a, b) => b.total - a.total);
  if (all.length <= MAX_OPTIONS) return all;
  return [all[0], all[Math.floor(all.length / 2)], all[all.length - 1]];
}

/** 単品だけの契約で、外せる機能と、外したときに下がる額 */
export function removableFeatures(master: PlanBuilderMaster, cur: Selection): Array<{ name: string; off: number }> {
  if (cur.packages.length > 0 || cur.features.length < 2) return [];
  const total = resolvePlanSelectionFrom(master, cur).total;
  return cur.features.flatMap((k) => {
    const rest = cur.features.filter((x) => x !== k);
    const neededBy = rest.some((x) => String(master.features.find((f) => f.feature_key === x)?.requires ?? '').split(',').map((s) => s.trim()).includes(k));
    if (neededBy) return [];
    return [{ name: labelOf(master, { packages: [], features: [k], multiChannelSites: [] }).replace(/のみ$/, ''), off: total - resolvePlanSelectionFrom(master, { ...cur, features: rest }).total }];
  });
}

const csv = (s: string | null | undefined, sep = ',') => String(s ?? '').split(sep).map((x) => x.trim()).filter(Boolean);

function selectionFromMetadata(m: { packages?: string | null; features?: string | null; multiChannelSites?: string | null }): Selection {
  return { packages: csv(m.packages), features: csv(m.features), multiChannelSites: csv(m.multiChannelSites, '/') };
}

// ── プレミアムの人が使っているサイト ──

const USAGE_DAYS = 30;
const USAGE_TIMEOUT_MS = 1500;

/** 直近 30 日の自動化の記録で、使った日数がいちばん多いサイト（同じなら回数）。記録なし・同点・プランの無いサイト・読めないときは null */
export async function mostUsedSite(db: D1Database, lineUserId: string): Promise<string | null> {
  const since = new Date(Date.parse(jstNow()) - USAGE_DAYS * 86400000 + 9 * 3600000).toISOString().replace('Z', '+09:00');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const rows = await Promise.race([
      db
        .prepare(`SELECT service, COUNT(DISTINCT substr(created_at, 1, 10)) AS days, COUNT(*) AS runs FROM furim_execution_logs
                  WHERE line_user_id = ? AND created_at >= ? AND service IS NOT NULL GROUP BY service ORDER BY days DESC, runs DESC LIMIT 2`)
        .bind(lineUserId, since)
        .all<{ service: string; days: number; runs: number }>()
        .then((r) => r.results),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), USAGE_TIMEOUT_MS); }),
    ]);
    const [top, second] = rows;
    if (!top || (second && second.days === top.days && second.runs === top.runs)) return null;
    return Object.keys(SITE_LABELS).find((k) => SITE_LABELS[k] === top.service) ?? null;
  } catch (err) {
    console.error('[furim] plan-down usage lookup failed:', lineUserId, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── LINE に出す文 ──

const text = (t: string, extra: Record<string, unknown> = {}) => ({ type: 'text', text: t, wrap: true, size: 'sm', ...extra });
const button = (label: string, send: string, style: 'primary' | 'secondary' = 'primary') => ({
  type: 'button', style, height: 'sm', ...(style === 'primary' ? { color: ACCENT } : {}), action: { type: 'message', label, text: send },
});
const linkButton = (label: string, uri: string) => ({ type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label, uri } });
const bubble = (body: unknown[], footer: unknown[]) => ({
  type: 'bubble',
  size: 'mega',
  body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: body },
  ...(footer.length ? { footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: footer } } : {}),
});

export function planDownEntryMessage(): Record<string, unknown> {
  return {
    type: 'flex',
    altText: '料金を下げて続けることもできます',
    contents: bubble(
      [
        text('料金を下げて続けることもできます', { weight: 'bold', size: 'md' }),
        text('下のプランに替えたときの料金と、使えなくなる機能を先に確かめられます。見るだけでは何も変わりません。', { color: '#555555' }),
        text('お支払い方法の変更・解約は、上の画像から今までどおりできます。', { size: 'xs', color: '#888888' }),
      ],
      [button('料金を下げて続ける', PLAN_DOWN_OPEN_TEXT)],
    ),
  };
}

export function pickText(o: Pick<PlanDownOption, 'label' | 'total'>): string {
  return `${PLAN_DOWN_PICK_PREFIX}${o.label} ${yen(o.total)}`;
}

function priceBlock(curLabel: string, curTotal: number, label: string, total: number): unknown[] {
  return [
    text('今のプラン', { size: 'xs', color: '#888888' }),
    text(`${curLabel}　${yen(curTotal)}`, { color: '#555555' }),
    text('▼', { align: 'center', color: '#bbbbbb', size: 'xs' }),
    text(label, { weight: 'bold', size: 'md' }),
    text(`月 ${yen(total)}`, { weight: 'bold', size: 'xl', color: ACCENT }),
    text(`今より月 ${yen(curTotal - total)} 下がります`, { weight: 'bold' }),
  ];
}

function featureBlock(o: PlanDownOption): unknown[] {
  return [
    { type: 'separator', margin: 'md' },
    text('使えなくなる機能', { weight: 'bold', color: '#d64545', margin: 'md' }),
    ...(o.lost.length ? o.lost : ['ありません']).map((l) => text(l, { size: 'xs', color: '#555555' })),
    text('そのまま使える機能', { weight: 'bold', color: '#2e8b57', margin: 'md' }),
    ...(o.kept.length ? o.kept : ['ありません']).map((l) => text(l, { size: 'xs', color: '#555555' })),
  ];
}

export function planDownCompareMessage(input: { label: string; total: number; options: PlanDownOption[]; removable: Array<{ name: string; off: number }>; planBuilderUrl: string }): Record<string, unknown> {
  const taxNote = text('※税抜き表示', { size: 'xxs', color: '#888888', align: 'end' });
  const bubbles: unknown[] = input.options.map((o) =>
    bubble([...priceBlock(input.label, input.total, o.label, o.total), ...featureBlock(o), taxNote], [button('このプランを確認する', pickText(o))]),
  );
  bubbles.push(
    input.removable.length > 0
      ? bubble(
          [
            text('今のプラン', { size: 'xs', color: '#888888' }),
            text(`${input.label}　${yen(input.total)}`, { color: '#555555' }),
            text('使わない機能を外すと、その分だけ下がります', { weight: 'bold', size: 'md', margin: 'md' }),
            ...input.removable.slice(0, 10).map((r) => ({
              type: 'box', layout: 'horizontal', contents: [text(r.name, { flex: 3 }), text(`−${yen(r.off)}`, { flex: 2, align: 'end', weight: 'bold', color: ACCENT })],
            })),
            taxNote,
          ],
          [linkButton('外す機能を選ぶ', input.planBuilderUrl)],
        )
      : bubble(
          [
            text('残す機能を自分で選ぶ', { weight: 'bold', size: 'md' }),
            text('使う機能だけを 1 つから選べます。選ぶと、その場で月額が出ます。', { color: '#555555' }),
            taxNote,
          ],
          [linkButton('機能を選んで料金を見る', input.planBuilderUrl)],
        ),
  );
  return { type: 'flex', altText: '今のプランと、下げたときの違い', contents: bubbles.length === 1 ? bubbles[0] : { type: 'carousel', contents: bubbles } };
}

export function planDownConfirmMessage(input: { label: string; total: number; option: PlanDownOption; code: string; effectiveDateText: string; hasOtherCoupon: boolean; hasSchedule: boolean }): Record<string, unknown> {
  const { option: o, effectiveDateText: d } = input;
  return {
    type: 'flex',
    altText: 'プラン変更の内容をご確認ください',
    contents: bubble(
      [
        text('この内容で予約しますか？', { weight: 'bold', size: 'md' }),
        { type: 'separator', margin: 'md' },
        ...priceBlock(input.label, input.total, o.label, o.total),
        ...featureBlock(o),
        { type: 'separator', margin: 'md' },
        text(`・本日のお支払いはありません\n・${d}までは今のプランのまま使えます\n・${d}の更新から、新しいプランと料金になります\n・切り替わるとキーコードが新しくなります。LINEでお送りするので、拡張機能に入れ直してください${input.hasOtherCoupon ? '\n・ご利用中のクーポンは引き継がれます' : ''}${input.hasSchedule ? '\n・すでに予約中の変更は、この内容に置き換わります' : ''}`, { size: 'xs', margin: 'md' }),
        text('※税抜き表示', { size: 'xxs', color: '#888888', align: 'end' }),
      ],
      [
        button('この内容で予約する', `【プラン変更】${input.code}\n${o.label} ${yen(o.total)}`),
        button('ほかのプランも見る', PLAN_DOWN_OPEN_TEXT, 'secondary'),
      ],
    ),
  };
}

// ── 1. 月額会員ページの 2 通目 ──

/** 下げ先がある人にだけ返す 2 通目。D1 だけを見る（会員ページの返信を遅くしない・落とさない） */
export async function memberPagePlanDownMessage(db: D1Database, env: PlanDownEnv, lineUserId: string, customer: FurimCustomer | null): Promise<Record<string, unknown> | null> {
  if (!isPlanDownEnabled(env, lineUserId)) return null;
  const c = customer as (FurimCustomer & Record<string, unknown>) | null;
  if (!c?.subscription_id || c.subscription_source !== 'plan-builder') return null;
  const cur = selectionFromMetadata({ packages: c.packages as string, features: c.features as string, multiChannelSites: c.multi_channel_sites as string });
  if (cur.packages.length === 0 && cur.features.length === 0) return null;
  const annual = await db
    .prepare('SELECT 1 AS x FROM furim_annual_prepay WHERE subscription_id = ? AND applied_at IS NOT NULL AND discount_end_at > ? LIMIT 1')
    .bind(c.subscription_id, jstNow())
    .first();
  if (annual) return null;
  const master = await loadPlanBuilderMaster(db);
  // プレミアムは必ず下げ先がある。使っているサイトは、ボタンを押したときに調べる
  if (cur.packages.includes('premium')) return planDownEntryMessage();
  const total = resolvePlanSelectionFrom(master, cur).total;
  if (planDownOptions(master, cur, total, null).length === 0 && removableFeatures(master, cur).length === 0) return null;
  return planDownEntryMessage();
}

// ── 2・3. ボタンを押したとき ──

type StripeSub = {
  id: string;
  status: string;
  current_period_end: number;
  cancel_at?: number | null;
  cancel_at_period_end?: boolean;
  schedule?: string | null;
  metadata?: Record<string, string>;
  items: { data: Array<{ price: { id: string; unit_amount?: number | null }; quantity?: number }> };
};

export function itemsSignature(items: StripeSub['items']): string {
  return items.data.map((i) => `${i.price.id}x${i.quantity ?? 1}`).sort().join(',');
}

export async function handlePlanDownButton(db: D1Database, lineClient: LineClient, lineUserId: string, replyToken: string, incoming: string, env: PlanDownEnv): Promise<boolean> {
  const isOpen = incoming === PLAN_DOWN_OPEN_TEXT;
  if (!isOpen && !incoming.startsWith(PLAN_DOWN_PICK_PREFIX)) return false;
  const reply = (messages: unknown[]) => lineClient.replyMessage(replyToken, messages as never[]);
  const planBuilderUrl = env.PLAN_BUILDER_LIFF_URL || PROD_PLAN_BUILDER_LIFF_URL;
  if (!isPlanDownEnabled(env, lineUserId) || !env.STRIPE_SECRET_KEY) {
    await reply([{ type: 'text', text: `料金の確認とプランの変更は、こちらからできます。\n${planBuilderUrl}` }]);
    return true;
  }

  const live = await getLiveSubscriptionForLine({ STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY, DB: db }, lineUserId);
  if (!live) {
    await reply([{ type: 'text', text: 'ご契約中のプランが見つかりませんでした。' }]);
    return true;
  }
  const block = existingSubscriptionBlock(live.sub);
  if (block) {
    await reply([{ type: 'text', text: block.message }]);
    return true;
  }
  const sub = live.sub as unknown as StripeSub;
  const discounts = await getSubDiscounts(env.STRIPE_SECRET_KEY, sub.id);
  if (sub.cancel_at || sub.cancel_at_period_end || discounts.some((d) => d.couponId === annualCouponId(env))) {
    await reply([{ type: 'text', text: '現在のご契約は、この画面からは変更できません。ご希望の内容をこのLINEでお知らせください（担当者がご案内します）。' }]);
    return true;
  }

  const master = await loadPlanBuilderMaster(db);
  const cur = selectionFromMetadata(sub.metadata ?? {});
  const comboOff = discounts.filter((d) => d.couponId.startsWith('combo-')).reduce((t, d) => t + d.amountOff, 0);
  // 巡回オプションは段階料金で unit_amount が null。Stripe の品目から足すと少なく出るので、マスタの額を使う
  const total = sub.items.data.some((i) => i.price.unit_amount == null)
    ? resolvePlanSelectionFrom(master, cur).total
    : sub.items.data.reduce((t, i) => t + (i.price.unit_amount ?? 0) * (i.quantity ?? 1), 0) - comboOff;
  const label = labelOf(master, cur);
  const isPremium = cur.packages.includes('premium');
  const compare = async () => planDownCompareMessage({
    label, total, options: planDownOptions(master, cur, total, isPremium ? await mostUsedSite(db, lineUserId) : null), removable: removableFeatures(master, cur), planBuilderUrl,
  });

  if (isOpen) {
    await reply([await compare()]);
    return true;
  }
  // プレミアムは、見せたあとに「いちばん使うサイト」が入れ替わっても、押したボタンのプランを確認に出す
  const option = (isPremium ? Object.keys(SITE_LABELS) : [null])
    .flatMap((site) => planDownOptions(master, cur, total, site))
    .find((o) => pickText(o) === incoming);
  if (!option) {
    // 古いボタンを押した（プランや料金がそのあと変わった）。今の内容を出し直す
    await reply([{ type: 'text', text: 'プランか料金が変わったため、今の内容で出し直しました。' }, await compare()]);
    return true;
  }

  const code = 'PB-' + crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  buildItemsFromSelection(resolvePlanSelectionFrom(master, option)); // 価格 ID が欠けていたら、予約の前にここで止める
  await db
    .prepare('INSERT INTO plan_builder_intents (id, line_user_id, payload, created_at) VALUES (?, ?, ?, ?)')
    .bind(code, lineUserId, JSON.stringify({
      type: 'change',
      kind: 'downgrade',
      source: PLAN_DOWN_SOURCE,
      expiresAtMs: Math.min(Date.now() + INTENT_TTL_MS, sub.current_period_end * 1000),
      fromItems: itemsSignature(sub.items),
      fromTotal: total,
      subscriptionId: sub.id,
      prorationDate: Math.floor(Date.now() / 1000),
      amountDueNow: 0,
      effectiveDate: sub.current_period_end,
      packages: option.packages,
      features: option.features,
      multiChannelSites: option.multiChannelSites,
      total: option.total,
    }), jstNow())
    .run();
  const jst = new Date(sub.current_period_end * 1000 + 9 * 3600000);
  await reply([planDownConfirmMessage({
    label, total, option, code,
    effectiveDateText: `${jst.getUTCMonth() + 1}月${jst.getUTCDate()}日`,
    hasOtherCoupon: discounts.some((d) => !d.couponId.startsWith('combo-')),
    hasSchedule: !!sub.schedule,
  })]);
  return true;
}

// ── 4. 予約ボタンが古くなっていないか（plan-change.ts から呼ぶ） ──

/** トークに残った予約ボタンは後からでも押せる。期限切れ・契約が変わったあとなら予約しない */
export function isStalePlanDownIntent(payload: { source?: string; expiresAtMs?: number; fromItems?: string }, items: StripeSub['items'], nowMs = Date.now()): boolean {
  if (payload.source !== PLAN_DOWN_SOURCE) return false;
  return nowMs >= (payload.expiresAtMs ?? 0) || payload.fromItems !== itemsSignature(items);
}
