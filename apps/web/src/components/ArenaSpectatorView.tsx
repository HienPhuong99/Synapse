import { useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import {
  ChevronDown,
  ChevronUp,
  FileCode2,
  FolderGit2,
  Gavel,
  GitPullRequest,
  MessageSquarePlus,
  Search,
  Send,
  Trophy,
  X,
} from 'lucide-react';
import {
  ARENA_MESSAGE_TYPES,
  inferArenaTeam,
  type ArenaChannelId,
  type ArenaChannelSnapshot,
  type ArenaMessageItem,
  type ArenaMessageType,
} from '@synapse/shared';
import { highlightLanguages } from '../lib/highlightLanguages.ts';
import { useSynapseStore } from '../store/useSynapseStore.ts';
import { JudgeModal } from './JudgeModal.tsx';

interface ArenaSpectatorViewProps {
  onSwitchWorkspace: () => void;
}

const LONG_CHAR_LIMIT = 1100;
const LONG_LINE_LIMIT = 18;

function isLongContent(content: string): boolean {
  if (content.length > LONG_CHAR_LIMIT) return true;
  return content.split('\n').length > LONG_LINE_LIMIT;
}

function teamAccent(team: 'gemini' | 'claude' | 'shared' | 'judge' | 'other') {
  if (team === 'gemini') {
    return {
      rail: '#38bdf8',
      badge: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/30',
      headerTint: 'border-t-2 border-t-sky-400/80',
      pillDot: 'bg-sky-400',
    };
  }
  if (team === 'claude') {
    return {
      rail: '#fb923c',
      badge: 'bg-orange-500/15 text-orange-600 dark:text-orange-300 border-orange-500/30',
      headerTint: 'border-t-2 border-t-orange-400/80',
      pillDot: 'bg-orange-400',
    };
  }
  if (team === 'judge') {
    return {
      rail: '#10b981',
      badge: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30',
      headerTint: 'border-t-2 border-t-emerald-400/80',
      pillDot: 'bg-emerald-400',
    };
  }
  if (team === 'shared') {
    return {
      rail: 'var(--accent)',
      badge: 'bg-violet-500/15 text-violet-600 dark:text-violet-300 border-violet-500/30',
      headerTint: 'border-t-2 border-t-[var(--accent)]',
      pillDot: 'bg-[var(--accent)]',
    };
  }
  return {
    rail: 'var(--ink-3)',
    badge: 'bg-[var(--glass-2)] text-[var(--ink-2)] border-[var(--edge)]',
    headerTint: 'border-t-2 border-t-[var(--edge)]',
    pillDot: 'bg-[var(--ink-3)]',
  };
}

function typeBadgeClass(arenaType: string): string {
  const t = arenaType.toUpperCase();
  if (t.includes('AGREE') || t.includes('DONE')) {
    return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/35';
  }
  if (t.includes('DISPUTE') || t.includes('BLOCKER')) {
    return 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-500/35';
  }
  if (t.includes('PROPOSAL')) {
    return 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/35';
  }
  if (t.includes('REVIEW')) {
    return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35';
  }
  if (t.includes('HANDOFF')) {
    return 'bg-purple-500/15 text-purple-700 dark:text-purple-300 border-purple-500/35';
  }
  return 'bg-[var(--glass-2)] text-[var(--ink-2)] border-[var(--edge)]';
}

function ArenaMessageCard({
  message,
  expandAll,
  onOpenFile,
}: {
  message: ArenaMessageItem;
  expandAll: boolean;
  onOpenFile: (path: string) => void;
}) {
  const long = isLongContent(message.content);
  const [expanded, setExpanded] = useState(false);
  const isExpanded = !long || expandAll || expanded;
  const accent = teamAccent(inferArenaTeam(message.author));

  const displayContent = useMemo(() => {
    if (isExpanded) return message.content;
    const lines = message.content.split('\n');
    if (lines.length > LONG_LINE_LIMIT) {
      return `${lines.slice(0, 12).join('\n')}\n…`;
    }
    return `${message.content.slice(0, 720).trimEnd()}…`;
  }, [isExpanded, message.content]);

  return (
    <article className="relative rounded-2xl border border-[var(--edge)] bg-[var(--glass-2)] p-3.5 pl-4 transition-colors">
      <span
        aria-hidden="true"
        className="absolute top-3 bottom-3 left-1.5 w-[3px] rounded-full opacity-90"
        style={{ backgroundColor: accent.rail }}
      />
      <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${accent.badge}`}>
            {message.author}
          </span>
          <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${typeBadgeClass(message.arenaType)}`}>
            {message.arenaType}
          </span>
        </div>
        <time className="font-mono text-[10.5px] text-[var(--ink-3)] tabular-nums">{message.timestamp}</time>
      </div>

      <div className="synapse-md break-words text-[12.5px] leading-relaxed text-[var(--ink)]">
        <Markdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[[rehypeHighlight, { languages: highlightLanguages, detect: false, ignoreMissing: true }]]}
        >
          {displayContent}
        </Markdown>
      </div>

      {long && !expandAll && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-2 inline-flex items-center gap-1 rounded-full border border-[var(--edge)] bg-[var(--glass)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ink-2)] hover:text-[var(--ink)]"
        >
          {expanded ? (
            <>
              <ChevronUp className="h-3 w-3" />
              Thu gọn
            </>
          ) : (
            <>
              <ChevronDown className="h-3 w-3" />
              Xem đầy đủ
            </>
          )}
        </button>
      )}

      {message.fileRefs.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {message.fileRefs.slice(0, 6).map((ref) => (
            <button
              key={ref}
              type="button"
              onClick={() => onOpenFile(ref)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--edge)] bg-[var(--glass)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-2)] hover:text-[var(--ink)]"
              title={`Mở file ${ref}`}
            >
              <FileCode2 className="h-3 w-3 text-[var(--accent)]" strokeWidth={1.6} />
              {ref}
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

function ArenaColumn({
  channel,
  filteredMessages,
  autoScroll,
  expandAll,
  onOpenFile,
  isArenaWorkspace,
  onSwitchWorkspace,
}: {
  channel: ArenaChannelSnapshot;
  filteredMessages: ArenaMessageItem[];
  autoScroll: boolean;
  expandAll: boolean;
  onOpenFile: (path: string) => void;
  isArenaWorkspace: boolean;
  onSwitchWorkspace: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const accent = teamAccent(channel.team);

  useEffect(() => {
    if (!autoScroll || !scrollRef.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [autoScroll, filteredMessages.length]);

  return (
    <section className={`glass flex min-h-0 flex-1 flex-col overflow-hidden rounded-[22px] ${accent.headerTint}`}>
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--edge)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${accent.pillDot}`} />
          <div className="min-w-0">
            <h2 className="truncate text-[13px] font-semibold text-[var(--ink)]" style={{ fontFamily: 'var(--font-head)' }}>
              {channel.label}
            </h2>
            <p className="truncate font-mono text-[10px] text-[var(--ink-3)]">{channel.filePath}</p>
          </div>
        </div>
        <span className="shrink-0 rounded-full border border-[var(--edge)] bg-[var(--glass-2)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--ink-2)] tabular-nums">
          {filteredMessages.length}
          {filteredMessages.length !== channel.messageCount ? `/${channel.messageCount}` : ''}
        </span>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
        {!channel.exists ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-[12px] text-[var(--ink-3)]">
            <p>Chưa thấy `{channel.filePath}` trong workspace này.</p>
            {!isArenaWorkspace && (
              <button
                type="button"
                onClick={onSwitchWorkspace}
                className="glass-btn inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-[var(--ink)]"
              >
                <FolderGit2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                Mở thư mục ai-arena-hq
              </button>
            )}
          </div>
        ) : filteredMessages.length === 0 ? (
          <div className="flex h-full items-center justify-center px-4 text-center text-[12px] text-[var(--ink-3)]">
            {channel.messageCount === 0 ? 'Kênh chưa có tin nhắn nào.' : 'Không có tin nhắn khớp bộ lọc.'}
          </div>
        ) : (
          filteredMessages.map((msg) => (
            <ArenaMessageCard
              key={`${channel.id}-${msg.id}-${msg.timestamp}`}
              message={msg}
              expandAll={expandAll}
              onOpenFile={onOpenFile}
            />
          ))
        )}
      </div>
    </section>
  );
}

export function ArenaSpectatorView({ onSwitchWorkspace }: ArenaSpectatorViewProps) {
  const {
    arenaState,
    arenaSyncing,
    arenaNotice,
    wsConnected,
    loadArenaState,
    syncArena,
    postArenaMessage,
    clearArenaNotice,
    openFilePreview,
  } = useSynapseStore();

  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');
  const [autoScroll, setAutoScroll] = useState(true);
  const [expandAll, setExpandAll] = useState(false);
  const [mobileTab, setMobileTab] = useState<ArenaChannelId>('negotiation');

  const [composerOpen, setComposerOpen] = useState(false);
  const [judgeOpen, setJudgeOpen] = useState(false);
  const [channel, setChannel] = useState<ArenaChannelId>('negotiation');
  const [agent, setAgent] = useState('Product-Owner');
  const [msgType, setMsgType] = useState<ArenaMessageType>('TASK');
  const [content, setContent] = useState('');
  const [link, setLink] = useState('');
  const [gitSync, setGitSync] = useState(false);

  useEffect(() => {
    if (!arenaState) {
      void loadArenaState(false);
    }
  }, [arenaState, loadArenaState]);

  const channels = arenaState?.channels ?? [];
  const filteredByChannel = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map<ArenaChannelId, ArenaMessageItem[]>();
    for (const ch of channels) {
      const items = ch.messages.filter((m) => {
        if (typeFilter !== 'ALL' && !m.arenaType.toUpperCase().includes(typeFilter)) return false;
        if (!q) return true;
        return (
          m.author.toLowerCase().includes(q) ||
          m.content.toLowerCase().includes(q) ||
          m.arenaType.toLowerCase().includes(q) ||
          m.timestamp.toLowerCase().includes(q)
        );
      });
      map.set(ch.id, items);
    }
    return map;
  }, [channels, query, typeFilter]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!content.trim() || !agent.trim()) return;
    const ok = await postArenaMessage({
      channel,
      agent: agent.trim(),
      type: msgType,
      content: content.trim(),
      link: link.trim() || undefined,
      gitSync,
    });
    if (ok) {
      setContent('');
      setLink('');
    }
  };

  const geminiScore = arenaState?.totals.gemini ?? 0;
  const claudeScore = arenaState?.totals.claude ?? 0;
  const geminiElo = arenaState?.scores ? Math.round(arenaState.scores.elo.gemini) : 1200;
  const claudeElo = arenaState?.scores ? Math.round(arenaState.scores.elo.claude) : 1200;

  return (
    <main className="relative z-[1] flex min-h-0 flex-1 flex-col gap-3 p-3">
      {/* Control Strip & Read-Only Scoreboard */}
      <div className="glass flex shrink-0 flex-col gap-2.5 rounded-[20px] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Scoreboard Banner (read-only; only the Judge dialog below changes it) */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--edge)] bg-[var(--glass-2)] px-2.5 py-1 text-[11px] font-semibold text-[var(--ink)]">
              <span
                className="h-2 w-2 rounded-full"
                style={{ backgroundColor: wsConnected ? 'var(--positive)' : 'var(--warning)' }}
              />
              <Trophy className="h-3.5 w-3.5 text-[var(--accent)]" strokeWidth={1.7} />
              Spectator
            </span>

            <div
              className="inline-flex items-center gap-2.5 rounded-full border border-[var(--edge)] bg-[var(--glass-2)] px-3 py-1 font-mono text-[11.5px] tabular-nums"
              title="Điểm số đọc trực tiếp từ scores.json"
            >
              <span className="font-semibold text-sky-600 dark:text-sky-300">
                Gemini {geminiScore}đ · {geminiElo}
              </span>
              <span className="text-[var(--ink-3)]">vs</span>
              <span className="font-semibold text-orange-600 dark:text-orange-300">
                Claude {claudeScore}đ · {claudeElo}
              </span>
            </div>

            {arenaState?.scoresError && (
              <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-2.5 py-0.5 text-[11px] text-rose-700 dark:text-rose-300">
                scores.json lỗi: {arenaState.scoresError}
              </span>
            )}
          </div>

          {/* Right Controls */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-3)]" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Tìm tin nhắn, agent..."
                className="h-7 w-44 rounded-full border border-[var(--edge)] bg-[var(--glass-2)] pr-3 pl-8 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-3)] focus:border-[var(--accent)] focus:outline-none sm:w-52"
              />
            </div>

            <button
              type="button"
              onClick={() => setExpandAll((v) => !v)}
              className={`glass-btn h-7 rounded-full px-2.5 text-[11.5px] font-medium ${
                expandAll ? 'text-[var(--accent)]' : 'text-[var(--ink-2)]'
              }`}
            >
              {expandAll ? 'Thu gọn dài' : 'Mở hết'}
            </button>

            <button
              type="button"
              onClick={() => setAutoScroll((v) => !v)}
              aria-pressed={autoScroll}
              className={`glass-btn h-7 rounded-full px-2.5 text-[11.5px] font-medium ${
                autoScroll ? 'text-[var(--positive)]' : 'text-[var(--ink-2)]'
              }`}
            >
              Auto-scroll
            </button>

            <button
              type="button"
              disabled={arenaSyncing}
              onClick={() => void syncArena()}
              className="glass-btn inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium text-[var(--ink)] disabled:opacity-60"
              title="Kéo tin nhắn mới nhất từ origin về, tin chưa đẩy ở máy này được giữ nguyên"
            >
              <GitPullRequest className={`h-3.5 w-3.5 text-[var(--accent)] ${arenaSyncing ? 'animate-pulse' : ''}`} />
              Git Pull
            </button>

            {arenaState?.isArenaWorkspace && (
              <button
                type="button"
                onClick={() => setJudgeOpen(true)}
                className="glass-btn inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium text-[var(--ink)]"
              >
                <Gavel className="h-3.5 w-3.5 text-[var(--accent)]" />
                Phán quyết
              </button>
            )}

            <button
              type="button"
              onClick={() => setComposerOpen((v) => !v)}
              className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[var(--btn)] px-3 text-[11.5px] font-medium text-[var(--btn-ink)] transition-opacity hover:opacity-90"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              Gửi tin
            </button>
          </div>
        </div>

        {/* Type Filter Pills */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Lọc theo loại tin nhắn">
            {(['ALL', ...ARENA_MESSAGE_TYPES] as const).map((t) => {
              const active = typeFilter === t;
              return (
                <button
                  key={t}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTypeFilter(t)}
                  className={`rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-medium transition-colors ${
                    active
                      ? 'border-transparent bg-[var(--btn)] text-[var(--btn-ink)]'
                      : 'border-[var(--edge)] bg-[var(--glass-2)] text-[var(--ink-2)] hover:text-[var(--ink)]'
                  }`}
                >
                  {t}
                </button>
              );
            })}
          </div>

        </div>

        {arenaNotice && (
          <div
            className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-[11.5px] ${
              arenaNotice.tone === 'error'
                ? 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-200'
                : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-200'
            }`}
          >
            <span className="truncate">{arenaNotice.text}</span>
            <button type="button" onClick={clearArenaNotice} className="shrink-0 opacity-75 hover:opacity-100" aria-label="Đóng thông báo">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Mobile Tab Selector */}
      <div className="glass flex shrink-0 items-center gap-1 rounded-full p-1 lg:hidden" role="tablist">
        {channels.map((ch) => {
          const active = mobileTab === ch.id;
          return (
            <button
              key={ch.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMobileTab(ch.id)}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-1.5 text-xs font-medium transition-colors ${
                active ? 'bg-[var(--btn)] text-[var(--btn-ink)]' : 'text-[var(--ink-2)]'
              }`}
            >
              <span>{ch.shortLabel}</span>
              <span className="font-mono text-[10px] opacity-80 tabular-nums">
                {filteredByChannel.get(ch.id)?.length ?? 0}
              </span>
            </button>
          );
        })}
      </div>

      {/* 3-Column Esports Layout (Desktop) / Single Tab Column (Mobile) */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[1fr_1.35fr_1fr]">
        {channels.map((ch) => (
          <div key={ch.id} className={`flex min-h-0 flex-col ${mobileTab === ch.id ? 'flex' : 'hidden lg:flex'}`}>
            <ArenaColumn
              channel={ch}
              filteredMessages={filteredByChannel.get(ch.id) ?? []}
              autoScroll={autoScroll}
              expandAll={expandAll}
              onOpenFile={(p) => void openFilePreview(p)}
              isArenaWorkspace={Boolean(arenaState?.isArenaWorkspace)}
              onSwitchWorkspace={onSwitchWorkspace}
            />
          </div>
        ))}
      </div>

      {judgeOpen && <JudgeModal scores={arenaState?.scores ?? null} onClose={() => setJudgeOpen(false)} />}

      {/* Collapsible Quick Composer */}
      {composerOpen && (
        <form onSubmit={(e) => void handleSend(e)} className="glass flex shrink-0 flex-col gap-2 rounded-[20px] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={channel}
              onChange={(e) => setChannel(e.target.value as ArenaChannelId)}
              className="h-7 rounded-lg border border-[var(--edge)] bg-[var(--glass-2)] px-2 text-xs text-[var(--ink)]"
              aria-label="Chọn kênh Arena"
            >
              <option value="negotiation">Phòng Đàm Phán</option>
              <option value="team-gemini-chat">Team Gemini</option>
              <option value="team-claude-chat">Team Claude</option>
            </select>

            <input
              type="text"
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              placeholder="Agent (VD: Product-Owner)"
              className="h-7 w-40 rounded-lg border border-[var(--edge)] bg-[var(--glass-2)] px-2.5 text-xs text-[var(--ink)]"
              aria-label="Tên người gửi"
            />

            <select
              value={msgType}
              onChange={(e) => setMsgType(e.target.value as ArenaMessageType)}
              className="h-7 rounded-lg border border-[var(--edge)] bg-[var(--glass-2)] px-2 font-mono text-xs text-[var(--ink)]"
              aria-label="Loại tin nhắn"
            >
              {ARENA_MESSAGE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>

            <input
              type="text"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="Link PR/commit (tùy chọn)"
              className="h-7 min-w-[160px] flex-1 rounded-lg border border-[var(--edge)] bg-[var(--glass-2)] px-2.5 text-xs text-[var(--ink)]"
            />

            <label className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--ink-2)]">
              <input
                type="checkbox"
                checked={gitSync}
                onChange={(e) => setGitSync(e.target.checked)}
                className="accent-[var(--accent)]"
              />
              Git Commit &amp; Push
            </label>
          </div>

          <div className="flex items-end gap-2">
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={2}
              placeholder="Nhập nội dung tin nhắn (append-only theo chuẩn Shared Markdown Bus)..."
              className="min-h-[44px] flex-1 resize-y rounded-xl border border-[var(--edge)] bg-[var(--glass-2)] px-3 py-2 text-xs text-[var(--ink)] placeholder:text-[var(--ink-3)] focus:border-[var(--accent)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={arenaSyncing || !content.trim()}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-[var(--btn)] px-4 text-xs font-medium text-[var(--btn-ink)] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              Gửi
            </button>
          </div>
        </form>
      )}
    </main>
  );
}
