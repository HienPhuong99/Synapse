import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ARENA_CHANNELS, getArenaChannelMeta, mergeArenaChannel, normalizeRelPath, resolveArenaChannel } from '@synapse/shared';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;
const VALID_REMOTE_RE = /^[A-Za-z0-9._-]+$/;
const VALID_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const NON_FF_RE = /(?:rejected|fetch first|non-fast-forward|updates were rejected)/i;

const workspaceLocks = new Map<string, Promise<unknown>>();

export interface ArenaGitPullResult {
  ok: boolean;
  synced: boolean;
  branch?: string;
  remote?: string;
  error?: string;
  detail?: string;
}

export interface ArenaGitPushResult {
  ok: boolean;
  committed: boolean;
  pushed: boolean;
  branch?: string;
  remote?: string;
  commitSha?: string;
  attempts: number;
  error?: string;
  detail?: string;
}

function runWithLock<T>(workspaceRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(workspaceRoot).toLowerCase();
  const prev = workspaceLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const release = () => {
    if (workspaceLocks.get(key) === settled) {
      workspaceLocks.delete(key);
    }
  };
  const settled: Promise<void> = next.then(release, release);
  workspaceLocks.set(key, settled);
  return next;
}

function assertValidRemote(remote: string): string {
  const trimmed = remote.trim();
  if (!trimmed || trimmed.startsWith('-') || !VALID_REMOTE_RE.test(trimmed)) {
    throw new Error(`Invalid git remote name: "${remote}"`);
  }
  return trimmed;
}

function assertValidBranch(branch: string): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed === 'HEAD' ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    !VALID_BRANCH_RE.test(trimmed)
  ) {
    throw new Error(`Invalid or detached git branch: "${branch}"`);
  }
  return trimmed;
}

function sanitizeCommitMessage(msg: string): string {
  const cleaned = msg.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  return cleaned || 'comms: update arena channel';
}

function extractGitError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const e = err as { stderr?: string; stdout?: string; message?: string };
  return (e.stderr || e.stdout || e.message || 'Git command failed').trim();
}

async function execGitRaw(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
  });
  return stdout;
}

async function execGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ stdout: string }> {
  return { stdout: (await execGitRaw(cwd, args, env)).trim() };
}

async function getGitContext(cwd: string, remote: string): Promise<{
  isRepo: boolean;
  branch?: string;
  hasRemote: boolean;
}> {
  try {
    const inside = await execGit(cwd, ['rev-parse', '--is-inside-work-tree']);
    if (inside.stdout !== 'true') return { isRepo: false, hasRemote: false };
  } catch {
    return { isRepo: false, hasRemote: false };
  }

  let branch: string | undefined;
  try {
    const res = await execGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    branch = assertValidBranch(res.stdout);
  } catch {
    return { isRepo: true, hasRemote: false };
  }

  let hasRemote = false;
  try {
    await execGit(cwd, ['remote', 'get-url', remote]);
    hasRemote = true;
  } catch {
    hasRemote = false;
  }

  return { isRepo: true, branch, hasRemote };
}

const trackingRef = (remote: string, branch: string) => `refs/remotes/${remote}/${branch}`;

/** Updates and returns the remote tip. Never goes through FETCH_HEAD: another process may be fetching here too. */
async function fetchTip(cwd: string, remote: string, branch: string): Promise<string> {
  const ref = trackingRef(remote, branch);
  await execGit(cwd, ['fetch', '--quiet', '--no-write-fetch-head', remote, `+refs/heads/${branch}:${ref}`]);
  return (await execGit(cwd, ['rev-parse', '--verify', ref])).stdout;
}

/** File content at a commit, or null when the commit has no such file. */
async function fileAt(cwd: string, commit: string, file: string): Promise<string | null> {
  const listed = await execGit(cwd, ['ls-tree', '--name-only', commit, '--', file]);
  return listed.stdout ? execGitRaw(cwd, ['cat-file', 'blob', `${commit}:${file}`]) : null;
}

const mergeBase = async (cwd: string, a: string, b: string) => (await execGit(cwd, ['merge-base', a, b])).stdout;
const lf = (s: string) => s.replace(/\r\n/g, '\n');

/**
 * Moves the local branch onto `tip`. Channels with messages that are not pushed yet are set aside,
 * then written back as remote text + local messages, so git never sees two versions to merge.
 */
