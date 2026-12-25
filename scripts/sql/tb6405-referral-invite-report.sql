-- 契約直後の LINE から紹介が出たかの数（TB-6405）。読み取りだけ。日時は JST。
-- 期間（契約直後の LINE が届いた日）は params の 2 か所を直す。migration 096（TB-5625）が当たっている DB で動く。
--   kind               : card = 紹介URL入りカード ／ text = URLを作れなかった文字 ／ old = 前の文（画像と文字）
--   received           : 受け取った人
--   within_30d         : うち、まだ 30 日たっていない人
--   referred_30d       : 届いてから 30 日以内に 1 件目を紹介した人
--   introduced_30d     : その人たちが 30 日以内に紹介した人の数
--   introduced_paid    : うち、初めて 0 円より多く払った人
--   excluded_self_made : 外した紹介（自作自演の疑い・受け取った人の 30 日以内の分）
--   excluded_blocked   : 外した紹介（登録から 24 時間以内にブロックして今もブロック中・同）
-- 外し方は referral-page-report.sql と同じ。家族や同じ職場も同じ IP になるので、excluded_self_made は判定の前に目で見る
WITH params AS (
  SELECT '2027-02-01T00:00:00.000+09:00' AS from_at, '2027-04-01T00:00:00.000+09:00' AS to_at
),
sent AS (
  SELECT friend_id, MIN(created_at) AS sent_at,
         CASE WHEN message_type = 'flex' THEN 'card' WHEN content LIKE '【アンバサダー制度でお得に%' THEN 'old' ELSE 'text' END AS kind
    FROM messages_log, params
   WHERE direction = 'outgoing' AND source = 'automation' AND created_at >= from_at AND created_at < to_at
     AND ((message_type = 'flex' AND content LIKE '%line.me/R/share?text=%')
       OR (message_type = 'text' AND (content LIKE '【アンバサダー制度でお得に%' OR content LIKE 'FurimAutoをお友達に紹介すると、%')))
   GROUP BY friend_id
),
judged AS (
  SELECT r.id, r.ambassador_friend_id, r.created_at, f.line_user_id,
         (COALESCE(r.reward_hold_reason, '') = 'same_card'
           OR (r.reward_applied_at IS NOT NULL AND r.reward_coupon_id IS NULL)
           OR EXISTS (
             SELECT 1 FROM ref_tracking mine JOIN ref_tracking other ON other.ip_address = mine.ip_address
              WHERE mine.friend_id = r.introduced_friend_id AND other.friend_id <> mine.friend_id
                AND (other.friend_id = r.ambassador_friend_id
                  OR other.friend_id IN (SELECT r2.introduced_friend_id FROM furim_referrals r2 WHERE r2.affiliate_id = r.affiliate_id))
           )) AS is_self_made,
         (f.is_following = 0 AND julianday(COALESCE((SELECT MAX(ft.assigned_at) FROM friend_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.friend_id = f.id AND t.name = 'ブロック'), f.updated_at)) - julianday(r.created_at) < 1) AS is_quick_blocked
    FROM furim_referrals r JOIN friends f ON f.id = r.introduced_friend_id
   WHERE r.ambassador_friend_id IN (SELECT friend_id FROM sent)
),
near AS (
  SELECT s.friend_id, j.*,
         (NOT j.is_self_made AND NOT j.is_quick_blocked) AS is_valid,
         EXISTS (SELECT 1 FROM judged p WHERE p.ambassador_friend_id = s.friend_id AND NOT p.is_self_made AND NOT p.is_quick_blocked AND julianday(p.created_at) < julianday(s.sent_at)) AS had_before
    FROM sent s JOIN judged j ON j.ambassador_friend_id = s.friend_id
   WHERE julianday(j.created_at) >= julianday(s.sent_at) AND julianday(j.created_at) < julianday(s.sent_at) + 30
)
SELECT s.kind,
       COUNT(*) AS received,
       SUM(julianday('now') < julianday(s.sent_at) + 30) AS within_30d,
       SUM(EXISTS (SELECT 1 FROM near n WHERE n.friend_id = s.friend_id AND n.is_valid AND NOT n.had_before)) AS referred_30d,
       SUM((SELECT COUNT(*) FROM near n WHERE n.friend_id = s.friend_id AND n.is_valid AND NOT n.had_before)) AS introduced_30d,
       SUM((SELECT COUNT(*) FROM near n WHERE n.friend_id = s.friend_id AND n.is_valid AND NOT n.had_before
              AND EXISTS (SELECT 1 FROM furim_payments p WHERE p.line_user_id = n.line_user_id AND p.actual_paid_amount > 0 AND julianday(p.paid_at) >= julianday(n.created_at)))) AS introduced_paid,
       SUM((SELECT COUNT(*) FROM near n WHERE n.friend_id = s.friend_id AND n.is_self_made)) AS excluded_self_made,
       SUM((SELECT COUNT(*) FROM near n WHERE n.friend_id = s.friend_id AND NOT n.is_self_made AND n.is_quick_blocked)) AS excluded_blocked
  FROM sent s
 GROUP BY s.kind;
