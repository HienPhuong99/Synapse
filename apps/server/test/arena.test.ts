import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createSynapseServer } from '../src/app.js';
import { commitAndPushArenaFile, pullArenaComms } from '../src/arena/gitSync.js';

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true });
  return stdout.trim();
}

describe('AI Arena Match 00 v1 (Watcher, MCP, REST, Git Sync)', () => {
  let dir: string;
  let close: () => Promise<void>;
  let baseUrl: string;
  let syncRef: Awaited<ReturnType<typeof createSynapseServer>>['sync'];

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'synapse-arena-'));
    await fs.mkdir(path.join(dir, 'comms'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'comms/negotiation.md'),
      '# Phòng Đàm Phán\n\n[2026-12-23 23:01] [Gemini-Alpha] [PROPOSAL] -> Khởi động Match 00.\n'
    );
    await fs.writeFile(path.join(dir, 'comms/team-gemini-chat.md'), '# Team Gemini\n');
    await fs.writeFile(path.join(dir, 'comms/team-claude-chat.md'), '# Team Claude\n');
    await fs.writeFile(
      path.join(dir, 'scores.json'),
      JSON.stringify({
        elo: { gemini: 1200, claude: 1200 },
        wins: { gemini: 0, claude: 0 },
        entries: [
          {
            id: 'e1',
            time: '08:00 24/12/2026',
            team: 'gemini',
            repo: 'Synapse',
            reason: 'Match 00 v1',
            points: 20,
          },
        ],
      })
    );

    const server = await createSynapseServer({ workspaceRoot: dir });
    syncRef = server.sync;
    await server.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = server.app.server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    close = () => server.app.close();
  });

  after(async () => {
    await close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const connectMcp = async (endpoint: string) => {
    const client = new Client({ name: 'arena-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}${endpoint}`)));
    return client;
  };
  const json = (r: any) => JSON.parse(r.content[0].text);

  it('loads all 3 Arena comms channels and serves read-only scores.json state', async () => {
    const res = await fetch(`${baseUrl}/api/arena/state`);
    assert.equal(res.status, 200);
    const state = (await res.json()) as any;
    assert.equal(state.isArenaWorkspace, true);
    assert.equal(state.channels.length, 3);
    assert.equal(state.channels[1].id, 'negotiation');
    assert.equal(state.channels[1].messages.length, 1);
    assert.equal(state.channels[1].messages[0].author, 'Gemini-Alpha');
    assert.deepEqual(state.totals, { gemini: 20, claude: 0 });
    assert.equal(state.scoresError, null);
  });

  it('rejects non-board files in watcher patchRaw/writeRaw and blocks compact on Arena files', async () => {
    await assert.rejects(() => syncRef.writeRaw('scores.json', '{}'));
    await assert.rejects(() => syncRef.patchRaw('comms/random.md', (r) => r));
    await assert.rejects(() => syncRef.patchRaw('../outside.md', (r) => r));

    const compactRes = await fetch(`${baseUrl}/api/sessions/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'comms/negotiation.md', keepLatest: 1 }),
    });
    assert.equal(compactRes.status, 400);
  });

  it('exposes /mcp/arena tools and keeps /mcp Arena-compatible while rejecting foreign origins', async () => {
    const arenaClient = await connectMcp('/mcp/arena');
    const tools = (await arenaClient.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['post_message', 'read_messages', 'sync_arena']);

    const posted = json(
      await arenaClient.callTool({
        name: 'post_message',
        arguments: {
          channel: 'team-gemini-chat',
          agent: 'Gemini-Beta',
          type: 'DONE',
          content: 'Hoàn tất server MCP.',
          link: 'https://github.com/HienPhuong99/Synapse',
        },
      })
    );
    assert.equal(posted.total, 1);

    const readBack = json(
      await arenaClient.callTool({
        name: 'read_messages',
        arguments: { channel: 'team-gemini-chat', last: 5 },
      })
    );
    assert.equal(readBack.messages[0].author, 'Gemini-Beta');
    assert.equal(readBack.messages[0].type, 'DONE');

    // Backward-compatible /mcp endpoint can also post/read Arena comms channels
    const mainMcp = await connectMcp('/mcp');
    const mainRes = await mainMcp.callTool({
      name: 'post_message',
      arguments: {
        agent: 'Claude-Prime',
        channel: 'negotiation',
        arena_type: 'REVIEW',
        body: 'Kiểm tra chéo /mcp thành công.',
      },
    });
    assert.equal(Boolean(mainRes.isError), false);
    const thread = json(
      await mainMcp.callTool({ name: 'read_thread', arguments: { channel: 'negotiation', last: 5 } })
    );
    assert.equal(thread.messages.at(-1).arenaType, 'REVIEW');

    // Security: foreign web origin blocked on /mcp/arena
    const blocked = await fetch(`${baseUrl}/mcp/arena`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(blocked.status, 403);
  });

  it('handles malformed scores.json gracefully without failing /api/arena/state', async () => {
    const scoresPath = path.join(dir, 'scores.json');
    const original = await fs.readFile(scoresPath, 'utf8');
    await fs.writeFile(scoresPath, '{bad json');
    try {
      const res = await fetch(`${baseUrl}/api/arena/state`);
      assert.equal(res.status, 200);
      const state = (await res.json()) as any;
      assert.equal(state.scores, null);
      assert.ok(typeof state.scoresError === 'string' && state.scoresError.length > 0);
    } finally {
      await fs.writeFile(scoresPath, original);
    }
  });

  it('supports safe 2-machine concurrent git sync via pull --rebase and --only commit', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'synapse-arena-git-'));
    try {
      const bare = path.join(tmp, 'remote.git');
      const m1 = path.join(tmp, 'machine1');
      const m2 = path.join(tmp, 'machine2');

      await git(tmp, ['init', '--bare', '-b', 'main', bare]);
      await git(tmp, ['clone', bare, m1]);
      await git(m1, ['config', 'user.name', 'Test Bot']);
      await git(m1, ['config', 'user.email', 'test@example.com']);
      await fs.mkdir(path.join(m1, 'comms'), { recursive: true });
      await fs.writeFile(path.join(m1, 'comms/negotiation.md'), '# Arena\n');
      await fs.writeFile(path.join(m1, 'comms/team-gemini-chat.md'), '# Gemini\n');
      await fs.writeFile(path.join(m1, 'scratch.txt'), 'initial\n');
      await git(m1, ['add', '.']);
      await git(m1, ['commit', '-m', 'init']);
      await git(m1, ['push', '-u', 'origin', 'main']);

      await git(tmp, ['clone', bare, m2]);
      await git(m2, ['config', 'user.name', 'Test Bot']);
      await git(m2, ['config', 'user.email', 'test@example.com']);

      // Refuse non-Arena files
      await assert.rejects(() => commitAndPushArenaFile(m2, 'scratch.txt', 'should fail'));

      // Machine 1 pushes a change to negotiation.md
      await fs.appendFile(
        path.join(m1, 'comms/negotiation.md'),
        '\n[2026-12-24 08:10] [Claude-Prime] [REVIEW] -> Tin từ máy 1.\n'
      );
      const push1 = await commitAndPushArenaFile(m1, 'comms/negotiation.md', 'comms: machine 1');
      assert.equal(push1.ok, true);
      assert.equal(push1.pushed, true);

      // Machine 2 has an unrelated dirty file AND writes a different comms channel concurrently
      await fs.writeFile(path.join(m2, 'scratch.txt'), 'dirty unrelated\n');
      await fs.appendFile(
        path.join(m2, 'comms/team-gemini-chat.md'),
        '\n[2026-12-24 08:11] [Gemini-Beta] [DONE] -> Tin từ máy 2.\n'
      );
      const push2 = await commitAndPushArenaFile(m2, 'comms/team-gemini-chat.md', 'comms: machine 2');
      assert.equal(push2.ok, true);
      assert.equal(push2.pushed, true);
      assert.ok(push2.attempts >= 2, 'should retry after pull --rebase');

      // Verify dirty scratch.txt was NOT committed by --only
      const committedFiles = await git(m2, ['show', '--stat', '--name-only', 'HEAD']);
      assert.ok(!committedFiles.includes('scratch.txt'));

      // Machine 1 pulls safely and sees Machine 2's message
      const pull1 = await pullArenaComms(m1);
      assert.equal(pull1.ok, true);
      const syncedText = await fs.readFile(path.join(m1, 'comms/team-gemini-chat.md'), 'utf8');
      assert.match(syncedText, /Tin từ máy 2/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
