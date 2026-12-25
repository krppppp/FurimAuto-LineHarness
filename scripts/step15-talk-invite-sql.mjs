// 1 対 1 の 30 分の誘い（TB-6407）の Flex を furim_talk_settings に入れる SQL を出す。
//   node scripts/step15-talk-invite-sql.mjs --env prod --flex <invite-flex.json> > step15.sql
//   --test-friend を付けると、SQL の代わりに POST /api/friends/:id/messages に渡す中身を出す（テスト送信用）
// ボタンの飛び先は {booking_url} と書いておく。enabled・meet_url・枠には触らない。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PAGE_URLS = {
  prod: 'https://liff.line.me/1660804123-xmmPYLCG?page=talk',
  dev: 'https://liff.line.me/1661091589-FAPZy1Xp?page=talk',
};

export function buildContent(env, flexJson) {
  if (!PAGE_URLS[env]) throw new Error('--env は prod か dev');
  if (flexJson.split('{booking_url}').length !== 2) throw new Error('{booking_url} がちょうど 1 か所に要る');
  const content = JSON.stringify(JSON.parse(flexJson.replace('{booking_url}', PAGE_URLS[env])));
  if (/\{[a-z_]+\}/.test(content)) throw new Error('差し込みの印が残っている');
  return content;
}

export const buildSql = (env, flexJson) => `UPDATE furim_talk_settings SET message_content = '${buildContent(env, flexJson).replaceAll("'", "''")}' WHERE id = 1;\n`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
  const flex = readFileSync(arg('--flex') ?? '', 'utf8');
  process.stdout.write(process.argv.includes('--test-friend') ? JSON.stringify({ messageType: 'flex', content: buildContent(arg('--env'), flex), trackLinks: false }) : buildSql(arg('--env'), flex));
}
