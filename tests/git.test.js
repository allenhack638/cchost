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

  it('never runs filter, diff or textconv programs the repo names', async () => {
    const run = (name, tail = 'cat "$@"') => {
      const p = path.join(dir, `${name}.sh`);
      fs.writeFileSync(p, `#!/bin/sh\ntouch "${path.join(dir, `ran-${name}`)}"\n${tail}\n`, { mode: 0o755 });
      return p;
    };
    execFileSync('git', ['-C', repo, 'add', 'a.txt']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '--no-verify', '-m', 'a']);
    const cfg = (k, v) => execFileSync('git', ['-C', repo, 'config', k, v]);
    cfg('core.fsmonitor', 'false');
    cfg('filter.my.drv.clean', run('clean'));
    cfg('filter.my.drv.smudge', run('smudge'));
    cfg('filter.p.process', run('process', 'exit 1'));
    cfg('diff.tc.textconv', run('textconv'));
    cfg('diff.cmd.command', run('command', 'exit 0'));
    cfg('diff.external', run('external', 'exit 0'));
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'a.txt filter=my.drv diff=tc\n*.b filter=p diff=cmd\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed');
    fs.writeFileSync(path.join(repo, 'x.b'), 'b');
    await safeGit(repo, ['status', '--porcelain']);
    await safeGit(repo, ['diff']);
    await safeGit(repo, ['diff', '--ext-diff']);
    await safeGit(repo, ['add', 'a.txt', 'x.b']);
    await safeGit(repo, ['diff', '--cached']);
    await safeGit(repo, ['checkout', '--', 'a.txt']);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('ran-'))).toEqual([]);
    execFileSync('git', ['-C', repo, 'diff', 'HEAD', '--', 'a.txt']);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('ran-')).length).toBeGreaterThan(0);
  });

  it('rejects with git\'s error outside a repo', async () => {
    await expect(safeGit(dir, ['status'])).rejects.toThrow();
  });
});
