import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';

import { type AgentSession, type HubEventName, reportAgentEvent, type ToolCall } from './lib/agent-status.ts';
import { BOOTSTRAP_CUSTOM_TYPE, bootstrapInContext, getBootstrapContent } from './lib/bootstrap.ts';
import { packageRoot, skillsDir } from './lib/paths.ts';

// `process.execPath` is only a JavaScript runtime under node/bun. omp.exe embeds bun and reports itself,
// so spawning it with a script path starts a whole new omp session that loads this extension again.
export function nodeBin(execPath = process.execPath): string {
  return /(?:^|[\\/])(?:node|bun)(?:\.exe)?$/i.test(execPath) ? execPath : 'node';
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const HOOK_WAIT_MS = 60_000;

const isMain = (ctx: ExtensionContext) => ctx.agent.kind === 'main';

export default function ryugiOmpExtension(omp: ExtensionAPI) {
  let channel: { close: () => void } | undefined;
  let session: string | undefined;
  let current: AgentSession | undefined;
  const report = (name: HubEventName, tool?: ToolCall) => reportAgentEvent(hookBin(), current, name, tool);

  const stopCommentWatch = () => {
    channel?.close();
    channel = undefined;
  };

  // `/new` and `/resume` (session_switch) and `/fork` (session_branch) change the session inside one omp
  // process without another session_start. The bash tool follows the new id, so `ryugi start` subscribes
  // it; the comment watch has to follow it too, or the new session's comments never arrive.
  const followSession = (ctx: ExtensionContext) => {
    const sessionUuid = toSessionUuid(ctx.sessionManager.getSessionId());
    const key = `${ctx.cwd}\n${sessionUuid}`;
    if (key === session) return;
    session = key;
    stopCommentWatch();
    current = { cwd: ctx.cwd, session: sessionUuid };

    const hasOuterHost = Boolean(
      process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || process.env.ANTIGRAVITY_CONVERSATION_ID,
    );
    if (!hasOuterHost && (ctx.mode === 'tui' || ctx.mode === 'rpc')) {
      channel = watchComments(omp, ctx, ctx.cwd, sessionUuid);
    }
  };

  const enterSession = async (ctx: ExtensionContext) => {
    followSession(ctx);
    await ctx.hideSkill('route');
  };

  omp.on('session_start', async (_event, ctx) => {
    if (isMain(ctx)) await enterSession(ctx);
  });
  omp.on('session_switch', async (_event, ctx) => {
    if (isMain(ctx)) await enterSession(ctx);
  });
  omp.on('session_branch', async (_event, ctx) => {
    if (isMain(ctx)) await enterSession(ctx);
  });

  omp.on('session_shutdown', async (_event, ctx) => {
    if (!isMain(ctx)) return;
    report('SessionEnd');
    stopCommentWatch();
  });

  omp.on('tool_call', async (event, ctx) => {
    if (isMain(ctx)) report('PreToolUse', event);
  });
  omp.on('tool_result', async (_event, ctx) => {
    if (isMain(ctx)) report('PostToolUse');
  });
  omp.on('tool_approval_requested', async (_event, ctx) => {
    if (isMain(ctx)) report('PermissionRequest');
  });
  omp.on('agent_end', async (_event, ctx) => {
    if (isMain(ctx)) report('Stop');
  });

  // Claude Code's SessionStart semantics: the bootstrap is persisted once, right after the first user
  // message, and replayed unchanged by every later request, so the prompt-cache prefix never moves.
  // Whether it is still in model context is read from the session itself, so a resumed session does
  // not get a second copy, and compaction, `/clear` and `/new`/`/resume`/`/fork` (which leave a context
  // without it) get a fresh one with the next prompt.
  omp.on('before_agent_start', async (event, ctx) => {
    if (event.reason === 'revive' || !isMain(ctx)) return;
    report('UserPromptSubmit');
    if (bootstrapInContext(omp, ctx)) return;

    const bootstrap = getBootstrapContent();
    if (!bootstrap) return;

    return {
      message: {
        customType: BOOTSTRAP_CUSTOM_TYPE,
        content: bootstrap,
        display: false,
        attribution: 'agent' as const,
      },
    };
  });
}

export function toSessionUuid(sessionId: string): string {
  if (UUID.test(sessionId)) return sessionId;
  const hash = createHash('sha256').update(`omp:${sessionId}`).digest('hex');
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `5${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-');
}

function executable(file: string): boolean {
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return false;
    return process.platform === 'win32' ? true : (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function resolveHookCandidate(basePath: string): string | null {
  if (executable(basePath)) return basePath;
  if (process.platform === 'win32' && !basePath.endsWith('.exe')) {
    const exe = `${basePath}.exe`;
    if (executable(exe)) return exe;
  }
  return null;
}

// ~/.artideck, or ~/.ryugi until the CLI moves it there.
function userStore(home = homedir()): string {
  const isDir = (dir: string) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const store = join(home, '.artideck');
  const legacy = join(home, '.ryugi');
  return !isDir(store) && isDir(legacy) ? legacy : store;
}

export function hookBin(home = homedir()): string | null {
  const override = process.env.RYUGI_HOOK_BIN;
  if (override) return resolveHookCandidate(override);
  const local = resolveHookCandidate(join(packageRoot, 'hook', 'target', 'release', 'adeck-hook'));
  if (local) return local;
  let version: string | undefined;
  try {
    version = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
  return resolveHookCandidate(join(userStore(home), 'hook', String(version), 'adeck-hook'));
}

function requestHookInstall() {
  try {
    spawn(nodeBin(), [join(skillsDir, 'artifacts', 'app', 'ryugi.cjs'), 'hook-install'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } catch {}
}

function watchComments(omp: ExtensionAPI, ctx: ExtensionContext, cwd: string, session: string) {
  let reported: string | undefined;
  const report = (error: unknown) => {
    const message = `Ryugi comment watch: ${error instanceof Error ? error.message : String(error)}`;
    if (message === reported) return;
    reported = message;
    try {
      ctx.ui.notify(message, 'warning');
    } catch {
      console.error(message);
    }
  };

  let closed = false;
  let child: ReturnType<typeof spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const start = (bin: string) => {
    const watcher = spawn(bin, ['watch', 'pi', cwd, session], {
      // omp marks only the shells it spawns with OMPCODE; the watcher needs it to name the agent OMP, not Pi.
      env: { ...process.env, OMPCODE: '1', RYUGI_PLUGIN_ROOT: packageRoot },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child = watcher;
    watcher.on('error', report);
    watcher.stdin?.on('error', () => {});
    createInterface({ input: watcher.stdout! }).on('line', (line) => {
      let event: { id: unknown; type: string; content: string };
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      try {
        Promise.resolve(
          omp.sendMessage(
            { customType: event.type, content: event.content, display: true },
            { triggerTurn: true, deliverAs: 'followUp' },
          ),
        ).then(() => watcher.stdin?.write(`${JSON.stringify({ delivered: event.id })}\n`), report);
      } catch (error) {
        report(error);
      }
    });
  };

  // OMP starts the watch once per session, so a first-run hook download is waited out rather than skipped.
  const deadline = Date.now() + HOOK_WAIT_MS;
  const attempt = (first: boolean) => {
    if (closed) return;
    const bin = hookBin();
    if (bin) return start(bin);
    if (first) requestHookInstall();
    if (Date.now() < deadline) timer = setTimeout(() => attempt(false), 1000);
  };
  attempt(true);

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      child?.kill();
    },
  };
}
