// 本人の紹介URLと「お友達に転送する」「URLをコピー」のボタン（TB-6405）。
// リッチメニューの「アンバサダー制度」・契約直後の LINE・紹介成立の LINE が同じ関数を使う。
import type { LineClient, Message } from '@line-crm/line-sdk';
import { enrollAffiliateInOffer, getFriendById } from '@line-crm/db';
import { getOrCreateAmbassadorAffiliate, isFirstPaymentReward, type ReferralSwitchEnv } from './referral-store.js';
import { REFERRAL_INVITE, REFERRAL_NEXT_LINE, referralShareText } from './referral-messages.js';

export const AMBASSADOR_IMAGE_URL = 'https://storage.googleapis.com/furimauto_line/images/messageEvent/ambassador.png';

export type ReferralUrlEnv = {
  FURIM_AMBASSADOR_OFFER_ID?: string;
  // 紹介URLの行き先（友達向けページ）。未設定なら /auth/line のまま
  FURIM_REFERRAL_PAGE_URL?: string;
  WORKER_PUBLIC_URL?: string;
  WORKER_URL?: string;
};

export type ReferralInviteEnv = ReferralUrlEnv & ReferralSwitchEnv;

type FriendRef = { id: string; display_name?: string | null };

/** 紹介URL。友達向けページの設定があればそのページ、無ければ友だち追加（/auth/line）へ直接 */
export function buildReferralUrl(env: Pick<ReferralUrlEnv, 'FURIM_REFERRAL_PAGE_URL' | 'WORKER_PUBLIC_URL' | 'WORKER_URL'>, refCode: string): string | null {
  const ref = encodeURIComponent(refCode);
  if (env.FURIM_REFERRAL_PAGE_URL) return `${env.FURIM_REFERRAL_PAGE_URL}?ref=${ref}`;
  const base = env.WORKER_PUBLIC_URL ?? env.WORKER_URL;
  return base ? `${base}/auth/line?ref=${ref}` : null;
}

/** アンバサダー 1 人の紹介URLを用意する。offer か行き先が未設定なら null */
export async function issueReferralUrl(db: D1Database, env: ReferralUrlEnv, affiliateId: string): Promise<string | null> {
  if (!env.FURIM_AMBASSADOR_OFFER_ID) return null;
  const { link } = await enrollAffiliateInOffer(db, { affiliateId, offerId: env.FURIM_AMBASSADOR_OFFER_ID });
  return buildReferralUrl(env, link.ref_code);
}

async function referralUrlOf(db: D1Database, env: ReferralUrlEnv, friend: FriendRef): Promise<string | null> {
  const affiliate = await getOrCreateAmbassadorAffiliate(db, friend.id, friend.display_name ?? null);
  return issueReferralUrl(db, env, affiliate.id);
}

type ButtonStyle = 'primary' | 'secondary';

export function shareButton(refUrl: string, style: ButtonStyle) {
  return { type: 'button', style, action: { type: 'uri', label: 'お友達に転送する', uri: `https://line.me/R/share?text=${encodeURIComponent(referralShareText(refUrl))}` } };
}

export function copyButton(refUrl: string, style: ButtonStyle) {
  return { type: 'button', style, action: { type: 'clipboard', label: 'URLをコピー', clipboardText: refUrl } };
}

const bubble = (altText: string, contents: Record<string, unknown>): Message => ({ type: 'flex', altText, contents: { type: 'bubble', ...contents } }) as unknown as Message;

/** 契約直後の LINE のカード */
export function referralInviteCard(refUrl: string, firstPayment: boolean): Message {
  const benefit = (label: string, text: string) => ({
    type: 'box', layout: 'vertical', spacing: 'xs', margin: 'lg',
    contents: [
      { type: 'text', text: label, weight: 'bold', size: 'sm', color: '#1A1A1A' },
      { type: 'text', text, size: 'sm', wrap: true },
    ],
  });
  return bubble(REFERRAL_INVITE.altText, {
    hero: { type: 'image', url: AMBASSADOR_IMAGE_URL, size: 'full', aspectRatio: '16:9', aspectMode: 'cover' },
    body: {
      type: 'box', layout: 'vertical',
      contents: [
        { type: 'text', text: REFERRAL_INVITE.title, weight: 'bold', size: 'md', wrap: true },
        { type: 'text', text: REFERRAL_INVITE.lead, size: 'sm', wrap: true, margin: 'md' },
        benefit(REFERRAL_INVITE.friendLabel, REFERRAL_INVITE.friendBenefit),
        benefit(REFERRAL_INVITE.memberLabel, firstPayment ? REFERRAL_INVITE.memberBenefitFirstPayment : REFERRAL_INVITE.memberBenefitOnRegister),
        { type: 'text', text: REFERRAL_INVITE.note, size: 'xs', color: '#666666', wrap: true, margin: 'lg' },
      ],
    },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [shareButton(refUrl, 'primary'), copyButton(refUrl, 'secondary')] },
  });
}

