import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  ARENA_CHANNELS,
  appendArenaMessageRaw,
  applyArenaVerdict,
  compactChatMdRaw,
  computeArenaScoreTotals,
  createDefaultArenaScores,
  extractInsights,
  getArenaChannelMeta,
  isArenaCommsPath,
  isValidArenaAgent,
  isValidArenaMessageType,
  parseArenaVerdict,
  resolveArenaChannel,
  serializeChatMd,
  validateArenaScores,
  type AgentConfig,
  type ArenaChannelSnapshot,
  type ArenaMessageType,
  type ArenaScoresData,
  type ArenaStatePayload,
  type ChatDocument,
  type OrchestrationMode,
  type PresenceIngestPayload,
  type ProviderSettings,
  type WsServerEvent,
} from '@synapse/shared';
import { canPublishArena, commitAndPushArenaFile, publishArenaScores, publishedArenaScores, pullArenaComms } from './arena/gitSync.js';
import { registerMcpRoute } from './mcp/server.js';
import { getWorkspaceFileTree, readSafeWorkspaceFile } from './orchestrator/context.js';
import { ConversationOrchestrator } from './orchestrator/engine.js';
import { readWorkspaceGitDiff, readWorktreeGitDiff } from './orchestrator/gitDiff.js';
import { WorktreeError, WorktreeManager } from './orchestrator/worktrees.js';
import { PresenceStore } from './presence/store.js';
import { WorkspaceSync } from './sync/watcher.js';

export interface CreateServerOptions {
  workspaceRoot: string;
  webDistDir?: string;
}

