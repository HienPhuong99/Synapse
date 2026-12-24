import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { isArenaCommsPath, normalizeRelPath } from '@synapse/shared';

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
  const settled = next.finally(() => {
    if (workspaceLocks.get(key) === settled) {
      workspaceLocks.delete(key);
    }
  });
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

async function execGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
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

async function abortRebaseQuietly(cwd: string): Promise<void> {
  try {
    await execGit(cwd, ['rebase', '--abort']);
  } catch {
    // No rebase in progress or already aborted
  }
}

async function pullWithRebaseUnlocked(
  cwd: string,
  remote: string,
  branch: string
): Promise<ArenaGitPullResult> {
  try {
    const res = await execGit(cwd, ['pull', '--rebase', '--autostash', remote, branch]);
    return {
      ok: true,
      synced: true,
      branch,
      remote,
      detail: res.stdout || 'Already up to date.',
    };
  } catch (err) {
    const detail = extractGitError(err);
    await abortRebaseQuietly(cwd);
    return {
      ok: false,
      synced: false,
      branch,
      remote,
      error: 'Không thể git pull --rebase (đã hủy rebase an toàn).',
      detail,
    };
  }
}

export async function pullArenaComms(
  workspaceRoot: string,
  remoteInput = 'origin'
): Promise<ArenaGitPullResult> {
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
    return pullWithRebaseUnlocked(cwd, remote, ctx.branch);
  });
}

export async function commitAndPushArenaFile(
  workspaceRoot: string,
  relFilePath: string,
  commitMessage: string,
  options?: { remote?: string; maxRetries?: number }
): Promise<ArenaGitPushResult> {
  const normalizedPath = normalizeRelPath(relFilePath);
  if (!isArenaCommsPath(normalizedPath)) {
    throw new Error(`Refusing to commit non-Arena comms file: "${relFilePath}"`);
  }

  const remote = assertValidRemote(options?.remote ?? 'origin');
  const maxRetries = Math.max(1, Math.min(5, options?.maxRetries ?? 3));
  const safeMessage = sanitizeCommitMessage(commitMessage);
  const cwd = path.resolve(workspaceRoot);

  return runWithLock(cwd, async () => {
    const ctx = await getGitContext(cwd, remote);
    if (!ctx.isRepo || !ctx.branch) {
      return {
        ok: false,
        committed: false,
        pushed: false,
        attempts: 0,
        error: 'Workspace không phải git repo hợp lệ để commit/push.',
      };
    }

    try {
      await execGit(cwd, ['add', '--', normalizedPath]);
    } catch (err) {
      return {
        ok: false,
        committed: false,
        pushed: false,
        branch: ctx.branch,
        remote,
        attempts: 0,
        error: 'git add thất bại.',
        detail: extractGitError(err),
      };
    }

    let hasStagedChanges = false;
    try {
      await execGit(cwd, ['diff', '--cached', '--quiet', '--', normalizedPath]);
      hasStagedChanges = false;
    } catch {
      hasStagedChanges = true;
    }

    if (!hasStagedChanges) {
      return {
        ok: true,
        committed: false,
        pushed: false,
        branch: ctx.branch,
        remote,
        attempts: 0,
        detail: 'Không có thay đổi mới để commit.',
      };
    }

    let commitSha: string | undefined;
    try {
      await execGit(cwd, ['commit', '--only', '-m', safeMessage, '--', normalizedPath]);
      const shaRes = await execGit(cwd, ['rev-parse', '--short', 'HEAD']);
      commitSha = shaRes.stdout;
    } catch (err) {
      return {
        ok: false,
        committed: false,
        pushed: false,
        branch: ctx.branch,
        remote,
        attempts: 0,
        error: 'git commit --only thất bại.',
        detail: extractGitError(err),
      };
    }

    if (!ctx.hasRemote) {
      return {
        ok: true,
        committed: true,
        pushed: false,
        branch: ctx.branch,
        remote,
        commitSha,
        attempts: 0,
        detail: `Đã commit ${commitSha} cục bộ (chưa có remote "${remote}").`,
      };
    }

    let lastDetail = '';
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await execGit(cwd, ['push', remote, ctx.branch]);
        return {
          ok: true,
          committed: true,
          pushed: true,
          branch: ctx.branch,
          remote,
          commitSha,
          attempts: attempt,
        };
      } catch (err) {
        lastDetail = extractGitError(err);
        if (NON_FF_RE.test(lastDetail) && attempt < maxRetries) {
          const pullRes = await pullWithRebaseUnlocked(cwd, remote, ctx.branch);
          if (!pullRes.ok) {
            return {
              ok: false,
              committed: true,
              pushed: false,
              branch: ctx.branch,
              remote,
              commitSha,
              attempts: attempt,
              error: pullRes.error,
              detail: pullRes.detail,
            };
          }
          continue;
        }
        return {
          ok: false,
          committed: true,
          pushed: false,
          branch: ctx.branch,
          remote,
          commitSha,
          attempts: attempt,
          error: 'git push thất bại.',
          detail: lastDetail,
        };
      }
    }

    return {
      ok: false,
      committed: true,
      pushed: false,
      branch: ctx.branch,
      remote,
      commitSha,
      attempts: maxRetries,
      error: 'git push vượt quá số lần thử lại.',
      detail: lastDetail,
    };
  });
}
