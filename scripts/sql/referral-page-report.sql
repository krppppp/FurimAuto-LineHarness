-- 紹介の友達向けページ（/lp/friend/）の数（TB-5999）。読み取りだけ。日時は JST。
-- 期間は params の 2 か所を直す。migration 096（TB-5625）が当たっている DB で動く。
--   page_views / page_view_people : 開いた回数 / 開いた端末の数
--   cta_people                    : 追加ボタンを押した端末の数
--   adds_all                      : 紹介が成立した人（furim_referrals）
--   self_made                     : うち自作自演の疑い（同じカード・特典の取り消し済み・紹介した人か、同じ人の紹介で来た別の人と同じ IP）
--   quick_blocked                 : うち自作自演の疑いを除き、登録から 24 時間以内にブロックして今もブロック中
--   adds                          : 紹介の友だち追加の数（判定に使う数）
--   adds_from_page                : adds のうち、友達向けページを開いた端末から来た人（sid でつながった分）
WITH params AS (
  SELECT '2027-02-01T00:00:00.000+09:00' AS from_at, '2027-04-01T00:00:00.000+09:00' AS to_at
),
ev AS (
  SELECT session_id, event_type FROM lp_events, params
   WHERE page = '/lp/friend/' AND created_at >= from_at AND created_at < to_at
),
refs AS (
  SELECT r.id, r.affiliate_id, r.ambassador_friend_id, r.introduced_friend_id, r.created_at,
         r.reward_hold_reason, r.reward_applied_at, r.reward_coupon_id,
         f.is_following,
         COALESCE((SELECT MAX(ft.assigned_at) FROM friend_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.friend_id = f.id AND t.name = 'ブロック'), f.updated_at) AS blocked_at
    FROM furim_referrals r JOIN friends f ON f.id = r.introduced_friend_id, params
   WHERE r.source <> 'sheet_backfill' AND r.created_at >= from_at AND r.created_at < to_at
),
judged AS (
  SELECT refs.*,
         (COALESCE(reward_hold_reason, '') = 'same_card'
           OR (reward_applied_at IS NOT NULL AND reward_coupon_id IS NULL)
           OR EXISTS (
             SELECT 1 FROM ref_tracking mine JOIN ref_tracking other ON other.ip_address = mine.ip_address
              WHERE mine.friend_id = refs.introduced_friend_id AND other.friend_id <> mine.friend_id
                AND (other.friend_id = refs.ambassador_friend_id
                  OR other.friend_id IN (SELECT r2.introduced_friend_id FROM furim_referrals r2 WHERE r2.affiliate_id = refs.affiliate_id))
           )) AS is_self_made,
         (is_following = 0 AND julianday(blocked_at) - julianday(created_at) < 1) AS is_quick_blocked,
         EXISTS (
           SELECT 1 FROM ref_tracking rt JOIN lp_events e ON e.session_id = rt.lp_session_id
            WHERE rt.friend_id = refs.introduced_friend_id AND e.page = '/lp/friend/' AND e.event_type = 'view'
         ) AS via_page
    FROM refs
)
SELECT (SELECT COUNT(*) FROM ev WHERE event_type = 'view') AS page_views,
       (SELECT COUNT(DISTINCT session_id) FROM ev WHERE event_type = 'view') AS page_view_people,
       (SELECT COUNT(DISTINCT session_id) FROM ev WHERE event_type = 'cta') AS cta_people,
       (SELECT COUNT(*) FROM judged) AS adds_all,
       (SELECT COUNT(*) FROM judged WHERE is_self_made) AS self_made,
       (SELECT COUNT(*) FROM judged WHERE NOT is_self_made AND is_quick_blocked) AS quick_blocked,
       (SELECT COUNT(*) FROM judged WHERE NOT is_self_made AND NOT is_quick_blocked) AS adds,
       (SELECT COUNT(*) FROM judged WHERE NOT is_self_made AND NOT is_quick_blocked AND via_page) AS adds_from_page;
