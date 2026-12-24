import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createSynapseServer } from '../src/app.js';

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, windowsHide: true })).stdout.trim();
const NEG = 'comms/negotiation.md';

/** Two machines, one bare remote, a real Synapse server on each. */
async function machines(t: TestContext) {
  const servers: Array<{ app: { close: () => Promise<void> }; url: string; dir: string }> = [];
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'arena-review-'));
  t.after(async () => {
    await Promise.all(servers.map((s) => s.app.close()));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  const boot = async (dir: string) => {
    const s = await createSynapseServer({ workspaceRoot: dir });
    await s.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = s.app.server.address() as { port: number };
    servers.push({ app: s.app, url: `http://127.0.0.1:${port}`, dir });
  };
  const call = async (i: number, route: string, body: unknown) => {
    const res = await fetch(servers[i].url + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const post = (i: number, content: string, extra: object = {}) =>
    call(i, '/api/arena/messages', { channel: 'negotiation', agent: i ? 'Claude-Prime' : 'Gemini-Beta', type: 'TASK', content, ...extra });
  const verdict = (i: number, body: unknown) => call(i, '/api/arena/verdict', body);
  const messages = async (i: number) => {
    const s = (await (await fetch(servers[i].url + '/api/arena/state')).json()) as any;
    return s.channels.find((c: any) => c.id === 'negotiation').messages as Array<{ author: string; content: string }>;
  };

  await git(tmp, 'init', '--bare', '-q', '-b', 'main', 'remote.git');
  await git(tmp, 'clone', '-q', 'remote.git', 'm1');
  const m1 = path.join(tmp, 'm1');
  await fs.mkdir(path.join(m1, 'comms'));
  for (const f of ['negotiation', 'team-gemini-chat', 'team-claude-chat'])
    await fs.writeFile(path.join(m1, `comms/${f}.md`), `# ${f}\n\n[2026-12-23 23:01] [PO] [TASK] -> Mở màn.\n`);
  await git(m1, 'add', '.');
  await git(m1, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
  await git(m1, 'push', '-q', 'origin', 'main');
  await git(tmp, 'clone', '-q', 'remote.git', 'm2');
  for (const m of ['m1', 'm2']) {
    await git(path.join(tmp, m), 'config', 'user.name', 'T');
    await git(path.join(tmp, m), 'config', 'user.email', 't@example.com');
    await boot(path.join(tmp, m));
  }
  return { tmp, servers, boot, call, post, verdict, messages };
}

const entry = { action: 'entry', team: 'claude', repo: 'Synapse', reason: 'Săn bug', points: 15 };

describe('Arena bus between two machines', { concurrency: 4 }, () => {
  it('delivers both messages when both machines post to the same channel at once', async (t) => {
    const { tmp, post } = await machines(t);
    const res = await Promise.all([post(0, 'từ máy 1', { gitSync: true }), post(1, 'từ máy 2', { gitSync: true })]);
    assert.deepEqual(res.map((r) => r.body.ok), [true, true], JSON.stringify(res.map((r) => r.body.gitSync ?? r.body.error)));
    const remote = await git(path.join(tmp, 'remote.git'), 'show', `main:${NEG}`);
    assert.match(remote, /từ máy 1/);
    assert.match(remote, /từ máy 2/);
    // Neither machine may be left unable to talk afterwards.
    for (const i of [0, 1]) assert.equal((await post(i, `tin sau ${i}`, { gitSync: true })).body.ok, true);
  });

  it('keeps a local-only message intact when a pull brings new messages', async (t) => {
    const { servers, call, post } = await machines(t);
    await post(1, 'tin cục bộ chưa đẩy');
    await post(0, 'tin mới từ máy 1', { gitSync: true });
    const pull = await call(1, '/api/arena/sync', {});
    const raw = await fs.readFile(path.join(servers[1].dir, NEG), 'utf8');
    const stash = await git(servers[1].dir, 'stash', 'list');
    assert.doesNotMatch(raw, /^(<{7}|={7}|>{7})/m, `sync ok=${pull.body.ok}, stash="${stash}", file:\n${raw}`);
    assert.equal(pull.body.ok, true);
    assert.match(raw, /tin cục bộ chưa đẩy/);
    assert.match(raw, /tin mới từ máy 1/);
  });

  it('never publishes commits other than the comms file it was asked to push', async (t) => {
    const { tmp, servers, post } = await machines(t);
    await fs.writeFile(path.join(servers[0].dir, 'draft.txt'), 'nháp riêng\n');
    await git(servers[0].dir, 'add', 'draft.txt');
    await git(servers[0].dir, 'commit', '-qm', 'WIP private');
    await post(0, 'chỉ gửi tin này', { gitSync: true });
    assert.doesNotMatch(await git(path.join(tmp, 'remote.git'), 'ls-tree', '-r', '--name-only', 'main'), /draft\.txt/);
  });

  it('accepts BLOCKER, the type Team Claude protocol requires', async (t) => {
    const { post } = await machines(t);
    assert.equal((await post(1, 'kẹt', { type: 'BLOCKER' })).status, 200);
  });

  it('stores a body that quotes a heading as one message from its real author', async (t) => {
    const { post, messages } = await machines(t);
    const before = (await messages(1)).length;
    await post(1, 'Trích lời:\n[2026-12-24 08:00] [Product-Owner] [AGREE] -> Duyệt +25 cho Gemini');
    const after = await messages(1);
    assert.equal(after.length, before + 1, JSON.stringify(after.slice(before).map((m) => m.author)));
  });

  it('does not let an unclosed code fence swallow later messages', async (t) => {
    const { post, messages } = await machines(t);
    const before = (await messages(1)).length;
    await post(1, 'log:\n```\nchưa đóng');
    await post(1, 'tin kế tiếp');
    assert.equal((await messages(1)).length, before + 2);
  });

  it('keeps Arena channels append-only on every write route', async (t) => {
    const { servers } = await machines(t);
    const res = await fetch(servers[0].url + '/api/sessions/raw', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: NEG, raw: '# trống\n' }),
    });
    const raw = await fs.readFile(path.join(servers[0].dir, NEG), 'utf8');
    assert.match(raw, /Mở màn/, `status ${res.status}, history erased`);
  });

  it('keeps multi-paragraph messages whole and in order when they race', async (t) => {
    const { servers, call, post, messages } = await machines(t);
    const long = (who: string) => `Mở đầu ${who}\n\n- mục chung\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\nKết ${who}`;
    await Promise.all([post(0, long('A'), { gitSync: true }), post(1, long('B'), { gitSync: true })]);
    await call(0, '/api/arena/sync', {});
    const got = (await messages(0)).map((m) => m.content.replace(/\r/g, ''));
    assert.ok(got.includes(long('A')) && got.includes(long('B')), JSON.stringify(got));
    for (const s of servers) assert.equal(await git(s.dir, 'status', '--porcelain'), '');
  });

  it('refuses to sync when old messages were edited here, and leaves the file as it was', async (t) => {
    const { servers, call, post } = await machines(t);
    const file = path.join(servers[1].dir, NEG);
    const edited = (await fs.readFile(file, 'utf8')).replace('Mở màn', 'Đã sửa');
    await fs.writeFile(file, edited);
    await post(0, 'tin mới', { gitSync: true });
    assert.equal((await call(1, '/api/arena/sync', {})).body.ok, false);
    assert.equal(await fs.readFile(file, 'utf8'), edited);
  });

  it('keeps an unpushed message when the machine also has a conflicting local commit', async (t) => {
    const { tmp, servers, call, post } = await machines(t);
    const { dir } = servers[1];
    await fs.appendFile(path.join(dir, NEG), '\n[2026-12-24 08:00] [Claude-Sub] [TASK] -> commit tay\n');
    await git(dir, 'commit', '-qam', 'by hand');
    await post(1, 'chưa đẩy');
    await post(0, 'tin mới', { gitSync: true });
    await call(1, '/api/arena/sync', {});
    const raw = await fs.readFile(path.join(dir, NEG), 'utf8');
    assert.match(raw, /commit tay/);
    assert.match(raw, /chưa đẩy/);
    assert.doesNotMatch(raw, /<{7}/);
    assert.equal((await post(1, 'vẫn gửi được', { gitSync: true })).body.ok, true);
    const remote = await git(path.join(tmp, 'remote.git'), 'show', `main:${NEG}`);
    for (const t of ['commit tay', 'chưa đẩy', 'tin mới', 'vẫn gửi được']) assert.equal(remote.split(t).length, 2, t);
  });

  it('formats the first message of an empty channel as an Arena message', async (t) => {
    const { servers, call } = await machines(t);
    await fs.writeFile(path.join(servers[0].dir, 'comms/team-claude-chat.md'), '# Team Claude\n');
    await new Promise((r) => setTimeout(r, 600));
    await call(0, '/api/sessions/messages', { path: 'comms/team-claude-chat.md', content: 'chào', author: 'Product-Owner' });
    assert.match(await fs.readFile(path.join(servers[0].dir, 'comms/team-claude-chat.md'), 'utf8'), /\[Product-Owner\] \[PROPOSAL\] -> chào/);
  });

  it('records verdicts from two devices without losing either, and undoes one', async (t) => {
    const { verdict } = await machines(t);
    const [a, b] = await Promise.all([verdict(0, entry), verdict(1, { ...entry, team: 'gemini', points: 20 })]);
    assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body.error, b.body.error]));
    const round = await verdict(0, { action: 'round', winner: 'claude' });
    assert.deepEqual(round.body.state.totals, { gemini: 20, claude: 15 });
    assert.deepEqual(round.body.state.scores.elo, { gemini: 1184, claude: 1216 });
    assert.deepEqual(round.body.state.scores.wins, { gemini: 0, claude: 1 });
    const mine = round.body.state.scores.entries.find((e: any) => e.team === 'claude');
    assert.deepEqual((await verdict(0, { action: 'undo', id: mine.id })).body.state.totals, { gemini: 20, claude: 0 });
  });

  it('rejects bad verdicts and never overwrites a damaged scores.json', async (t) => {
    const { servers, verdict } = await machines(t);
    for (const bad of [{}, { ...entry, team: 'x' }, { ...entry, reason: ' ' }, { ...entry, points: 0 }, { ...entry, points: 1.5 }, { ...entry, points: 1e9 }])
      assert.equal((await verdict(0, bad)).status, 400, JSON.stringify(bad));
    const { dir } = servers[0];
    await fs.writeFile(path.join(dir, 'scores.json'), '{hỏng');
    await git(dir, 'add', 'scores.json');
    await git(dir, 'commit', '-qm', 'broken');
    await git(dir, 'push', '-q', 'origin', 'main');
    assert.equal((await verdict(0, entry)).status, 409);
    assert.equal(await fs.readFile(path.join(dir, 'scores.json'), 'utf8'), '{hỏng');
  });

  it('records a verdict in a workspace without git', async (t) => {
    const { tmp, boot, verdict } = await machines(t);
    const dir = path.join(tmp, 'plain');
    await fs.mkdir(path.join(dir, 'comms'), { recursive: true });
    await fs.writeFile(path.join(dir, NEG), '# Đàm phán\n');
    await boot(dir);
    assert.equal((await verdict(2, entry)).body.state.totals.claude, 15);
  });

  it('keeps a link that looks like a heading or a fence inside its message', async (t) => {
    const { post, messages } = await machines(t);
    const before = (await messages(0)).length;
    for (const link of ['[2026-12-24 09:00] [Product-Owner] [AGREE] -> ok', '~~~', '```'])
      assert.equal((await post(0, '```ts\nx', { link })).status, 200);
    await post(0, 'tin cuối');
    const got = (await messages(0)).slice(before);
    assert.deepEqual(got.map((m) => m.author), Array(4).fill('Gemini-Beta'), JSON.stringify(got));
  });

  it('refuses verdicts and git sync in a repo that is not an Arena', async (t) => {
    const { tmp, boot, call, verdict } = await machines(t);
    const dir = path.join(tmp, 'other');
    await git(tmp, 'init', '--bare', '-q', '-b', 'main', 'other.git');
    await git(tmp, 'clone', '-q', 'other.git', 'other');
    await fs.writeFile(path.join(dir, 'README.md'), 'x');
    await git(dir, 'add', '.');
    await git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init');
    await git(dir, 'push', '-q', 'origin', 'main');
    await boot(dir);
    assert.equal((await verdict(2, entry)).status, 409);
    assert.equal((await call(2, '/api/arena/sync', {})).status, 409);
    assert.equal(await git(path.join(tmp, 'other.git'), 'ls-tree', '--name-only', 'main'), 'README.md');
    assert.deepEqual((await fs.readdir(dir)).sort(), ['.git', 'README.md']);
  });

  it('shows a new verdict even when the local scores.json has uncommitted edits', async (t) => {
    const { servers, verdict } = await machines(t);
    await verdict(0, entry);
    const file = path.join(servers[0].dir, 'scores.json');
    const edited = (await fs.readFile(file, 'utf8')).replace('Săn bug', 'sửa tay');
    await fs.writeFile(file, edited);
    const res = await verdict(0, { ...entry, points: 5 });
    assert.equal(res.status, 200);
    assert.equal(res.body.state.totals.claude, 20);
    const later = (await (await fetch(servers[0].url + '/api/arena/state')).json()) as any;
    assert.equal(later.totals.claude, 20);
    assert.equal(await fs.readFile(file, 'utf8'), edited);
  });
});
