import { itemAmount, type SubItem } from './annual-prepay.js';

// 定期契約の品目の合計（割引前・税抜）を、段階料金（巡回オプション）も含めて出す（TB-5815）。
// 段階料金の price は unit_amount が null なので、`unit_amount ?? 0` で足すと巡回オプションが 0 円になる。

type LooseItem = { quantity?: number | null; price?: SubItem['price'] | null };
type Tiers = NonNullable<SubItem['price']['tiers']>;

/** tiers を展開済み（expand: items.data.price.tiers）の品目用。Stripe は呼ばない */
export function sumItems(items: LooseItem[]): number {
  return items.reduce((t, it) => (it.price ? t + itemAmount({ price: it.price, quantity: it.quantity ?? 1 }) : t), 0);
}

/**
 * subscriptions の一覧で取った品目用。一覧からの tiers の展開は 5 階層になり Stripe に断られる（上限 4）ため、
 * 段階料金の price だけ読み足す。段階料金が無い契約では Stripe を呼ばない。読めなければ例外（少ない額で続けない）
 */
export async function fetchItemsGross(items: LooseItem[], secretKey: string, cache: Map<string, Tiers> = new Map()): Promise<number> {
  const filled: LooseItem[] = [];
  for (const it of items) {
    const p = it.price;
    if (p?.billing_scheme !== 'tiered' || p.tiers) { filled.push(it); continue; }
    const id = p.id ?? '';
    let tiers = cache.get(id);
    if (!tiers) {
      const res = await fetch(`https://api.stripe.com/v1/prices/${encodeURIComponent(id)}?expand[]=tiers`, { headers: { Authorization: `Bearer ${secretKey}` } });
      const body = (await res.json()) as { tiers?: Tiers };
      if (!res.ok || !body.tiers) throw new Error(`Stripe prices/${id}: tiers を読めない (${res.status})`);
      tiers = body.tiers;
      cache.set(id, tiers);
    }
    filled.push({ ...it, price: { ...p, tiers } });
  }
  return sumItems(filled);
}