async function integrate(cwd: string, tip: string): Promise<string> {
  const head = (await execGit(cwd, ['rev-parse', 'HEAD'])).stdout;
  const base = await mergeBase(cwd, 'HEAD', tip);
  if (base === tip) return 'Already up to date.';
  const canFastForward = base === head;

  const aside: Array<{ file: string; abs: string; local: string; baseRaw: string; inHead: boolean }> = [];
  for (const { filePath: file } of ARENA_CHANNELS) {
    const abs = path.join(cwd, file);
    const local = await fs.readFile(abs, 'utf8').catch(() => null);
    if (local === null) continue;
    const headRaw = await fileAt(cwd, head, file);
    if (headRaw !== null && lf(headRaw) === lf(local)) continue;
    const baseRaw = (await fileAt(cwd, base, file)) ?? '';
    const remoteRaw = await fileAt(cwd, tip, file);
    if (canFastForward && (remoteRaw ?? '') === baseRaw) continue; // git leaves this file alone
    if (mergeArenaChannel(baseRaw, local, remoteRaw ?? '') === null) {
      throw new Error(`${file} có tin cũ bị sửa hoặc xoá ở máy này. Khôi phục phần đó rồi đồng bộ lại.`);
    }
    aside.push({ file, abs, local, baseRaw, inHead: headRaw !== null });
  }

  // The only copy of unpushed messages is about to leave the working tree: keep one on disk.
  const gitDir = (await execGit(cwd, ['rev-parse', '--absolute-git-dir'])).stdout;
  for (const f of aside) {
    const backup = path.join(gitDir, 'synapse-arena-backup', f.file);
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.writeFile(backup, f.local);
  }

  let moved = false;
  try {
    for (const f of aside) {
      if (f.inHead) await execGit(cwd, ['checkout', 'HEAD', '--', f.file]);
      else await fs.rm(f.abs);
    }
    try {
      await execGit(cwd, canFastForward ? ['merge', '--ff-only', '--quiet', tip] : ['rebase', '--quiet', tip]);
      moved = true;
    } catch (err) {
      if (!canFastForward) await execGit(cwd, ['rebase', '--abort']).catch(() => undefined);
      throw err;
    }
  } finally {
    for (const f of aside) {
      const now = moved ? await fs.readFile(f.abs, 'utf8').catch(() => '') : '';
      const next = moved ? (mergeArenaChannel(f.baseRaw, f.local, now) ?? f.local) : f.local;
      const eol = f.local.includes('\r\n') ? '\r\n' : '\n';
      if (next !== now || !moved) await fs.writeFile(f.abs, lf(next).replace(/\n/g, eol));
    }
  }
  return 'Đã cập nhật.';
}

export async function pullArenaComms(workspaceRoot: string, remoteInput = 'origin'): Promise<ArenaGitPullResult> {
  const remote = assertValidRemote(remoteInput);
  const cwd = path.resolve(workspaceRoot);

  return runWithLock(cwd, async () => {
    const ctx = await getGitContext(cwd, remote);
    if (!ctx.isRepo) {
      return { ok: false, synced: false, error: 'Thư mục workspace không phải là git repository.' };
    }
    if (!ctx.branch) {
      return { ok: false, synced: false, error: 'Không xác định được branch hiện tại (HEAD detached?).' };
    }
    if (!ctx.hasRemote) {
      return { ok: false, synced: false, branch: ctx.branch, remote, error: `Không tìm thấy remote "${remote}".` };
    }
    try {
      const detail = await integrate(cwd, await fetchTip(cwd, remote, ctx.branch));
      return { ok: true, synced: true, branch: ctx.branch, remote, detail };
    } catch (err) {
      return {
        ok: false,
        synced: false,
        branch: ctx.branch,
        remote,
        error: 'Không kéo được tin mới. Tin chưa đẩy ở máy này vẫn còn nguyên.',
        detail: extractGitError(err),
      };
    }
  });
}

