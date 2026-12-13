import { spawn } from 'node:child_process';

export type HubEventName = 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PermissionRequest' | 'Stop' | 'SessionEnd';

export interface AgentSession {
  cwd: string;
  session: string;
}

export interface ToolCall {
  input?: unknown;
  toolName?: unknown;
}

export function hookInput(name: HubEventName, at: AgentSession, tool?: ToolCall): Record<string, unknown> {
  const input: Record<string, unknown> = { session_id: at.session, hook_event_name: name, cwd: at.cwd };
  if (name === 'PreToolUse' && typeof tool?.toolName === 'string') {
    input.tool_name = tool.toolName;
    if (tool.input && typeof tool.input === 'object') input.tool_input = tool.input;
  }
  return input;
}

export function reportAgentEvent(bin: string | null, at: AgentSession | undefined, name: HubEventName, tool?: ToolCall) {
  if (!bin || !at) return;
  try {
    const child = spawn(bin, ['event', 'omp', at.cwd], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(hookInput(name, at, tool)));
  } catch {}
}
