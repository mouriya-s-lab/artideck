import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';

import { skillsDir } from './paths.ts';

export const BOOTSTRAP_CUSTOM_TYPE = 'adeck-bootstrap';
const EXTREMELY_IMPORTANT_MARKER = '<EXTREMELY_IMPORTANT>';
const BOOTSTRAP_MARKER = 'adeck:route bootstrap for omp';
const bootstrapSkillPath = resolve(skillsDir, 'route', 'SKILL.md');

let cachedBootstrap: string | undefined;

export function getBootstrapContent(): string | null {
  if (cachedBootstrap !== undefined) return cachedBootstrap;

  let skillContent: string;
  try {
    skillContent = readFileSync(bootstrapSkillPath, 'utf8');
  } catch {
    return null;
  }
  cachedBootstrap = `${EXTREMELY_IMPORTANT_MARKER}
${BOOTSTRAP_MARKER}

You have Artideck.

The route skill (\`adeck:route\`) content is included below and is already loaded for this OMP session. Follow it now. Do not try to load route again.

${stripFrontmatter(skillContent)}

${ompToolMapping()}
</EXTREMELY_IMPORTANT>`;
  return cachedBootstrap;
}

export function bootstrapInContext(omp: ExtensionAPI, ctx: ExtensionContext): boolean {
  const { messages } = omp.pi.buildSessionContext(
    ctx.sessionManager.getEntries(),
    ctx.sessionManager.getLeafId(),
    undefined,
    { model: ctx.model },
  );
  return messages.some(
    (message) => message.role === 'custom' && message.customType === BOOTSTRAP_CUSTOM_TYPE,
  );
}

function stripFrontmatter(content: string): string {
  const match = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/);
  return (match ? match[1] : content).trim();
}

export function ompToolMapping(): string {
  return `## OMP tool mapping

OMP discovers installed skills automatically but does not expose a separate \`Skill\` tool. When a Ryugi instruction says to invoke a skill (such as \`adeck:brainstorming\`, \`adeck:artifacts\`, \`adeck:executing-specs\`, or \`adeck:verifying\`), load it with \`read\` using \`skill://<name>\` (or read its \`SKILL.md\` path directly). Using \`read\` is the native skill-loading mechanism on OMP.

OMP's built-in coding tools are lowercase:
- Read a file, read a skill, or fetch a URL: \`read\` (supports local paths, \`skill://<name>\`, and \`http(s)://\` URLs)
- Create or edit a file: \`write\`, \`edit\` (and \`ast_edit\` for structural edits)
- Run a shell command: \`bash\`
- Search file contents / find files by name: \`grep\`, \`glob\` / \`find\` (and \`ast_grep\` for AST queries)
- Search the web: \`web_search\`
- Ask your human partner a structured question: \`ask\`
- Create / update todos (treat older \`TodoWrite\` references as this): \`todo\`
- Dispatch a subagent (\`Subagent (general-purpose):\` template): \`task\` (with \`wait\` when awaiting async subagents)`;
}
