-- ステップ配信の 1 通を、条件に合う人だけ別の文に入れ替える（TB-5668）。対象のステップは furim/step-swap.ts の SWAP_STEP_IDS。
-- 止める・始めるは furim_step_swaps.enabled の 1 か所（0=止める。行が無いときも止まっている＝今の通を送る）。
CREATE TABLE IF NOT EXISTS furim_step_swaps (
  step_id         TEXT PRIMARY KEY,
  enabled         INTEGER NOT NULL DEFAULT 0,
  message_content TEXT NOT NULL,   -- {"type":"flex","altText":…,"contents":…}
  updated_at      TEXT NOT NULL
);

-- 入れ替えが動いている間の「どちらを送ったか」。sent_at が入った行だけが送信済み
CREATE TABLE IF NOT EXISTS furim_step_swap_sends (
  friend_scenario_id TEXT NOT NULL,
  step_id            TEXT NOT NULL,
  friend_id          TEXT NOT NULL,
  variant            TEXT NOT NULL,   -- 'swap'（入れ替えた文）| 'base'（今の通）
  reason             TEXT NOT NULL,   -- match / no_customer / internal / key_inactive / expired / paid / reserved / used / error / rejected
  decided_at         TEXT NOT NULL,
  sent_at            TEXT,
  PRIMARY KEY (friend_scenario_id, step_id)
);
