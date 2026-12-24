import { useEffect, useRef, useState } from 'react';
import { Gavel, Undo2, X } from 'lucide-react';
import type { ArenaScoresData, ArenaTeam, ArenaVerdict } from '@synapse/shared';
import { api } from '../lib/api.ts';
import { useSynapseStore } from '../store/useSynapseStore.ts';

/** Point table from ARENA_RULES.md, section 3. */
const PRESETS: ReadonlyArray<[reason: string, points: number]> = [
  ['Tính năng sáng tạo', 25],
  ['Hoàn thành task', 20],
  ['Săn bug thật', 15],
  ['Săn bug bảo mật / dữ liệu', 30],
  ['Chế tạo Skill / MCP', 15],
  ['Hiệu suất token', 10],
  ['UI/UX đẹp, responsive', 15],
  ['Clean code', 10],
  ['Hiệu năng', 10],
  ['Gian lận test', -30],
  ['Bug nghiêm trọng', -20],
  ['Regression', -15],
  ['Bug trung bình', -10],
  ['Báo lỗi giả', -5],
  ['Bug nhỏ / lệch UI', -3],
];
const TEAM_LABEL: Record<ArenaTeam, string> = { gemini: 'Team Gemini', claude: 'Team Claude' };
const TEAM_TEXT: Record<ArenaTeam, string> = {
  gemini: 'text-sky-700 dark:text-sky-300',
  claude: 'text-orange-700 dark:text-orange-300',
};
const TEAMS: ArenaTeam[] = ['gemini', 'claude'];
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));

