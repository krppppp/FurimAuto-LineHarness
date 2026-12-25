-- 契約直後の LINE の 2・3 通目（画像と文字）を、本人の紹介URL入りカード 1 枚に置き換える（TB-6405）。本番 D1 の 2 行。
-- Worker を先に出してから当てる。古い Worker に当たると content の文字が届く。
-- 今の形（3 通・2 通目が画像）のときだけ変わる。2 行変わらなければ、本番の文が変わっているので止めて確かめる。
-- 戻すときは tb6405-referral-invite-rollback.sql
UPDATE automation_actions
   SET params = json_set(json_remove(params, '$.messages[2]'), '$.messages[1]', json('{"messageType": "referral_invite", "content": "FurimAutoをお友達に紹介すると、お友達にもあなたにも特典があります。\n\nあなた専用の紹介URLは、リッチメニューの「アンバサダー制度」から受け取れます。"}')),
       updated_at = strftime('%Y-%m-%d %H:%M:%S', 'now')
 WHERE id IN ('3a44b4c1-4d29-469b-b29d-723de4a7c052', 'b5f10987-cf53-4965-846b-079e20893ff9')
   AND json_array_length(params, '$.messages') = 3
   AND json_extract(params, '$.messages[1].messageType') = 'image';
