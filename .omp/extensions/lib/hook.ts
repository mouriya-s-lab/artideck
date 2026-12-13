import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

import { packageRoot, skillsDir } from './paths.ts';

export function nodeBin(execPath = process.execPath): string {
  return /(?:^|[\\/])(?:node|bun)(?:\.exe)?$/i.test(execPath) ? execPath : 'node';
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

export function requestHookInstall(omp: ExtensionAPI): void {
  const installer = spawn(nodeBin(), [join(skillsDir, 'artifacts', 'app', 'ryugi.cjs'), 'hook-install'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  installer.on('error', (error) => omp.logger.warn('Ryugi adeck-hook install failed', { error: String(error) }));
  installer.unref();
}
