import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { safeGit } from '../lib/git.js';

const isWin = process.platform === 'win32';
const ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

let dir;
let repo;
let marker;
let hookMarker;
const saved = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-git-'));
  repo = path.join(dir, 'repo');
  marker = path.join(dir, 'marker');
  hookMarker = path.join(dir, 'hook-marker');
  fs.mkdirSync(repo);
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
  const hook = path.join(dir, 'hook.sh');
  fs.writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', hook]);
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\ntouch "${hookMarker}"\n`, { mode: 0o755 });
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(isWin)('safeGit', () => {
  it('the fixture repo really runs its fsmonitor program and hook under plain git', () => {
    execFileSync('git', ['-C', repo, 'status', '--porcelain']);
    expect(fs.existsSync(marker)).toBe(true);
    execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'y']);
    expect(fs.existsSync(hookMarker)).toBe(true);
  });

  it('never runs the repo\'s fsmonitor program or hooks', async () => {
    const st = await safeGit(repo, ['status', '--porcelain']);
    expect(st.stdout).toContain('a.txt');
    await safeGit(repo, ['add', 'a.txt']);
    await safeGit(repo, ['commit', '-q', '-m', 'x']);
    expect((await safeGit(repo, ['log', '--oneline'])).stdout).toMatch(/ x\n/);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(hookMarker)).toBe(false);
  });

  it('rejects with git\'s error outside a repo', async () => {
    await expect(safeGit(dir, ['status'])).rejects.toThrow();
  });
});
