export type ArenaChannelId = 'team-gemini-chat' | 'negotiation' | 'team-claude-chat';

export type ArenaTeam = 'gemini' | 'claude';

export interface ArenaChannelMeta {
  id: ArenaChannelId;
  filePath: string;
  label: string;
  shortLabel: string;
  team: ArenaTeam | 'shared';
}

export const ARENA_CHANNELS: readonly ArenaChannelMeta[] = [
  {
    id: 'team-gemini-chat',
    filePath: 'comms/team-gemini-chat.md',
    label: 'Team Gemini',
    shortLabel: 'Gemini',
    team: 'gemini',
  },
  {
    id: 'negotiation',
    filePath: 'comms/negotiation.md',
    label: 'Phòng Đàm Phán',
    shortLabel: 'Đàm phán',
    team: 'shared',
  },
  {
    id: 'team-claude-chat',
    filePath: 'comms/team-claude-chat.md',
    label: 'Team Claude',
    shortLabel: 'Claude',
    team: 'claude',
  },
] as const;

export const ARENA_MESSAGE_TYPES = [
  'TASK',
  'PROPOSAL',
  'REVIEW',
  'DISPUTE',
  'AGREE',
  'HANDOFF',
  'DONE',
] as const;

export type ArenaMessageType = (typeof ARENA_MESSAGE_TYPES)[number];

export const ARENA_ELO_K = 32;
export const ARENA_DEFAULT_ELO = 1200;

export interface ArenaScoreEntry {
  id: string;
  time: string;
  team: ArenaTeam;
  repo: string;
  reason: string;
  points: number;
}

export interface ArenaScoresData {
  elo: {
    gemini: number;
    claude: number;
  };
  wins: {
    gemini: number;
    claude: number;
  };
  entries: ArenaScoreEntry[];
}

export interface ArenaMessageItem {
  id: string;
  author: string;
  timestamp: string;
  arenaType: string;
  content: string;
  mentions: string[];
  fileRefs: string[];
}

export interface ArenaChannelSnapshot {
  id: ArenaChannelId;
  filePath: string;
  label: string;
  shortLabel: string;
  team: ArenaTeam | 'shared';
  exists: boolean;
  messageCount: number;
  updatedAt: string | null;
  messages: ArenaMessageItem[];
}

export interface ArenaStatePayload {
  workspaceRoot: string;
  isArenaWorkspace: boolean;
  channels: ArenaChannelSnapshot[];
  scores: ArenaScoresData | null;
  scoresError: string | null;
  totals: {
    gemini: number;
    claude: number;
  };
}

export interface ArenaMessageInput {
  agent: string;
  type: ArenaMessageType;
  content: string;
  timestamp?: string;
  link?: string;
}

const CHANNEL_BY_ID = new Map<ArenaChannelId, ArenaChannelMeta>(
  ARENA_CHANNELS.map((c) => [c.id, c])
);
const CHANNEL_BY_PATH = new Map<string, ArenaChannelMeta>(
  ARENA_CHANNELS.map((c) => [c.filePath.toLowerCase(), c])
);
const VALID_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const VALID_TYPE_SET = new Set<string>(ARENA_MESSAGE_TYPES);

export const ARENA_HEADING_RE =
  /^\[(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:\s*[+-]\d{2}:?\d{2}|Z)?)?)\]\s+\[([^\]]+)\]\s+\[(?:TYPE:\s*)?([^\]]+)\]\s*(?:->|→)\s*(.*)$/;

export function normalizeRelPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .trim();
}

export function isArenaCommsPath(fileNameOrPath: string): boolean {
  const norm = normalizeRelPath(fileNameOrPath);
  if (!norm || norm.includes('..') || norm.includes('\0')) return false;
  return CHANNEL_BY_PATH.has(norm.toLowerCase());
}

