import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  ARENA_MESSAGE_TYPES,
  appendArenaMessageRaw,
  appendMessageRaw,
  extractFileRefs,
  extractMentions,
  getArenaChannelMeta,
  isArenaCommsPath,
  isBoardFilePath,
  nextMessageId,
  resolveArenaChannel,
  type ArenaMessageType,
} from '@synapse/shared';
import type { FastifyInstance } from 'fastify';
import * as z from 'zod/v4';
import { commitAndPushArenaFile, pullArenaComms } from '../arena/gitSync.js';
import type { WorkspaceSync } from '../sync/watcher.js';

interface Claim {
  agent: string;
  expiresAt: number;
}

/**
 * Advisory file claims (like mcp_agent_mail reservations): agents agree to respect them; nothing is locked on disk.
 * ponytail: in-memory, lost on restart; add a pre-commit guard if agents start ignoring them.
 */
export class ClaimStore {
  private claims = new Map<string, Claim>();

  private key(root: string, p: string): string {
    const norm = p.replace(/\\/g, '/').replace(/^\.?\/+/, '');
    return `${root}|${process.platform === 'win32' ? norm.toLowerCase() : norm}`;
  }

  active(root: string): { path: string; agent: string; expiresAt: string }[] {
    const now = Date.now();
    const out = [];
    for (const [k, c] of this.claims) {
      if (c.expiresAt <= now) this.claims.delete(k);
      else if (k.startsWith(`${root}|`)) out.push({ path: k.slice(root.length + 1), agent: c.agent, expiresAt: new Date(c.expiresAt).toISOString() });
    }
    return out;
  }

  claim(root: string, agent: string, paths: string[], ttlMinutes: number) {
    const now = Date.now();
    const granted: string[] = [];
    const conflicts: { path: string; heldBy: string }[] = [];
    for (const p of paths) {
      const k = this.key(root, p);
      const cur = this.claims.get(k);
      if (cur && cur.expiresAt > now && cur.agent !== agent) {
        conflicts.push({ path: p, heldBy: cur.agent });
      } else {
        this.claims.set(k, { agent, expiresAt: now + ttlMinutes * 60_000 });
        granted.push(p);
      }
    }
    return { granted, conflicts };
  }

  release(root: string, agent: string, paths?: string[]): number {
    let n = 0;
    const only = paths ? new Set(paths.map((p) => this.key(root, p))) : null;
    for (const [k, c] of this.claims) {
      if (c.agent === agent && k.startsWith(`${root}|`) && (!only || only.has(k))) {
        this.claims.delete(k);
        n++;
      }
    }
    return n;
  }
}

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});

const arenaChannelEnum = z.enum(['negotiation', 'team-gemini-chat', 'team-claude-chat']);
const arenaTypeEnum = z.enum(ARENA_MESSAGE_TYPES);
const arenaAgentSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/);

function resolveTargetBoardFile(file: string, channel?: string): string {
  if (channel) {
    const resolved = resolveArenaChannel(channel);
    if (!resolved) throw new Error(`Kênh Arena không hợp lệ: ${channel}`);
    return getArenaChannelMeta(resolved).filePath;
  }
  return file;
}