/** 紹介成立の LINE のカード。今の通知の文の下に 1 文とボタンを足す。知らせが埋もれないよう、最初の段落だけ太字にする */
export function referralNextCard(text: string, refUrl: string): Message {
  const [head, ...rest] = text.trimEnd().split('\n\n');
  return bubble(text.split('\n')[0], {
    body: {
      type: 'box', layout: 'vertical',
      contents: [
        { type: 'text', text: head, weight: 'bold', size: 'sm', wrap: true },
        ...(rest.length ? [{ type: 'text', text: rest.join('\n\n'), size: 'sm', wrap: true, margin: 'lg' }] : []),
        { type: 'separator', margin: 'lg' },
        { type: 'text', text: REFERRAL_NEXT_LINE, size: 'sm', wrap: true, margin: 'lg' },
      ],
    },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [shareButton(refUrl, 'secondary'), copyButton(refUrl, 'secondary')] },
  });
}

/** send_messages の referral_invite を本人のカードに差し替える。URLを作れなければ plain（content の文）のまま */
export async function withReferralInvite(
  db: D1Database,
  env: ReferralInviteEnv | undefined,
  friendId: string,
  configs: Array<{ messageType: string }>,
  plain: Message[],
): Promise<Message[]> {
  if (!env || !configs.some((c) => c.messageType === 'referral_invite')) return plain;
  try {
    const friend = await getFriendById(db, friendId);
    const refUrl = friend ? await referralUrlOf(db, env, friend) : null;
    if (!refUrl) return plain;
    const card = referralInviteCard(refUrl, isFirstPaymentReward(env, Date.now()));
    return plain.map((m, i) => (configs[i].messageType === 'referral_invite' ? card : m));
  } catch (err) {
    console.error('[furim] 契約直後の紹介カードを作れないため、文字で送ります:', friendId, err);
    return plain;
  }
}

async function hasActiveSubscription(stripeKey: string, customerId: string): Promise<boolean> {
  const res = await fetch(`https://api.stripe.com/v1/subscriptions?customer=${customerId}&status=active&limit=1`, { headers: { Authorization: `Bearer ${stripeKey}` } });
  if (!res.ok) throw new Error(`Stripe subscriptions ${res.status}`);
  return (((await res.json()) as { data?: unknown[] }).data ?? []).length > 0;
}

/** 紹介した会員への成立の通知。月額プランを契約中ならボタンつきのカード、それ以外と作れないときは文字で送る */
export async function pushReferralEntered(
  lineClient: LineClient,
  db: D1Database,
  env: ReferralInviteEnv & { FURIM_REFERRAL_NEXT_BUTTON?: string; STRIPE_SECRET_KEY?: string },
  input: { friend: FriendRef; lineUserId: string; customerId: string | null; text: string },
): Promise<void> {
  const plain = [{ type: 'text', text: input.text } as Message];
  let card: Message | null = null;
  if (env.FURIM_REFERRAL_NEXT_BUTTON === 'on' && env.STRIPE_SECRET_KEY && input.customerId) {
    try {
      if (await hasActiveSubscription(env.STRIPE_SECRET_KEY, input.customerId)) {
        const refUrl = await referralUrlOf(db, env, input.friend);
        if (refUrl) card = referralNextCard(input.text, refUrl);
      }
    } catch (err) {
      console.error('[furim] 紹介成立のカードを作れないため、文字で送ります:', input.friend.id, err);
    }
  }
  if (!card) {
    await lineClient.pushMessage(input.lineUserId, plain);
    return;
  }
  // 同じキーで送り直すので、カードが届いていれば文字は届かない。紹介 ID は「初めて払ったとき」の通知のキーなので使わない
  const retryKey = crypto.randomUUID();
  try {
    await lineClient.pushMessage(input.lineUserId, [card], { retryKey });
  } catch (err) {
    console.error('[furim] 紹介成立のカードを送れないため、文字で送ります:', input.friend.id, err);
    await lineClient.pushMessage(input.lineUserId, plain, { retryKey });
  }
}