export function resolveArenaChannel(channelOrPath: string): ArenaChannelId | null {
  const trimmed = channelOrPath.trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\0')) return null;

  const byId = CHANNEL_BY_ID.get(trimmed.toLowerCase() as ArenaChannelId);
  if (byId) return byId.id;

  const norm = normalizeRelPath(trimmed).toLowerCase();
  const byPath = CHANNEL_BY_PATH.get(norm);
  return byPath ? byPath.id : null;
}

export function getArenaChannelMeta(id: ArenaChannelId): ArenaChannelMeta {
  const meta = CHANNEL_BY_ID.get(id);
  if (!meta) {
    throw new Error(`Invalid Arena channel: ${id}`);
  }
  return meta;
}

export function isValidArenaAgent(agent: string): boolean {
  return VALID_AGENT_RE.test(agent.trim());
}

export function isValidArenaMessageType(type: string): type is ArenaMessageType {
  return VALID_TYPE_SET.has(type.trim().toUpperCase());
}

export function inferArenaTeam(agent: string): ArenaTeam | 'judge' | 'other' {
  const lower = agent.trim().toLowerCase();
  if (lower.startsWith('gemini')) return 'gemini';
  if (lower.startsWith('claude')) return 'claude';
  if (
    lower === 'human' ||
    lower === 'user' ||
    lower === 'po' ||
    lower === 'owner' ||
    lower.includes('product-owner') ||
    lower.includes('judge')
  ) {
    return 'judge';
  }
  return 'other';
}

export interface ParsedArenaHeading {
  id: string;
  author: string;
  timestamp: string;
  arenaType: string;
  firstLine: string;
}

export function parseArenaHeading(line: string, fallbackIndex: number): ParsedArenaHeading | null {
  const match = line.match(ARENA_HEADING_RE);
  if (!match) return null;

  const timestamp = match[1].trim();
  const author = match[2].trim();
  const rawType = match[3].trim();
  const firstLine = match[4] ?? '';

  if (!author) return null;

  // Allow composite types such as "TASK/HANDOFF/DONE" when reading existing logs,
  // normalized cleanly to uppercase.
  const arenaType = rawType.toUpperCase();

  return {
    id: `arena_${String(fallbackIndex).padStart(3, '0')}`,
    author,
    timestamp,
    arenaType,
    firstLine,
  };
}

export function formatArenaTimestamp(dateOrIso?: Date | string): string {
  if (typeof dateOrIso === 'string') {
    const trimmed = dateOrIso.trim();
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(trimmed)) {
      return trimmed;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return formatArenaTimestamp(parsed);
    }
    return trimmed;
  }

  const d = dateOrIso ?? new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatArenaMessage(input: ArenaMessageInput): string {
  const agent = input.agent.trim();
  if (!isValidArenaAgent(agent)) {
    throw new Error(`Invalid Arena agent name: "${input.agent}"`);
  }

  const type = input.type.trim().toUpperCase();
  if (!isValidArenaMessageType(type)) {
    throw new Error(`Invalid Arena message type: "${input.type}"`);
  }

  const content = input.content.replace(/\r\n/g, '\n').trim();
  if (!content) {
    throw new Error('Arena message content must not be empty');
  }

  const ts = formatArenaTimestamp(input.timestamp);
  const link = input.link?.replace(/[\r\n]+/g, ' ').trim();
  const body = link ? `${content} — ${link}` : content;

  return `[${ts}] [${agent}] [${type}] -> ${body}`;
}

export function appendArenaMessageRaw(raw: string, input: ArenaMessageInput): string {
  const formatted = formatArenaMessage(input);
  const hasCrlf = raw.includes('\r\n');
  const normalized = raw.replace(/\r\n/g, '\n');
  const head = normalized.trimEnd();
  const next = `${head}${head ? '\n\n' : ''}${formatted}\n`;
  return hasCrlf ? next.replace(/\n/g, '\r\n') : next;
}

