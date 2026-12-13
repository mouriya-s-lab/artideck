import { spawn } from 'node:child_process';

export type HubEventName = 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PermissionRequest' | 'Stop' | 'SessionEnd';

export interface AgentSession {
  cwd: string;
  session: string;
}

export interface ToolUse {
  input?: unknown;
  toolName: string;
}

interface HookInput {
  cwd: string;
  hook_event_name: HubEventName;
  session_id: string;
  tool_input?: object;
  tool_name?: string;
}

export interface StatusQueue {
  idle: () => Promise<void>;
  report: (bin: string, at: AgentSession, name: HubEventName, tool?: ToolUse) => void;
  supersede: () => void;
}

export function hookInput(name: HubEventName, at: AgentSession, tool?: ToolUse): HookInput {
  const input: HookInput = { session_id: at.session, hook_event_name: name, cwd: at.cwd };
  if (name === 'PreToolUse' && tool) {
    input.tool_name = tool.toolName;
    if (tool.input && typeof tool.input === 'object') input.tool_input = tool.input;
  }
  return input;
}

export function createStatusQueue(onError: (error: unknown) => void): StatusQueue {
  let tail = Promise.resolve();
  let superseded = false;
  return {
    idle: () => tail,
    report(bin, at, name, tool) {
      const payload = JSON.stringify(hookInput(name, at, tool));
      tail = tail
        .then(() => (superseded && name !== 'SessionEnd' ? undefined : deliver(bin, at.cwd, payload)))
        .catch(onError);
    },
    supersede() {
      superseded = true;
    },
  };
}

function deliver(bin: string, cwd: string, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['event', 'omp', cwd], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    child.on('error', reject);
    child.on('close', () => resolve());
    child.stdin.on('error', reject);
    child.stdin.end(payload);
  });
}