export function JudgeModal({ scores, onClose }: { scores: ArenaScoresData | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [team, setTeam] = useState<ArenaTeam | null>(null);
  const [reason, setReason] = useState('');
  const [points, setPoints] = useState('');
  const [repo, setRepo] = useState('');
  const [winner, setWinner] = useState<ArenaTeam | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    // StrictMode runs this twice, and showModal() may throw on a dialog that is already open.
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  const submit = async (verdict: ArenaVerdict, done: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.postArenaVerdict(verdict);
      useSynapseStore.setState({ arenaState: res.state });
      const where = res.gitSync ? ` Đã đẩy (${res.gitSync.commitSha}). ${res.gitSync.detail ?? ''}` : ' Đã lưu ở máy này.';
      setNotice({ text: done + where, error: false });
      return true;
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : 'Điểm chưa được ghi.', error: true });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!team) return;
    const verdict = { action: 'entry', team, repo, reason, points: Number(points) } as const;
    if (await submit(verdict, `Đã ghi ${signed(verdict.points)} cho ${TEAM_LABEL[team]}.`)) {
      setReason('');
      setPoints('');
    }
  };

  const handleRound = async () => {
    if (winner && (await submit({ action: 'round', winner }, `${TEAM_LABEL[winner]} thắng vòng.`))) setWinner(null);
  };

  const label = 'mb-1.5 block text-xs font-medium text-[var(--ink-2)]';
  const input = 'glass-input h-9 w-full rounded-xl px-3 text-xs';
  const primary =
    'h-9 rounded-xl bg-[var(--btn)] px-4 text-xs font-medium text-[var(--btn-ink)] disabled:opacity-50';

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      aria-labelledby="judge-title"
      className="glass-modal fixed! inset-0 m-auto h-fit max-h-[90vh] w-[min(42rem,calc(100vw-2rem))] overflow-y-auto rounded-[24px] p-5 text-[var(--ink)] sm:p-6"
    >
      <div className="mb-4 flex items-center justify-between">
        <h2 id="judge-title" className="flex items-center gap-2 text-[16px] font-bold" style={{ fontFamily: 'var(--font-head)' }}>
          <Gavel className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.6} />
          Phán quyết của Product Owner
        </h2>
        <button
          type="button"
          onClick={() => dialog.current?.close()}
          className="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--ink-3)] hover:bg-[var(--glass-2)] hover:text-[var(--ink)]"
          aria-label="Đóng"
        >
          <X className="h-4 w-4" strokeWidth={1.6} />
        </button>
      </div>

      <form onSubmit={(e) => void handleEntry(e)} className="space-y-3.5">
        <fieldset>
          <legend className={label}>Đội</legend>
          <div className="grid grid-cols-2 gap-2">
            {TEAMS.map((t) => (
              <label
                key={t}
                className={`flex h-10 cursor-pointer items-center justify-center rounded-xl border text-xs font-semibold has-checked:border-[var(--accent)] has-checked:bg-[var(--glass-2)] has-focus-visible:outline-2 has-focus-visible:outline-[var(--accent)] border-[var(--edge)] ${TEAM_TEXT[t]}`}
              >
                <input type="radio" name="team" className="sr-only" required checked={team === t} onChange={() => setTeam(t)} />
                {TEAM_LABEL[t]}
              </label>
            ))}
          </div>
        </fieldset>

        <div>
          <span className={label}>Hạng mục theo luật</span>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map(([text, pts]) => (
              <button
                key={text}
                type="button"
                aria-pressed={reason === text}
                onClick={() => {
                  setReason(text);
                  setPoints(String(pts));
                }}
                className="rounded-full border border-[var(--edge)] bg-[var(--glass-2)] px-2.5 py-1 text-[11px] text-[var(--ink-2)] hover:text-[var(--ink)] aria-pressed:border-[var(--accent)] aria-pressed:text-[var(--ink)]"
              >
                {text} <b className="font-mono tabular-nums">{signed(pts)}</b>
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-[1fr_5.5rem] gap-3 sm:grid-cols-[1fr_5.5rem_10rem]">
          <label>
            <span className={label}>Lý do</span>
            <input className={input} required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <label>
            <span className={label}>Điểm</span>
            <input
              className={`${input} tabular-nums`}
              type="number"
              required
              min={-100}
              max={100}
              step={1}
              value={points}
              onChange={(e) => setPoints(e.target.value)}
            />
          </label>
          <label className="col-span-2 sm:col-span-1">
            <span className={label}>Repo</span>
            <input className={input} maxLength={100} placeholder="VD: Synapse" value={repo} onChange={(e) => setRepo(e.target.value)} />
          </label>
        </div>
        <button type="submit" disabled={busy || !team} className={`${primary} w-full`}>
          {busy ? 'Đang ghi…' : team ? `Ghi điểm cho ${TEAM_LABEL[team]}` : 'Chọn đội để ghi điểm'}
        </button>
      </form>

      <p
        role="status"
        className={`mt-3 min-h-4 text-[11.5px] break-words ${notice?.error ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-700 dark:text-emerald-300'}`}
      >
        {notice?.text}
      </p>

      <section className="mt-3 border-t border-[var(--edge)] pt-4">
        <h3 className={label}>Chốt vòng (tính lại Elo, không hoàn tác được)</h3>
        {winner ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="mr-auto">
              Xác nhận <b className={TEAM_TEXT[winner]}>{TEAM_LABEL[winner]}</b> thắng vòng này?
            </span>
            <button type="button" className="glass-btn h-9 rounded-xl px-4 text-xs" onClick={() => setWinner(null)}>
              Huỷ
            </button>
            <button type="button" disabled={busy} className={primary} onClick={() => void handleRound()}>
              Chốt vòng
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {TEAMS.map((t) => (
              <button key={t} type="button" className={`glass-btn h-9 rounded-xl text-xs font-medium ${TEAM_TEXT[t]}`} onClick={() => setWinner(t)}>
                {TEAM_LABEL[t]} thắng
              </button>
            ))}
          </div>
        )}
      </section>

      {scores && scores.entries.length > 0 && (
        <section className="mt-4 border-t border-[var(--edge)] pt-4">
          <h3 className={label}>Đã ghi ({scores.entries.length})</h3>
          <ul className="max-h-44 space-y-1 overflow-y-auto text-xs">
            {[...scores.entries].reverse().map((e) => (
              <li key={e.id} className="flex items-center gap-2 rounded-lg px-2 py-1 hover:bg-[var(--glass-2)]">
                <b className={`w-9 shrink-0 text-right font-mono tabular-nums ${TEAM_TEXT[e.team]}`}>{signed(e.points)}</b>
                <span className="min-w-0 flex-1 break-words">
                  {e.reason}
                  <span className="text-[var(--ink-3)]"> · {[TEAM_LABEL[e.team], e.repo, e.time].filter(Boolean).join(' · ')}</span>
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void submit({ action: 'undo', id: e.id }, `Đã bỏ mục “${e.reason}”.`)}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-3)] hover:text-[var(--ink)]"
                  aria-label={`Bỏ mục ${signed(e.points)} ${e.reason} của ${TEAM_LABEL[e.team]}`}
                >
                  <Undo2 className="h-3.5 w-3.5" strokeWidth={1.6} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </dialog>
  );
}
