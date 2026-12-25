// 1 対 1 の 30 分の予約（TB-6407）。main.ts から ?page=talk で読み込む。見た目は event-booking の CSS を使う
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../event-booking/styles.css';

type View =
  | { state: 'not_invited' }
  | { state: 'closed' }
  | { state: 'done' }
  | { state: 'open'; slots: string[] }
  | { state: 'booked'; startsAt: string; meetUrl: string };

class ApiError extends Error {}

async function api(idToken: string, path = '', body?: unknown): Promise<View> {
  const res = await fetch(`/api/liff/talk${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${idToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as View & { error?: string };
  if (!res.ok) throw new ApiError(json.error ?? String(res.status));
  return json;
}

function errorText(err: unknown): string {
  const code = err instanceof ApiError ? err.message : '';
  if (code === 'unauthorized') return 'LINEの確認ができませんでした。画面を閉じて、LINEのトークからもう一度開いてください。';
  if (code === 'unavailable') return 'その日時は、ちょうど埋まってしまいました。別の日時を選んでください。';
  if (code === 'already_booked') return 'すでに別の日時でご予約いただいています。';
  if (code === 'closed') return 'いまは予約を受け付けていません。';
  if (code === 'not_cancellable') return '開始の時刻を過ぎているため、取り消せませんでした。';
  return 'うまくつながりませんでした。少し待ってから、もう一度お試しください。';
}

const WEEK = '日月火水木金土';
function label(startsAt: string): { date: string; time: string } {
  const start = new Date(startsAt).getTime() + 9 * 3600_000;
  const a = new Date(start);
  const b = new Date(start + 30 * 60_000);
  const hm = (d: Date) => `${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return { date: `${a.getUTCMonth() + 1}月${a.getUTCDate()}日（${WEEK[a.getUTCDay()]}）`, time: `${hm(a)}〜${hm(b)}` };
}

function Note({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="eb-card eb-fade-in">
      <h1 className="text-base font-bold text-gray-900">{title}</h1>
      <div className="mt-2 text-sm leading-relaxed text-gray-700">{children}</div>
    </div>
  );
}

function Prepare() {
  return (
    <div className="eb-card mt-3">
      <h2 className="text-sm font-bold text-gray-900">ご用意いただくもの</h2>
      <p className="mt-2 text-sm leading-relaxed text-gray-700">
        FurimAutoを使う、マイクが使えるパソコン。それと、400円以上で値段を100円下げてよい商品を1つ。通話はGoogle Meetで、お顔は映さなくてかまいません。
      </p>
    </div>
  );
}

function App({ idToken }: { idToken: string }) {
  const [view, setView] = useState<View | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api(idToken).then(setView, (e) => setError(errorText(e)));
  }, [idToken]);

  async function send(path: string, body: unknown) {
    setBusy(true);
    setError(null);
    try {
      setView(await api(idToken, path, body));
      setCancelled(path === '/cancel');
    } catch (e) {
      setError(errorText(e));
      await api(idToken).then(setView, () => {});
    } finally {
      setBusy(false);
      setPicked(null);
      setAsking(false);
      window.scrollTo(0, 0);
    }
  }

  let body: React.ReactNode;
  if (!view) {
    body = error ? null : <div className="flex justify-center py-16"><div className="eb-spinner" /></div>;
  } else if (view.state === 'not_invited') {
    body = <Note title="ご案内した方だけの画面です">この予約は、LINEでご案内した方だけにお使いいただいています。使い方で分からないことは、LINEのトークで聞いてください。</Note>;
  } else if (view.state === 'closed') {
    body = <Note title="いまは予約を受け付けていません">使い方で分からないことは、LINEのトークで聞いてください。</Note>;
  } else if (view.state === 'done') {
    body = <Note title="ご予約の時間は終わりました">使い方で分からないことは、LINEのトークで聞いてください。</Note>;
  } else if (view.state === 'booked') {
    const l = label(view.startsAt);
    body = (
      <div className="eb-fade-in">
        <div className="eb-card eb-card-success">
          <div className="text-sm font-bold text-gray-900">ご予約ありがとうございます</div>
          <div className="mt-2 text-xl font-bold text-gray-900">{l.date}</div>
          <div className="text-xl font-bold text-gray-900">{l.time}</div>
          <div className="mt-3 text-sm text-gray-700">時間になったら、パソコンのChromeで開いてください。</div>
          <a href={view.meetUrl} target="_blank" rel="noopener noreferrer" className="mt-1 block text-sm text-blue-600 underline break-all">{view.meetUrl}</a>
          <div className="mt-2 text-xs text-gray-600">同じ内容をLINEにもお送りします。</div>
        </div>
        <Prepare />
        {asking ? (
          <div className="eb-card mt-3">
            <p className="text-sm font-bold text-gray-900">この予約を取り消しますか？</p>
            <button disabled={busy} onClick={() => void send('/cancel', {})} className="mt-3 w-full py-3 border border-red-300 text-red-600 rounded-xl text-sm font-medium">
              {busy ? '取り消しています…' : '取り消す'}
            </button>
            <button disabled={busy} onClick={() => setAsking(false)} className="eb-secondary-btn mt-2">取り消さない</button>
          </div>
        ) : (
          <button onClick={() => setAsking(true)} className="mt-4 w-full py-3 text-sm text-gray-600 underline">予約を取り消す・日時を変える</button>
        )}
      </div>
    );
  } else if (picked) {
    const l = label(picked);
    body = (
      <div className="eb-slide-up">
        <div className="eb-card">
          <p className="text-sm text-gray-700">この日時で予約しますか？</p>
          <div className="mt-2 text-xl font-bold text-gray-900">{l.date}</div>
          <div className="text-xl font-bold text-gray-900">{l.time}</div>
        </div>
        <Prepare />
        <button disabled={busy} onClick={() => void send('/book', { startsAt: picked })} className="eb-primary-btn mt-4">{busy ? '予約しています…' : 'この日時で予約する'}</button>
        <button disabled={busy} onClick={() => setPicked(null)} className="eb-secondary-btn mt-2">日時を選び直す</button>
      </div>
    );
  } else {
    body = (
      <div className="eb-fade-in">
        {cancelled && <div className="eb-card mb-3 text-sm text-gray-800">ご予約を取り消しました。</div>}
        <div className="eb-card">
          <h1 className="text-base font-bold text-gray-900">値下げを、30分で一緒に動かします</h1>
          <p className="mt-2 text-sm leading-relaxed text-gray-700">
            FurimAutoを運営する黒岩と1対1で、パソコンの画面を見ながら進めます。料金はかかりません。
          </p>
        </div>
        {view.slots.length === 0 ? (
          <div className="mt-3">
            <Note title="選べる日時がなくなりました">ご案内したのに申し訳ありません。使い方で分からないことは、LINEのトークで聞いてください。</Note>
          </div>
        ) : (
          <>
            <h2 className="mt-5 mb-2 px-1 text-sm font-bold text-gray-900">日時を選んでください</h2>
            <ul className="space-y-2">
              {view.slots.map((s) => {
                const l = label(s);
                return (
                  <li key={s}>
                    <button onClick={() => { setError(null); setPicked(s); }} className="eb-slot-btn">
                      <span className="flex flex-col items-start text-gray-900">
                        <span className="text-sm">{l.date}</span>
                        <span className="text-lg font-bold">{l.time}</span>
                      </span>
                      <span className="text-sm">選ぶ</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="mt-3 px-1 text-xs text-gray-600">予約は当日の12:00までです。始まる前なら、この画面からいつでも取り消せます。</p>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="min-h-screen" style={{ background: '#f5f5f5' }}>
      <header className="px-4 py-3 text-white text-center font-bold" style={{ background: '#06C755', fontSize: '15px' }}>30分のご予約</header>
      <main className="max-w-md mx-auto px-4 py-4 pb-16">
        {error && <div role="alert" className="mb-3 bg-red-50 border border-red-200 text-red-700 p-3 rounded-xl text-sm">{error}</div>}
        {body}
      </main>
    </div>
  );
}

export function mountTalk(container: HTMLElement, idToken: string): void {
  document.title = '30分のご予約';
  document.body.classList.add('eb-active');
  createRoot(container).render(<StrictMode><App idToken={idToken} /></StrictMode>);
}