function buildServer(sync: WorkspaceSync, claims: ClaimStore): McpServer {
  const server = new McpServer({ name: 'synapse', version: '0.2.0' });
  const root = sync.workspaceRoot;
  const fileArg = z.string().default('chat.md').describe('Board file relative to the workspace, e.g. chat.md');
  const agentArg = z.string().regex(/^[\w.-]+$/).describe('Your agent id, e.g. claude or gemini');

  server.registerTool(
    'read_thread',
    {
      description: 'Read the latest messages of the shared chat.md board or an Arena comms channel plus active file claims.',
      inputSchema: {
        file: fileArg,
        channel: arenaChannelEnum.optional().describe('Optional Arena comms channel (overrides file)'),
        last: z.number().int().min(1).max(50).default(8),
      },
    },
    async ({ file, channel, last }) => {
      const target = resolveTargetBoardFile(file, channel);
      if (!isBoardFilePath(target)) {
        return { ...text(`Không hỗ trợ file ngoài board: ${target}`), isError: true };
      }
      const doc = sync.getDocument(target);
      if (!doc) return { ...text(`Không tìm thấy ${target}`), isError: true };
      const messages = doc.messages.slice(-last).map((m) => ({
        id: m.id,
        author: m.author,
        to: m.meta?.target,
        status: m.meta?.headingSuffix,
        arenaType: m.meta?.arenaType,
        timestamp: m.timestamp,
        content: m.content,
      }));
      return text({ file: doc.filePath, total: doc.messages.length, messages, claims: claims.active(root) });
    }
  );

  server.registerTool(
    'post_message',
    {
      description:
        'Append your turn to the shared board (or an Arena comms/*.md channel). Synapse writes the heading in the right format; never edit board files by hand.',
      inputSchema: {
        agent: agentArg,
        body: z.string().min(1).describe('Markdown body of your message'),
        to: z.string().regex(/^[\w.-]+$/).optional().describe('Recipient agent id, or human'),
        status: z.enum(['OPEN', 'FIXED', 'AGREED', 'DONE', 'READY FOR REVIEW']).optional(),
        file: fileArg,
        channel: arenaChannelEnum.optional().describe('Optional Arena comms channel (overrides file)'),
        arena_type: arenaTypeEnum.optional().describe('Arena message type when writing to comms/*.md'),
        git_sync: z.boolean().default(false).describe('Pull before append, then commit & push Arena comms file'),
      },
    },
    async ({ agent, body, to, status, file, channel, arena_type, git_sync }) => {
      const target = resolveTargetBoardFile(file, channel);
      if (!isBoardFilePath(target)) {
        return { ...text(`Không hỗ trợ ghi file ngoài board: ${target}`), isError: true };
      }

      if (isArenaCommsPath(target)) {
        if (git_sync) {
          const pullRes = await pullArenaComms(sync.workspaceRoot);
          if (!pullRes.ok) return { ...text(pullRes), isError: true };
          await sync.reloadArenaChannels();
        }
        const type: ArenaMessageType = arena_type ?? 'PROPOSAL';
        const doc = await sync.patchRaw(target, (raw) =>
          appendArenaMessageRaw(raw, {
            agent,
            type,
            content: body,
          })
        );
        if (git_sync) {
          const pushRes = await commitAndPushArenaFile(
            sync.workspaceRoot,
            target,
            `comms(${agent.toLowerCase()}): ${type} via MCP`
          );
          return {
            ...text({ file: doc.filePath, total: doc.messages.length, gitSync: pushRes }),
            isError: !pushRes.ok,
          };
        }
        return text(`Đã ghi lượt ${doc.messages.length} vào ${doc.filePath}.`);
      }

      const doc = await sync.patchRaw(target, (raw, latest) => {
        const id = nextMessageId(latest.messages);
        return appendMessageRaw(raw, {
          id,
          author: agent.toLowerCase(),
          timestamp: new Date().toISOString(),
          content: body.trim(),
          meta: { id, target: to?.toLowerCase(), headingSuffix: status ? `Status: \`${status}\`` : undefined },
          mentions: extractMentions(body),
          fileRefs: extractFileRefs(body),
        });
      });
      return text(`Đã ghi lượt ${doc.messages.length} vào ${doc.filePath}.`);
    }
  );

  server.registerTool(
    'claim_files',
    {
      description:
        'Reserve files/globs before editing so the other agent does not touch them. Advisory, expires after ttl_minutes.',
      inputSchema: {
        agent: agentArg,
        paths: z.array(z.string().min(1)).min(1).describe('Workspace-relative paths or globs'),
        ttl_minutes: z.number().int().min(1).max(480).default(30),
      },
    },
    async ({ agent, paths, ttl_minutes }) => {
      const res = claims.claim(root, agent.toLowerCase(), paths, ttl_minutes);
      return { ...text(res), isError: res.conflicts.length > 0 };
    }
  );

  server.registerTool(
    'release_files',
    {
      description: 'Release your claims (all of them when paths is omitted).',
      inputSchema: { agent: agentArg, paths: z.array(z.string()).optional() },
    },
    async ({ agent, paths }) => text({ released: claims.release(root, agent.toLowerCase(), paths) })
  );

  return server;
}

