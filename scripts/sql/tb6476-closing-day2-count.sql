-- お試し残り 3 日・残り 2 日の LINE（closing_daily）が届いた人数と、残り 2 日の出し分けの内訳（TB-6476・読み取りだけ）。
-- wrangler に --command で渡すときは、この「--」の行を外す（grep -v "^--"）。
-- 届いた時点までの記録で判定する。値下げの式は apps/worker/src/furim/step-swap.ts の judgePriceDropped と同じ。
-- 文を差し替えた後は、出し分けの人数は furim_step_swap_sends（step_id = '4bab4bd6-f800-48ec-93b2-13daa0d5b46f'）の variant・reason・sent_at で数える。
WITH s AS (
  SELECT m.friend_id, f.line_user_id, m.created_at AS at, CASE WHEN m.content LIKE '%登録は、思っているより簡単です%' THEN 2 ELSE 3 END AS remaining
  FROM messages_log m JOIN friends f ON f.id = m.friend_id
  WHERE m.source = 'automation' AND m.created_at >= strftime('%Y-%m-%d', 'now', '+9 hours', '-30 days')
    AND (m.content LIKE '%登録は、思っているより簡単です%' OR m.content LIKE '%時給換算、してみませんか%')
), j AS (
  SELECT s.*, COALESCE(c.device_activated, 0) AS activated,
    (SELECT COUNT(*) FROM furim_execution_logs l WHERE l.line_user_id = s.line_user_id AND l.created_at < s.at) AS runs,
    (SELECT COUNT(*) FROM furim_execution_logs l WHERE l.line_user_id = s.line_user_id AND l.created_at < s.at
       AND l.options GLOB '*_changePrice":[[]"-[1-9]*' AND CAST(l.total_target_count AS INTEGER) > 0) AS drops
  FROM s LEFT JOIN furim_customers c ON c.line_user_id = s.line_user_id
)
SELECT remaining, COUNT(*) AS sent, COUNT(DISTINCT friend_id) AS people,
  SUM(drops > 0) AS price_dropped,
  SUM(drops = 0) AS others,
  SUM(drops = 0 AND runs > 0) AS others_ran_something,
  SUM(runs = 0 AND activated = 1) AS zero_run_activated,
  SUM(runs = 0 AND activated = 0) AS zero_run_not_activated
FROM j GROUP BY remaining ORDER BY remaining DESC;