/** Builds a commit on top of `parent` that changes `file` and nothing else, without touching the working tree. */
async function commitFileOnto(cwd: string, parent: string, file: string, content: string, message: string): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'synapse-arena-commit-'));
  try {
    const index = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    await fs.writeFile(path.join(tmp, 'blob'), content);
    const blob = (await execGit(cwd, ['hash-object', '-w', '--no-filters', path.join(tmp, 'blob')])).stdout;
    await execGit(cwd, ['read-tree', parent], index);
    await execGit(cwd, ['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], index);
    const tree = (await execGit(cwd, ['write-tree'], index)).stdout;
    return (await execGit(cwd, ['commit-tree', tree, '-p', parent, '-m', message])).stdout;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Pushes one file as one commit on top of the remote branch, so unrelated local commits are never
 * published. `build` gets the remote text and is called again whenever someone else pushed first.
 */
async function publishFile(
  workspaceRoot: string,
  file: string,
  message: string,
  build: (cwd: string, tip: string, remoteRaw: string | null) => Promise<string>,
  options?: { remote?: string; maxRetries?: number }
): Promise<ArenaGitPushResult> {
  const remote = assertValidRemote(options?.remote ?? 'origin');
  const maxRetries = Math.max(1, Math.min(10, options?.maxRetries ?? 5));
  const cwd = path.resolve(workspaceRoot);

  return runWithLock(cwd, async () => {
    const ctx = await getGitContext(cwd, remote);
    const result = { ok: false, committed: false, pushed: false, branch: ctx.branch, remote, attempts: 0 };
    if (!ctx.isRepo || !ctx.branch || !ctx.hasRemote) {
      return { ...result, error: `Cần một git repo đang ở trên branch và có remote "${remote}".` };
    }
    const branch = ctx.branch;
    try {
      // The first try trusts the tip we already know; a rejected push tells us to fetch.
      let tip = await execGit(cwd, ['rev-parse', '--verify', trackingRef(remote, branch)]).then(
        (r) => r.stdout,
        () => fetchTip(cwd, remote, branch)
      );
      for (;;) {
        result.attempts += 1;
        const remoteRaw = await fileAt(cwd, tip, file);
        const content = await build(cwd, tip, remoteRaw);
        if (content === remoteRaw) {
          return { ...result, ok: true, detail: 'Không có thay đổi mới để đẩy.' };
        }
        const sha = await commitFileOnto(cwd, tip, file, content, sanitizeCommitMessage(message));
        try {
          await execGit(cwd, ['push', '--quiet', remote, `${sha}:refs/heads/${branch}`]);
        } catch (err) {
          if (!NON_FF_RE.test(extractGitError(err)) || result.attempts >= maxRetries) throw err;
          tip = await fetchTip(cwd, remote, branch);
          continue;
        }
        const detail = await integrate(cwd, sha).then(
          () => undefined,
          (err) => `Đã đẩy lên remote, nhưng bản ở máy này chưa cập nhật được: ${extractGitError(err)}`
        );
        return { ...result, ok: true, committed: true, pushed: true, commitSha: sha.slice(0, 7), detail };
      }
    } catch (err) {
      return { ...result, error: 'Chưa đẩy được lên remote.', detail: extractGitError(err) };
    }
  });
}

export async function commitAndPushArenaFile(
  workspaceRoot: string,
  relFilePath: string,
  commitMessage: string,
  options?: { remote?: string; maxRetries?: number }
): Promise<ArenaGitPushResult> {
  const channel = resolveArenaChannel(normalizeRelPath(relFilePath));
  if (!channel) {
    throw new Error(`Refusing to commit non-Arena comms file: "${relFilePath}"`);
  }
  const file = getArenaChannelMeta(channel).filePath;
  return publishFile(
    workspaceRoot,
    file,
    commitMessage,
    async (cwd, tip, remoteRaw) => {
      const baseRaw = (await fileAt(cwd, await mergeBase(cwd, 'HEAD', tip), file)) ?? '';
      const local = await fs.readFile(path.join(cwd, file), 'utf8');
      const merged = mergeArenaChannel(baseRaw, local, remoteRaw ?? '');
      if (merged === null) throw new Error(`${file} có tin cũ bị sửa hoặc xoá ở máy này.`);
      return merged;
    },
    options
  );
}

/** Applies a Judge decision to the scores on the remote, so two devices cannot overwrite each other. */
export function publishArenaScores(
  workspaceRoot: string,
  message: string,
  update: (raw: string | null) => string
): Promise<ArenaGitPushResult> {
  return publishFile(workspaceRoot, 'scores.json', message, async (_cwd, _tip, raw) => update(raw));
}

/**
 * scores.json as last seen on the remote, or null without one. Verdicts apply to this version, so it is
 * also the one to show: the local copy lags behind whenever it has edits git will not overwrite.
 */
export async function publishedArenaScores(workspaceRoot: string, remote = 'origin'): Promise<string | null> {
  const cwd = path.resolve(workspaceRoot);
  try {
    const branch = assertValidBranch((await execGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout);
    return await execGitRaw(cwd, ['cat-file', 'blob', `${trackingRef(remote, branch)}:scores.json`]);
  } catch {
    return null;
  }
}

/** True when the workspace can publish, i.e. it is a git repo on a branch with this remote. */
export async function canPublishArena(workspaceRoot: string, remote = 'origin'): Promise<boolean> {
  const ctx = await getGitContext(path.resolve(workspaceRoot), remote);
  return ctx.isRepo && Boolean(ctx.branch) && ctx.hasRemote;
}