function buildArenaMcpServer(sync: WorkspaceSync): McpServer {
  const server = new McpServer({ name: 'synapse-arena', version: '0.1.0' });

  server.registerTool(
    'read_messages',
    {
      description: 'Read messages from an AI Arena Shared Markdown Bus channel (comms/*.md).',
      inputSchema: {
        channel: arenaChannelEnum.describe('Arena channel: negotiation, team-gemini-chat, or team-claude-chat'),
        last: z.number().int().min(1).max(100).default(15),
        git_pull: z.boolean().default(false).describe('Run git pull --rebase before reading'),
      },
    },
    async ({ channel, last, git_pull }) => {
      if (git_pull) {
        const pullRes = await pullArenaComms(sync.workspaceRoot);
        if (!pullRes.ok) return { ...text(pullRes), isError: true };
        await sync.reloadArenaChannels();
      }
      const meta = getArenaChannelMeta(channel);
      const doc = sync.getDocument(meta.filePath);
      if (!doc) return { ...text(`Không tìm thấy kênh ${meta.filePath}`), isError: true };
      const messages = doc.messages.slice(-last).map((m) => ({
        id: m.id,
        author: m.author,
        timestamp: m.timestamp,
        type: m.meta?.arenaType ?? 'NOTE',
        content: m.content,
        fileRefs: m.fileRefs,
      }));
      return text({ channel: meta.id, filePath: meta.filePath, total: doc.messages.length, messages });
    }
  );

  server.registerTool(
    'post_message',
    {
      description: 'Append a properly formatted message to an AI Arena comms channel (append-only).',
      inputSchema: {
        channel: arenaChannelEnum,
        agent: arenaAgentSchema.describe('Agent display id, e.g. Gemini-Beta or Claude-Prime'),
        type: arenaTypeEnum.default('PROPOSAL'),
        content: z.string().min(1),
        link: z.string().max(300).optional(),
        git_sync: z.boolean().default(false).describe('Pull --rebase before append, then commit & push ONLY this channel file'),
      },
    },
    async ({ channel, agent, type, content, link, git_sync }) => {
      const meta = getArenaChannelMeta(channel);
      if (git_sync) {
        const pullRes = await pullArenaComms(sync.workspaceRoot);
        if (!pullRes.ok) return { ...text(pullRes), isError: true };
        await sync.reloadArenaChannels();
      }
      const doc = await sync.patchRaw(meta.filePath, (raw) =>
        appendArenaMessageRaw(raw, { agent, type, content, link })
      );
      if (git_sync) {
        const pushRes = await commitAndPushArenaFile(
          sync.workspaceRoot,
          meta.filePath,
          `comms(${agent.toLowerCase()}): ${type} in ${meta.id}`
        );
        return {
          ...text({ channel: meta.id, filePath: meta.filePath, total: doc.messages.length, gitSync: pushRes }),
          isError: !pushRes.ok,
        };
      }
      return text({ channel: meta.id, filePath: meta.filePath, total: doc.messages.length });
    }
  );

  server.registerTool(
    'sync_arena',
    {
      description: 'Pull latest AI Arena comms channels safely via git pull --rebase --autostash.',
      inputSchema: {
        remote: z.string().regex(/^[A-Za-z0-9._-]+$/).default('origin'),
      },
    },
    async ({ remote }) => {
      const pullRes = await pullArenaComms(sync.workspaceRoot, remote);
      const reloaded = pullRes.ok ? await sync.reloadArenaChannels() : [];
      return {
        ...text({ ...pullRes, reloadedChannels: reloaded.map((d) => d.filePath) }),
        isError: !pullRes.ok,
      };
    }
  );

  return server;
}

function mountStatelessMcp(app: FastifyInstance, routePath: string, makeServer: () => McpServer): void {
  app.post(routePath, async (req, reply) => {
    const server = makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // Stateless: no SSE stream or session to resume/delete.
  app.route({ method: ['GET', 'DELETE'], url: routePath, handler: (_req, reply) => reply.code(405).send() });
}

/**
 * Stateless Streamable HTTP endpoints:
 * - `/mcp` (general board + Arena-capable backward-compatible tools)
 * - `/mcp/arena` (dedicated AI Arena bus: read_messages, post_message, sync_arena)
 */
export function registerMcpRoute(app: FastifyInstance, getSync: () => WorkspaceSync, claims = new ClaimStore()): void {
  mountStatelessMcp(app, '/mcp', () => buildServer(getSync(), claims));
  mountStatelessMcp(app, '/mcp/arena', () => buildArenaMcpServer(getSync()));
}