export async function createSynapseServer(options: CreateServerOptions): Promise<{
  app: FastifyInstance;
  sync: WorkspaceSync;
  orchestrator: ConversationOrchestrator;
  worktrees: WorktreeManager;
}> {
  const app = Fastify({ logger: false });
  // No CORS: the UI is same-origin (built) or proxied by Vite (dev). Reject anything a
  // foreign web page or a DNS-rebinding host could send, including the /ws upgrade.
  // ponytail: loopback hostname check only, any local port passes; add a session token if other local apps are untrusted.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (!isLoopbackHost(req.headers.host) || (origin && !isLoopbackHost(hostOf(origin)))) {
      return reply.code(403).send({ error: 'Forbidden origin' });
    }
  });
  await app.register(websocket);

  const clients = new Set<WebSocket>();
  const broadcast = (event: WsServerEvent) => {
    const payload = JSON.stringify(event);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        ws.send(payload);
      }
    }
  };

  const presence = new PresenceStore(broadcast);
  let sync: WorkspaceSync;
  let orchestrator: ConversationOrchestrator;
  let worktrees: WorktreeManager;

  const initWorkspace = async (rootDir: string) => {
    const nextSync = new WorkspaceSync(rootDir);
    const nextWorktrees = new WorktreeManager(rootDir);
    const nextOrch = new ConversationOrchestrator(nextSync, broadcast, presence, nextWorktrees);
    await nextOrch.loadSettings();

    nextSync.on('updated', ({ document, insights, source }) => {
      broadcast({ type: 'session:updated', document, insights, source });
      broadcast({ type: 'sessions:list', sessions: nextSync.listSessions() });
    });

    nextSync.on('removed', (filePath) => {
      broadcast({ type: 'session:removed', filePath });
      broadcast({ type: 'sessions:list', sessions: nextSync.listSessions() });
    });

    await nextSync.start();
    sync = nextSync;
    worktrees = nextWorktrees;
    orchestrator = nextOrch;
  };

  await initWorkspace(options.workspaceRoot);
  registerMcpRoute(app, () => sync);

  app.get('/ws', { websocket: true }, (socket) => {
    clients.add(socket);
    socket.send(JSON.stringify({ type: 'sessions:list', sessions: sync.listSessions() } satisfies WsServerEvent));
    socket.send(JSON.stringify({ type: 'presence:snapshot', presences: presence.list() } satisfies WsServerEvent));
    socket.on('close', () => {
      clients.delete(socket);
    });
  });

  app.get('/api/presence', async () => ({
    presences: presence.list(),
  }));

  app.post<{ Body: PresenceIngestPayload }>('/api/presence', async (req, reply) => {
    const body = req.body;
    if (!body || typeof body.agent !== 'string' || !body.agent.trim() || typeof body.event !== 'string') {
      return reply.code(400).send({ error: 'Missing agent or event' });
    }
    // Hooks are global per agent install; only show agents working inside the watched workspace or its worktrees.
    if (
      body.workspaceRoot &&
      !isInsideDir(sync.workspaceRoot, body.workspaceRoot) &&
      !worktrees.isRegisteredPath(body.workspaceRoot)
    ) {
      return { ok: true, ignored: 'other workspace' };
    }
    const updated = presence.ingest(body, sync.getAllDocuments());
    if (updated.status === 'needs_approval') {
      orchestrator.notifyUser(
        `Synapse · Cần bạn duyệt (@${updated.agentId})`,
        updated.detail || 'Agent đang chờ xác nhận.',
        'warn'
      );
    }
    return { ok: true, presence: updated };
  });

  app.get('/api/health', async () => ({
    ok: true,
    workspaceRoot: sync.workspaceRoot,
    sessionsCount: sync.listSessions().length,
  }));

  app.get('/api/workspace', async () => ({
    workspaceRoot: sync.workspaceRoot,
    sessions: sync.listSessions(),
    files: await getWorkspaceFileTree(sync.workspaceRoot),
  }));

  app.post<{ Body: { workspaceRoot?: string } }>('/api/workspace/switch', async (req, reply) => {
    const target = req.body?.workspaceRoot?.trim();
    if (!target) {
      return reply.code(400).send({ error: 'Thiếu đường dẫn workspaceRoot.' });
    }
    const resolved = path.resolve(target);
    const stat = await fsPromises.stat(resolved).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      return reply.code(404).send({ error: `Thư mục không tồn tại: ${resolved}` });
    }

    orchestrator.stopAll();
    presence.clearAll();
    await sync.stop();
    await initWorkspace(resolved);

    const sessions = sync.listSessions();
    const files = await getWorkspaceFileTree(sync.workspaceRoot);
    broadcast({
      type: 'workspace:changed',
      workspaceRoot: sync.workspaceRoot,
      sessions,
      files,
    });

    return {
      workspaceRoot: sync.workspaceRoot,
      sessions,
      files,
    };
  });

  app.get('/api/sessions', async () => ({
    sessions: sync.listSessions(),
  }));

  app.get('/api/arena/state', async () => buildArenaState(sync));

  app.post<{
    Body: {
      channel?: string;
      agent?: string;
      type?: string;
      content?: string;
      link?: string;
      gitSync?: boolean;
    };
  }>('/api/arena/messages', async (req, reply) => {
    const body = req.body ?? {};
    const channelId = typeof body.channel === 'string' ? resolveArenaChannel(body.channel) : null;
    if (!channelId) {
      return reply.code(400).send({ error: 'Kênh Arena không hợp lệ (chỉ chấp nhận negotiation, team-gemini-chat, team-claude-chat).' });
    }
    const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
    if (!isValidArenaAgent(agent)) {
      return reply.code(400).send({ error: 'Tên agent không hợp lệ.' });
    }
    const rawType = typeof body.type === 'string' ? body.type.trim().toUpperCase() : 'PROPOSAL';
    if (!isValidArenaMessageType(rawType)) {
      return reply.code(400).send({ error: `Loại tin nhắn không hợp lệ: ${rawType}` });
    }
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return reply.code(400).send({ error: 'Nội dung tin nhắn không được để trống.' });
    }
    const link = typeof body.link === 'string' && body.link.trim() ? body.link.trim().slice(0, 300) : undefined;
    const channelMeta = getArenaChannelMeta(channelId);
    const shouldSync = Boolean(body.gitSync);

    const exists = sync.getDocument(channelMeta.filePath) !== null;
    if (!exists) {
      return reply.code(404).send({ error: `Không tìm thấy file kênh ${channelMeta.filePath} trong workspace hiện tại.` });
    }

    await sync.patchRaw(channelMeta.filePath, (raw) =>
      appendArenaMessageRaw(raw, {
        agent,
        type: rawType as ArenaMessageType,
        content,
        link,
      })
    );

    const gitSyncResult = shouldSync
      ? await sync.lockArenaChannels(() =>
          commitAndPushArenaFile(
            sync.workspaceRoot,
            channelMeta.filePath,
            `comms(${agent.toLowerCase()}): ${rawType} in ${channelMeta.id}`
          )
        )
      : undefined;
    if (shouldSync) await sync.reloadArenaChannels();

    return {
      ok: gitSyncResult ? gitSyncResult.ok : true,
      gitSync: gitSyncResult,
      state: await buildArenaState(sync),
    };
  });

  app.post<{ Body: { remote?: string } }>('/api/arena/sync', async (req) => {
    const remote = typeof req.body?.remote === 'string' && req.body.remote.trim() ? req.body.remote.trim() : 'origin';
    const pull = await sync.lockArenaChannels(() => pullArenaComms(sync.workspaceRoot, remote));
    if (pull.ok) {
      await sync.reloadArenaChannels();
    }
    return {
      ok: pull.ok,
      pull,
      state: await buildArenaState(sync),
    };
  });

  // Rule C3: only the Product Owner scores. This route has no MCP tool on purpose, so agents are never offered it.
  // ponytail: any local process can still call it, as it can edit scores.json; add a PIN if that stops being fine.
  app.post('/api/arena/verdict', async (req, reply) => {
    let verdict: ReturnType<typeof parseArenaVerdict>;
    try {
      verdict = parseArenaVerdict(req.body);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const id = randomUUID();
    const update = (raw: string | null) => {
      const scores = raw === null ? createDefaultArenaScores() : validateArenaScores(JSON.parse(raw));
      return `${JSON.stringify(applyArenaVerdict(scores, verdict, id), null, 2)}\n`;
    };
    const label =
      verdict.action === 'entry'
        ? `${verdict.points > 0 ? '+' : ''}${verdict.points} ${verdict.team}: ${verdict.reason}`
        : verdict.action === 'round'
          ? `${verdict.winner} wins the round`
          : 'undo an entry';

    let gitSync: Awaited<ReturnType<typeof publishArenaScores>> | undefined;
    try {
      if (await canPublishArena(sync.workspaceRoot)) {
        gitSync = await sync.lockArenaChannels(() =>
          publishArenaScores(sync.workspaceRoot, `scores(product-owner): ${label}`, update)
        );
        if (!gitSync.ok) return reply.code(409).send({ error: `${gitSync.error} Điểm chưa được ghi. ${gitSync.detail ?? ''}`.trim() });
        await sync.reloadArenaChannels();
      } else {
        await sync.updateScores(update);
      }
    } catch (err) {
      return reply.code(409).send({ error: `Điểm chưa được ghi: ${(err as Error).message}` });
    }
    broadcast({ type: 'arena:scores' });
    return { ok: true, gitSync, state: await buildArenaState(sync) };
  });

  app.get<{ Querystring: { path?: string } }>('/api/sessions/doc', async (req, reply) => {
    const relPath = req.query.path;
    if (!relPath) return reply.code(400).send({ error: 'Missing path query parameter' });
    const doc = sync.getDocument(relPath);
    if (!doc) return reply.code(404).send({ error: `Session not found: ${relPath}` });
    return {
      document: doc,
      insights: extractInsights(doc),
      orchestrator: orchestrator.getStatus(doc.filePath),
    };
  });

  app.post<{
    Body: {
      fileName: string;
      title: string;
      mode?: OrchestrationMode;
      max_turns?: number;
      max_cost_usd?: number;
      agents: AgentConfig[];
      initialPrompt?: string;
    };
  }>('/api/sessions', async (req, reply) => {
    const {
      fileName,
      title,
      mode = 'mention_and_round_robin',
      max_turns = 12,
      max_cost_usd,
      agents,
      initialPrompt,
    } = req.body;
    if (!fileName || !title) {
      return reply.code(400).send({ error: 'fileName và title là bắt buộc.' });
    }
    const cleanName = fileName.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const relPath = cleanName === 'chat.md' || cleanName.endsWith('.chat.md') ? cleanName : `${cleanName}.chat.md`;
    const finalPath = relPath.includes('/') ? relPath : `examples/${relPath}`;

    const doc: ChatDocument = {
      filePath: finalPath,
      raw: '',
      meta: {
        schema: 'synapse/v1',
        title: title.trim(),
        project_root: '.',
        mode,
        max_turns,
        ...(typeof max_cost_usd === 'number' && max_cost_usd > 0 ? { max_cost_usd } : {}),
        status: 'idle',
        agents: agents ?? [],
      },
      preamble: '',
      messages: initialPrompt?.trim()
        ? [
            {
              id: 'msg_01',
              author: 'human',
              timestamp: new Date().toISOString(),
              content: initialPrompt.trim(),
              mentions: [],
              fileRefs: [],
            },
          ]
        : [],
    };

    const saved = await sync.writeRaw(finalPath, serializeChatMd(doc));
    return {
      document: saved,
      insights: extractInsights(saved),
    };
  });

  app.put<{ Body: { path: string; raw: string } }>('/api/sessions/raw', async (req, reply) => {
    const { path: relPath, raw } = req.body;
    if (!relPath || typeof raw !== 'string') {
      return reply.code(400).send({ error: 'Missing path or raw content' });
    }
    const saved = await sync.writeRaw(relPath, raw);
    return { document: saved, insights: extractInsights(saved) };
  });

  app.post<{
    Body: { path: string; content: string; author?: string; autoRun?: boolean };
  }>('/api/sessions/messages', async (req, reply) => {
    const { path: relPath, content, author, autoRun } = req.body;
    if (!relPath || !content) return reply.code(400).send({ error: 'Missing path or content' });
    const doc = await orchestrator.postHumanMessage(relPath, content, author || 'human', Boolean(autoRun));
    return { document: doc, insights: extractInsights(doc) };
  });

  app.patch<{
    Body: { path: string; messageId: string; content: string };
  }>('/api/sessions/messages', async (req, reply) => {
    const { path: relPath, messageId, content } = req.body;
    if (!relPath || !messageId) return reply.code(400).send({ error: 'Missing path or messageId' });
    const doc = await orchestrator.editMessage(relPath, messageId, content);
    return { document: doc, insights: extractInsights(doc) };
  });

  app.post<{ Body: { path: string; messageId: string } }>('/api/sessions/branch', async (req, reply) => {
    const { path: relPath, messageId } = req.body;
    if (!relPath || !messageId) return reply.code(400).send({ error: 'Missing path or messageId' });
    const branched = await orchestrator.branchFromMessage(relPath, messageId);
    return { document: branched, insights: extractInsights(branched) };
  });

  app.post<{ Body: { path: string; messageId: string } }>('/api/sessions/rerun', async (req, reply) => {
    const { path: relPath, messageId } = req.body;
    if (!relPath || !messageId) return reply.code(400).send({ error: 'Missing path or messageId' });
    const doc = await orchestrator.rerunFromMessage(relPath, messageId);
    return { document: doc, insights: extractInsights(doc) };
  });

  app.post<{
    /** agentId: forced agent for 'step', chairman for 'council'. */
    Body: { path: string; action: 'start' | 'pause' | 'step' | 'council'; agentId?: string };
  }>('/api/sessions/control', async (req, reply) => {
    const { path: relPath, action, agentId } = req.body;
    if (!relPath || !action) return reply.code(400).send({ error: 'Missing path or action' });

    if (action === 'pause') {
      await orchestrator.pause(relPath);
      return { ok: true, status: orchestrator.getStatus(relPath) };
    }
    if (action === 'step' || action === 'council') {
      const task = action === 'step' ? orchestrator.runStep(relPath, agentId) : orchestrator.runCouncil(relPath, agentId);
      orchestrator.runInBackground(relPath, task);
      return { ok: true, status: orchestrator.getStatus(relPath) };
    }
    if (action === 'start') {
      await orchestrator.startLoop(relPath);
      return { ok: true, status: orchestrator.getStatus(relPath) };
    }

    return reply.code(400).send({ error: `Unknown action: ${action}` });
  });

  app.get<{ Querystring: { agentId?: string } }>('/api/git/diff', async (req, reply) => {
    const agentId = req.query.agentId?.trim();
    if (!agentId) {
      return readWorkspaceGitDiff(sync.workspaceRoot);
    }
    const wtPath = await worktrees.resolveWorktreePath(agentId);
    if (!wtPath) {
      return reply.code(404).send({ error: `Không tìm thấy worktree cho @${agentId}` });
    }
    return readWorktreeGitDiff(sync.workspaceRoot, wtPath, worktrees.getBranchName(agentId));
  });

  app.get('/api/worktrees', async () => ({
    worktrees: await worktrees.listWorktrees(),
  }));

  app.post<{ Body: { agentId?: string } }>('/api/worktrees/merge', async (req, reply) => {
    const agentId = req.body?.agentId?.trim();
    if (!agentId) return reply.code(400).send({ error: 'Missing agentId' });
    try {
      const result = await worktrees.mergeWorktree(agentId);
      return { ok: true, ...result };
    } catch (err) {
      if (err instanceof WorktreeError) {
        return reply.code(err.statusCode).send({ error: err.message, conflicts: err.conflicts });
      }
      throw err;
    }
  });

  app.post<{ Body: { agentId?: string } }>('/api/worktrees/remove', async (req, reply) => {
    const agentId = req.body?.agentId?.trim();
    if (!agentId) return reply.code(400).send({ error: 'Missing agentId' });
    try {
      await orchestrator.stopAgentAndWait(agentId);
      await worktrees.removeWorktree(agentId);
      return { ok: true };
    } catch (err) {
      if (err instanceof WorktreeError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post<{ Body: { path: string; reviewerId?: string; worktreeAgentId?: string } }>(
    '/api/sessions/review',
    async (req, reply) => {
      const { path: relPath, reviewerId, worktreeAgentId } = req.body;
      if (!relPath) return reply.code(400).send({ error: 'Missing path' });
      orchestrator.runInBackground(relPath, orchestrator.runDiffReview(relPath, reviewerId, worktreeAgentId));
      return { ok: true, status: orchestrator.getStatus(relPath) };
    }
  );

  app.post<{ Body: { path: string; keepLatest?: number } }>('/api/sessions/compact', async (req, reply) => {
    const { path: relPath, keepLatest = 2 } = req.body;
    if (!relPath) return reply.code(400).send({ error: 'Missing path' });

    const filePath = sync.getDocument(relPath)?.filePath;
    if (!filePath) return reply.code(404).send({ error: 'Không tìm thấy file' });
    if (isArenaCommsPath(filePath)) {
      return reply.code(400).send({ error: 'Kênh Arena chỉ hỗ trợ ghi nối (append-only), không nén lịch sử.' });
    }
    const pre = compactChatMdRaw(await fsPromises.readFile(sync.resolveSafe(filePath), 'utf8'), keepLatest);
    if (!pre) {
      const doc = sync.getDocument(filePath)!;
      return { ok: true, archivedCount: 0, document: doc, insights: extractInsights(doc) };
    }
    const archivedText = pre.archivedText;

    const dir = path.posix.dirname(filePath);
    const base = path.posix.basename(filePath);
    const archiveName = base.toLowerCase() === 'chat.md' ? 'chat.archive.md' : `${base.replace(/\.chat\.md$/i, '')}.archive.md`;
    const archiveRel = dir === '.' ? archiveName : `${dir}/${archiveName}`;
    const archiveAbs = sync.resolveSafe(archiveRel);

    await sync.writeQueue.enqueue(archiveAbs, async () => {
      const existing = await fsPromises.readFile(archiveAbs, 'utf8').catch(() => '');
      const sep = existing.trimEnd() ? '\n\n' : '';
      const nextContent = `${existing.trimEnd()}${sep}${archivedText}\n`;
      await sync.writeQueue.writeAtomic(archiveAbs, nextContent);
    });

    // Archive is written first: a crash or a turn landing in between leaves a duplicate in the archive, never a lost turn.
    let archivedCount = 0;
    const doc = await sync.patchRaw(filePath, (raw) => {
      const result = compactChatMdRaw(raw, keepLatest);
      if (!result || result.archivedText !== archivedText) return raw;
      archivedCount = result.archivedCount;
      return result.compacted;
    });

    return {
      ok: true,
      archivedCount,
      archivePath: archiveRel,
      document: doc,
      insights: extractInsights(doc),
    };
  });

  app.get<{ Querystring: { path?: string } }>('/api/file', async (req, reply) => {
    if (!req.query.path) return reply.code(400).send({ error: 'Missing path' });
    try {
      return await readSafeWorkspaceFile(sync.workspaceRoot, req.query.path);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : 'File not found' });
    }
  });

  app.get('/api/settings', async () => orchestrator.getMaskedSettings());

  app.put<{ Body: ProviderSettings }>('/api/settings', async (req) => {
    return orchestrator.saveSettings(req.body || {});
  });

  if (options.webDistDir && fs.existsSync(options.webDistDir)) {
    await app.register(fastifyStatic, {
      root: path.resolve(options.webDistDir),
      prefix: '/',
    });
    app.setNotFoundHandler((_req, reply) => {
      reply.sendFile('index.html');
    });
  }

  app.addHook('onClose', async () => {
    presence.dispose();
    orchestrator.stopAll();
    await sync.stop();
  });

  return {
    app,
    get sync() {
      return sync;
    },
    get orchestrator() {
      return orchestrator;
    },
    get worktrees() {
      return worktrees;
    },
  };
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

async function readArenaScoresReadOnly(workspaceRoot: string): Promise<{
  scores: ArenaScoresData | null;
  error: string | null;
}> {
  const scoresPath = path.join(workspaceRoot, 'scores.json');
  const raw = (await publishedArenaScores(workspaceRoot)) ?? (await fsPromises.readFile(scoresPath, 'utf8').catch(() => null));
  if (raw === null) return { scores: null, error: null };
  try {
    return { scores: validateArenaScores(JSON.parse(raw)), error: null };
  } catch (err) {
    return { scores: null, error: err instanceof Error ? err.message : 'scores.json không hợp lệ' };
  }
}

async function buildArenaState(sync: WorkspaceSync): Promise<ArenaStatePayload> {
  const sessions = new Map(sync.listSessions().map((s) => [s.filePath, s]));
  const channels: ArenaChannelSnapshot[] = ARENA_CHANNELS.map((meta) => {
    const doc = sync.getDocument(meta.filePath);
    const listItem = sessions.get(meta.filePath);
    return {
      id: meta.id,
      filePath: meta.filePath,
      label: meta.label,
      shortLabel: meta.shortLabel,
      team: meta.team,
      exists: doc !== null,
      messageCount: doc?.messages.length ?? 0,
      updatedAt: listItem?.updatedAt ?? null,
      messages: (doc?.messages ?? []).map((m) => ({
        id: m.id,
        author: m.author,
        timestamp: m.timestamp,
        arenaType: m.meta?.arenaType ?? 'NOTE',
        content: m.content,
        mentions: m.mentions,
        fileRefs: m.fileRefs,
      })),
    };
  });

  const { scores, error } = await readArenaScoresReadOnly(sync.workspaceRoot);
  return {
    workspaceRoot: sync.workspaceRoot,
    isArenaWorkspace: sync.isArenaWorkspace() || scores !== null,
    channels,
    scores,
    scoresError: error,
    totals: computeArenaScoreTotals(scores),
  };
}

function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, '').toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}
