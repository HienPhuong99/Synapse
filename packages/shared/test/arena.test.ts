import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ARENA_CHANNELS,
  appendArenaMessageRaw,
  appendMessageRaw,
  computeArenaScoreTotals,
  computeNextElo,
  createDefaultArenaScores,
  formatArenaMessage,
  isArenaCommsPath,
  isBoardFilePath,
  isChatMdFilename,
  parseChatMd,
  resolveArenaChannel,
  validateArenaScores,
} from '../src/index.js';

describe('Arena Shared Markdown Bus & scores.json schema', () => {
  it('enforces strict allowlist for Arena comms paths without breaking chat.md', () => {
    assert.equal(ARENA_CHANNELS.length, 3);
    assert.equal(isArenaCommsPath('comms/negotiation.md'), true);
    assert.equal(isArenaCommsPath('comms\\team-gemini-chat.md'), true);
    assert.equal(isArenaCommsPath('./comms/team-claude-chat.md'), true);
    assert.equal(isArenaCommsPath('COMMS/NEGOTIATION.MD'), true);

    assert.equal(isArenaCommsPath('comms/random.md'), false);
    assert.equal(isArenaCommsPath('../comms/negotiation.md'), false);
    assert.equal(isArenaCommsPath('docs/comms/negotiation.md'), false);
    assert.equal(isArenaCommsPath('package.json'), false);
    assert.equal(isArenaCommsPath('chat.md'), false);

    assert.equal(isChatMdFilename('chat.md'), true);
    assert.equal(isChatMdFilename('comms/negotiation.md'), false);
    assert.equal(isBoardFilePath('chat.md'), true);
    assert.equal(isBoardFilePath('comms/negotiation.md'), true);
    assert.equal(isBoardFilePath('README.md'), false);

    assert.equal(resolveArenaChannel('negotiation'), 'negotiation');
    assert.equal(resolveArenaChannel('comms/team-gemini-chat.md'), 'team-gemini-chat');
    assert.equal(resolveArenaChannel('TEAM-CLAUDE-CHAT'), 'team-claude-chat');
    assert.equal(resolveArenaChannel('comms/../scores.json'), null);
    assert.equal(resolveArenaChannel('arbitrary'), null);
  });

  it('parses multi-line Arena negotiation logs with tables, H3 headings, and fenced code blocks', () => {
    const sample = [
      '# 🤝 AI ARENA — PHÒNG ĐÀM PHÁN',
      '',
      '---',
      '',
      '[2026-12-23 23:01] [Gemini-Alpha] [PROPOSAL] -> Đề xuất Match 00 & Mùa 1:',
      '',
      '### 1. Bảng repo',
      '| # | Repo |',
      '| :-: | :--- |',
      '| 1 | `pccc24-wp` |',
      '',
      '```md',
      '[2026-12-23 23:02] [FakeAgent] [DISPUTE] -> Should NOT split inside fence!',
      '```',
      '',
      '[2026-12-23 23:03] [Claude-Prime] [TYPE: AGREE] -> Đồng ý chốt 4 repo `phone-shop` và `DoGia`.',
      '',
      '[2026-12-23 23:08] [Gemini-Beta] [DONE] -> Hoàn tất v1!',
      '',
    ].join('\n');

    const doc = parseChatMd(sample, 'comms/negotiation.md');
    assert.equal(doc.meta.schema, 'arena-md/v1');
    assert.equal(doc.meta.title, '🤝 AI ARENA — PHÒNG ĐÀM PHÁN');
    assert.equal(doc.messages.length, 3);

    assert.equal(doc.messages[0].author, 'Gemini-Alpha');
    assert.equal(doc.messages[0].timestamp, '2026-12-23 23:01');
    assert.equal(doc.messages[0].meta?.arenaType, 'PROPOSAL');
    assert.match(doc.messages[0].content, /### 1\. Bảng repo/);
    assert.match(doc.messages[0].content, /FakeAgent/);

    assert.equal(doc.messages[1].author, 'Claude-Prime');
    assert.equal(doc.messages[1].meta?.arenaType, 'AGREE');

    assert.equal(doc.messages[2].author, 'Gemini-Beta');
    assert.equal(doc.messages[2].meta?.arenaType, 'DONE');
    assert.equal(doc.messages[2].content, 'Hoàn tất v1!');

    const geminiAgent = doc.meta.agents.find((a) => a.id === 'gemini-alpha');
    const claudeAgent = doc.meta.agents.find((a) => a.id === 'claude-prime');
    assert.equal(geminiAgent?.color, '#38bdf8');
    assert.equal(claudeAgent?.color, '#fb923c');
  });

  it('appends Arena messages cleanly while preserving existing bytes and CRLF', () => {
    const initial = '# Team Gemini\r\n\r\n[2026-12-23 23:01] [Gemini-Alpha] [TASK] -> Kiểm tra repo.\r\n';
    const next = appendArenaMessageRaw(initial, {
      agent: 'Gemini-Beta',
      type: 'DONE',
      timestamp: '2026-12-24 08:15',
      content: 'Đã mở PR Match 00 v1.',
      link: 'https://github.com/HienPhuong99/Synapse/pull/1',
    });

    assert.ok(next.startsWith(initial.trimEnd()));
    assert.ok(next.includes('\r\n\r\n[2026-12-24 08:15] [Gemini-Beta] [DONE] -> Đã mở PR Match 00 v1. — https://github.com/HienPhuong99/Synapse/pull/1\r\n'));

    const viaGeneric = appendMessageRaw(initial, {
      id: 'arena_002',
      author: 'Gemini-Beta',
      timestamp: '2026-12-24 08:20',
      content: 'Cập nhật test.',
      meta: { id: 'arena_002', arenaType: 'REVIEW' },
      mentions: [],
      fileRefs: [],
    });
    assert.match(viaGeneric, /\[2026-12-24 08:20\] \[Gemini-Beta\] \[REVIEW\] -> Cập nhật test\./);

    assert.throws(() => formatArenaMessage({ agent: '../evil', type: 'TASK', content: 'x' }));
    assert.throws(() => formatArenaMessage({ agent: 'Gemini-Beta', type: 'INVALID' as any, content: 'x' }));
    assert.throws(() => formatArenaMessage({ agent: 'Gemini-Beta', type: 'DONE', content: '   ' }));
  });

  it('validates scores.json schema and computes Elo K=32 matching arena-dashboard.html', () => {
    const def = createDefaultArenaScores();
    assert.deepEqual(def, {
      elo: { gemini: 1200, claude: 1200 },
      wins: { gemini: 0, claude: 0 },
      entries: [],
    });

    const parsed = validateArenaScores({
      elo: { gemini: 1216, claude: 1184 },
      wins: { gemini: 1, claude: 0 },
      entries: [
        {
          id: '1700000000',
          time: '08:30 24/12/2026',
          team: 'gemini',
          repo: 'Synapse',
          reason: 'Match 00 v1',
          points: 45,
        },
        {
          id: '1700000001',
          time: '08:40 24/12/2026',
          team: 'claude',
          repo: 'Synapse',
          reason: 'Review bug',
          points: 15,
        },
      ],
    });
    assert.deepEqual(computeArenaScoreTotals(parsed), { gemini: 45, claude: 15 });
    assert.deepEqual(computeNextElo(1200, 1200, 'gemini'), { gemini: 1216, claude: 1184 });
    assert.deepEqual(computeNextElo(1200, 1200, 'claude'), { gemini: 1184, claude: 1216 });
    assert.deepEqual(computeNextElo(1200, 1200, 'draw'), { gemini: 1200, claude: 1200 });

    assert.throws(() => validateArenaScores(null));
    assert.throws(() => validateArenaScores({ elo: { gemini: '1200', claude: 1200 }, wins: { gemini: 0, claude: 0 }, entries: [] }));
    assert.throws(() =>
      validateArenaScores({
        elo: { gemini: 1200, claude: 1200 },
        wins: { gemini: 0, claude: 0 },
        entries: [{ id: '1', time: 't', team: 'other', repo: 'r', reason: 'x', points: 5 }],
      })
    );
  });
});
