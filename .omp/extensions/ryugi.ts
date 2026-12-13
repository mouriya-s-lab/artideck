import { createHash } from 'node:crypto';

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolApprovalRequestedEvent,
  ToolApprovalResolvedEvent,
} from '@oh-my-pi/pi-coding-agent';

import { type AgentSession, createStatusQueue, type HubEventName, type ToolUse } from './lib/agent-status.ts';
import { BOOTSTRAP_CUSTOM_TYPE, bootstrapInContext, getBootstrapContent } from './lib/bootstrap.ts';
import { type CommentWatch, watchComments } from './lib/comment-watch.ts';
import { hookBin } from './lib/hook.ts';

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const SHUTDOWN_DRAIN_MS = 1000;
const SESSION_END_MS = 700;

const isMain = (ctx: ExtensionContext) => ctx.agent.kind === 'main';

export default function ryugiOmpExtension(omp: ExtensionAPI) {
  let hook: string | undefined;
  const resolveHook = () => (hook ??= hookBin() ?? undefined);
  const queue = createStatusQueue((error) => omp.logger.warn('Ryugi status event failed', { error: String(error) }));
  let channel: CommentWatch | undefined;
  let session: string | undefined;
  let current: AgentSession | undefined;
  const foreignToolCalls = new Set<string>();
  const reportsApproval = (event: ToolApprovalRequestedEvent | ToolApprovalResolvedEvent, ctx: ExtensionContext) =>
    isMain(ctx) &&
    !foreignToolCalls.has(event.toolCallId) &&
    (event.sessionId === '' || event.sessionId === ctx.sessionManager.getSessionId());
  const report = (name: HubEventName, tool?: ToolUse) => {
    const bin = resolveHook();
    if (bin && current) queue.report(bin, current, name, tool);
  };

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
    foreignToolCalls.clear();
    stopCommentWatch();
    current = { cwd: ctx.cwd, session: sessionUuid };

    const hasOuterHost = Boolean(
      process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || process.env.ANTIGRAVITY_CONVERSATION_ID,
    );
    if (!hasOuterHost && (ctx.mode === 'tui' || ctx.mode === 'rpc')) {
      channel = watchComments(omp, ctx, { cwd: ctx.cwd, session: sessionUuid, resolveHook });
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
    if (await settlesWithin(ctx, queue.idle(), SHUTDOWN_DRAIN_MS)) return;
    queue.supersede();
    await settlesWithin(ctx, queue.idle(), SESSION_END_MS);
  });

  omp.on('tool_execution_start', async (event, ctx) => {
    if (isMain(ctx)) report('PreToolUse', { toolName: event.toolName, input: event.args });
  });
  omp.on('tool_execution_end', async (_event, ctx) => {
    if (isMain(ctx)) report('PostToolUse');
  });
  omp.on('tool_call', async (event, ctx) => {
    const parent = event.parentToolCallId;
    if (!isMain(ctx) || (parent !== undefined && foreignToolCalls.has(parent))) foreignToolCalls.add(event.toolCallId);
  });
  omp.on('tool_approval_requested', async (event, ctx) => {
    if (reportsApproval(event, ctx)) report('PermissionRequest');
  });
  omp.on('tool_approval_resolved', async (event, ctx) => {
    if (event.approved && reportsApproval(event, ctx)) report('PreToolUse', { toolName: event.toolName });
  });
  omp.on('agent_end', async (event, ctx) => {
    if (isMain(ctx) && !event.willContinue && !event.awaitingAsyncWork) report('Stop');
  });
  omp.on('message_end', async (event, ctx) => {
    if (isMain(ctx)) channel?.delivered(event.message);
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

function settlesWithin(ctx: ExtensionContext, work: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = ctx.setTimeout(() => resolve(false), ms);
    void work.then(() => {
      ctx.clearTimer(timer);
      resolve(true);
    });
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
