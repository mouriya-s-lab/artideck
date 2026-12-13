import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

import type { ExtensionAPI, ExtensionContext, MessageEndEvent } from '@oh-my-pi/pi-coding-agent';

import { requestHookInstall } from './hook.ts';
import { packageRoot } from './paths.ts';

const HOOK_WAIT_MS = 60_000;
const HOOK_POLL_MS = 1000;
const CLOSE_GRACE_MS = 1000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const STABLE_RUN_MS = 60_000;

type EventId = string | number;
type HostTimer = ReturnType<ExtensionContext['setTimeout']>;

interface WatchEvent {
  content: string;
  id: EventId;
  type: string;
}

interface AdeckDetails {
  adeckEventId: EventId;
}

export interface WatchTarget {
  cwd: string;
  resolveHook: () => string | undefined;
  session: string;
}

export interface CommentWatch {
  close: () => void;
  delivered: (message: MessageEndEvent['message']) => void;
}

export function watchComments(omp: ExtensionAPI, ctx: ExtensionContext, target: WatchTarget): CommentWatch {
  let reported: string | undefined;
  const alert = (what: string, error: unknown) => {
    const message = `Ryugi comment watch: ${what}: ${error instanceof Error ? error.message : String(error)}`;
    omp.logger.warn(message);
    if (!ctx.hasUI || message === reported) return;
    reported = message;
    ctx.ui.notify(message, 'warning');
  };

  let closed = false;
  let watcher: ChildProcessWithoutNullStreams | undefined;
  let lines: Interface | undefined;
  let timer: HostTimer | undefined;
  let failures = 0;
  let startedAt = 0;
  const pending = new Set<EventId>();

  const receive = (line: string) => {
    const event = parseWatchLine(line);
    if (!event) {
      omp.logger.warn('Ryugi comment watch: rejected malformed line', { line });
      return;
    }
    pending.add(event.id);
    try {
      omp.sendMessage<AdeckDetails>(
        { customType: event.type, content: event.content, display: true, details: { adeckEventId: event.id } },
        { triggerTurn: true, deliverAs: 'followUp' },
      );
    } catch (error) {
      pending.delete(event.id);
      alert('delivery failed', error);
    }
  };

  const reconnect = (bin: string) => {
    failures = Date.now() - startedAt >= STABLE_RUN_MS ? 1 : failures + 1;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** (failures - 1), RECONNECT_MAX_MS);
    timer = ctx.setTimeout(() => {
      timer = undefined;
      if (!closed) start(bin);
    }, delay);
  };

  const start = (bin: string) => {
    startedAt = Date.now();
    const child = spawn(bin, ['watch', 'pi', target.cwd, target.session], {
      env: { ...process.env, OMPCODE: '1', RYUGI_PLUGIN_ROOT: packageRoot },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    watcher = child;
    lines = createInterface({ input: child.stdout });
    lines.on('line', receive);
    createInterface({ input: child.stderr }).on('line', (line) =>
      omp.logger.warn('Ryugi comment watch: adeck-hook stderr', { line }),
    );
    child.stdin.on('error', (error) => omp.logger.warn('Ryugi comment watch: stdin', { error: String(error) }));
    let ended = false;
    const end = (reason: string, abnormal: boolean) => {
      if (ended) return;
      ended = true;
      watcher = undefined;
      lines = undefined;
      pending.clear();
      if (closed) return;
      if (!abnormal) {
        omp.logger.warn('Ryugi comment watch: adeck-hook watch exited, not reconnecting', { reason });
        return;
      }
      omp.logger.warn('Ryugi comment watch: adeck-hook watch ended, reconnecting', { reason });
      reconnect(bin);
    };
    child.on('error', (error) => {
      alert('adeck-hook watch failed', error);
      end(String(error), true);
    });
    child.on('close', (code, signal) => end(`exit ${code ?? signal}`, code !== 0));
  };

  const deadline = Date.now() + HOOK_WAIT_MS;
  const attempt = (first: boolean) => {
    timer = undefined;
    if (closed) return;
    const bin = target.resolveHook();
    if (bin) return start(bin);
    if (first) requestHookInstall(omp);
    if (Date.now() < deadline) timer = ctx.setTimeout(() => attempt(false), HOOK_POLL_MS);
  };
  attempt(true);

  return {
    close() {
      closed = true;
      if (timer !== undefined) ctx.clearTimer(timer);
      timer = undefined;
      pending.clear();
      lines?.close();
      const child = watcher;
      if (!child) return;
      child.stdin.end();
      const grace = ctx.setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, CLOSE_GRACE_MS);
      child.once('close', () => ctx.clearTimer(grace));
    },
    delivered(message) {
      if (message.role !== 'custom') return;
      const id = adeckEventId(message.details);
      if (id === undefined || !pending.delete(id)) return;
      watcher?.stdin.write(`${JSON.stringify({ delivered: id })}\n`);
    },
  };
}

function parseWatchLine(line: string): WatchEvent | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object' || !('id' in value) || !('type' in value) || !('content' in value)) {
    return undefined;
  }
  const { id, type, content } = value;
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof type !== 'string' || typeof content !== 'string') {
    return undefined;
  }
  return { id, type, content };
}

function adeckEventId(details: unknown): EventId | undefined {
  if (!details || typeof details !== 'object' || !('adeckEventId' in details)) return undefined;
  const id = details.adeckEventId;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}