export function createDefaultArenaScores(): ArenaScoresData {
  return {
    elo: { gemini: ARENA_DEFAULT_ELO, claude: ARENA_DEFAULT_ELO },
    wins: { gemini: 0, claude: 0 },
    entries: [],
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function validateArenaScores(input: unknown): ArenaScoresData {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('scores.json must be a JSON object');
  }
  const obj = input as Record<string, unknown>;

  if (!obj.elo || typeof obj.elo !== 'object' || Array.isArray(obj.elo)) {
    throw new Error('scores.json missing elo object');
  }
  const eloObj = obj.elo as Record<string, unknown>;
  if (!isFiniteNumber(eloObj.gemini) || !isFiniteNumber(eloObj.claude)) {
    throw new Error('scores.json elo.gemini and elo.claude must be finite numbers');
  }

  if (!obj.wins || typeof obj.wins !== 'object' || Array.isArray(obj.wins)) {
    throw new Error('scores.json missing wins object');
  }
  const winsObj = obj.wins as Record<string, unknown>;
  if (!isFiniteNumber(winsObj.gemini) || !isFiniteNumber(winsObj.claude)) {
    throw new Error('scores.json wins.gemini and wins.claude must be finite numbers');
  }

  if (!Array.isArray(obj.entries)) {
    throw new Error('scores.json entries must be an array');
  }

  const entries: ArenaScoreEntry[] = obj.entries.map((rawEntry, index) => {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error(`scores.json entries[${index}] must be an object`);
    }
    const e = rawEntry as Record<string, unknown>;
    if (typeof e.id !== 'string' || !e.id.trim()) {
      throw new Error(`scores.json entries[${index}].id must be a non-empty string`);
    }
    if (typeof e.time !== 'string' || !e.time.trim()) {
      throw new Error(`scores.json entries[${index}].time must be a non-empty string`);
    }
    if (e.team !== 'gemini' && e.team !== 'claude') {
      throw new Error(`scores.json entries[${index}].team must be "gemini" or "claude"`);
    }
    if (e.repo !== undefined && typeof e.repo !== 'string') {
      throw new Error(`scores.json entries[${index}].repo must be a string`);
    }
    if (typeof e.reason !== 'string' || !e.reason.trim()) {
      throw new Error(`scores.json entries[${index}].reason must be a non-empty string`);
    }
    if (!isFiniteNumber(e.points)) {
      throw new Error(`scores.json entries[${index}].points must be a finite number`);
    }
    return {
      id: e.id,
      time: e.time,
      team: e.team,
      repo: typeof e.repo === 'string' ? e.repo : '',
      reason: e.reason,
      points: e.points,
    };
  });

  return {
    elo: { gemini: eloObj.gemini, claude: eloObj.claude },
    wins: { gemini: winsObj.gemini, claude: winsObj.claude },
    entries,
  };
}

export function computeNextElo(
  geminiElo: number,
  claudeElo: number,
  winner: ArenaTeam | 'draw',
  k = ARENA_ELO_K
): { gemini: number; claude: number } {
  const ea = 1 / (1 + Math.pow(10, (claudeElo - geminiElo) / 400));
  const eb = 1 - ea;
  const sa = winner === 'gemini' ? 1 : winner === 'draw' ? 0.5 : 0;
  const sb = winner === 'claude' ? 1 : winner === 'draw' ? 0.5 : 0;

  return {
    gemini: Math.round(geminiElo + k * (sa - ea)),
    claude: Math.round(claudeElo + k * (sb - eb)),
  };
}

export function computeArenaScoreTotals(scores: ArenaScoresData | null): {
  gemini: number;
  claude: number;
} {
  if (!scores) return { gemini: 0, claude: 0 };
  let gemini = 0;
  let claude = 0;
  for (const entry of scores.entries) {
    if (entry.team === 'gemini') gemini += entry.points;
    else claude += entry.points;
  }
  return { gemini, claude };
}
