import { isMember } from './rich-menu.js';

/**
 * 契約中の人が「キーコード」やそれに近い一言だけを送ったときの、決まった返信（TB-7052）。
 * AI に任せると発行の方法だけを答え、「別の端末で使用」で止まっている人がリセットにたどり着けなかった。
 * 案内を返すだけで、リセットはしない（リセットは今までどおり isKeycodeResetRequest の文だけ）
 */
export const KEYCODE_GUIDE_TEXT = [
  'キーコードのご案内です。',
  '',
  '■ キーコードを出すとき',
  'リッチメニューの「Home」タブにある「キーコード発行」をタップすると、キーコードが届きます。',
  '',
  '■ 「別の端末で使用」などのエラーで使えないとき',
  '1. このLINEに「キーコードリセット」とだけ送る',
  '2. 自動返信でキーコードが届く',
  '3. 使いたいパソコンの拡張機能に、届いたキーコードを入力する',
  '',
  'リセットしても、キーコード・プラン・チケット残数は変わりません。',
  'ただし、前のパソコンでは使えなくなります。',
].join('\n');

const MAX_CHARS = 30;

// 「キーコード」の前後に付いていてもよい言葉。これ以外が 1 つでも混ざる文（入力の場所・認証・不具合など）は AI か人に残す
const BEFORE = /^(?:新しい|最新の|私の|自分の|今の)*$/;
const AFTER =
  /^(?:は|が|を|の|って|とは|について|です|ですか|でしょうか|か|何|なに|なん|どこ|どれ|どこにありますか|どこにある|ある|ありますか|再発行|発行|して|する|方法|やり方|出し方|確認|したい|欲しい|ほしい|送って|教えて|知りたい|ください|下さい|お願い|します|いたします|致します|わからない|分からない|わかりません|分かりません|忘れた|忘れました|受け取る|受け取りたい)*$/;

export function isKeycodeOnlyMessage(text: string): boolean {
  const compact = text.normalize('NFKC').replace(/[^\p{L}\p{N}ー]/gu, '');
  if (compact.length > MAX_CHARS) return false;
  const parts = compact.split(/キーコード|きーこーど|keycode/i);
  return parts.length === 2 && BEFORE.test(parts[0]) && AFTER.test(parts[1]);
}

/** 決まった返信を返す人・文なら、その本文。会員かどうかが分からないときは null（今までどおりの流れに任せる） */
export async function keycodeGuideFor(db: D1Database, friendId: string, text: string): Promise<string | null> {
  if (!isKeycodeOnlyMessage(text)) return null;
  try {
    return (await isMember(db, friendId)) ? KEYCODE_GUIDE_TEXT : null;
  } catch (e) {
    console.error('[furim/keycode-guide] 会員判定に失敗（今までどおりの返信に任せる）:', friendId, e);
    return null;
  }
}
