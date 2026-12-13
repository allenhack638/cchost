import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sessions from '../lib/sessions.js';

const isWin = process.platform === 'win32';

let home;
let realHomedir;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-sess-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
});

afterEach(() => {
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

const START = Date.UTC(2026, 11, 13, 10, 42, 1);
const LSTART = 'Sun Dec 13 10:42:01 2026';

function session(configDir, pid, extra = {}) {
  const d = path.join(configDir, 'sessions');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${pid}.json`), JSON.stringify({ pid, sessionId: `s-${pid}`, cwd: home, startedAt: START + 3000, ...extra }));
}

// A fake ps: lstart and `ps eww` command lines per pid.
function fakeExec(table) {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const pid = Number(args[args.indexOf('-p') + 1]);
    const row = table[pid];
    if (!row) throw Object.assign(new Error('no such process'), { code: 1 });
    if (args.includes('lstart=')) return { stdout: `${row.lstart || LSTART}\n` };
    return { stdout: `${row.command}\n` };
  };
  exec.calls = calls;
  return exec;
}

const profileDir = (name) => path.join(home, '.claude-profiles', name);
const alive = (pids) => (pid) => pids.includes(pid);

describe('parseLstart', () => {
  it('reads ps lstart as UTC', () => {
    expect(sessions.parseLstart(LSTART)).toBe(START);
    expect(sessions.parseLstart('Mon Jan  5 03:04:05 2026')).toBe(Date.UTC(2026, 0, 5, 3, 4, 5));
    expect(sessions.parseLstart('garbage')).toBe(null);
  });
});

describe('liveSessions on macOS', () => {
  it('keeps a running claude whose start time and config dir match', async () => {
    const dir = profileDir('work');
    session(dir, 101);
    const exec = fakeExec({ 101: { command: `/usr/local/bin/claude --resume TERM=xterm CLAUDE_CONFIG_DIR=${dir} HOME=${home}` } });
    const res = await sessions.liveSessions({ configDir: dir, exec, platform: 'darwin', alive: alive([101]) });
    expect(res).toEqual([expect.objectContaining({ pid: 101, sessionId: 's-101', cwd: home, verified: true })]);
    const lstartCall = exec.calls.find((c) => c.args.includes('lstart='));
    expect(lstartCall.opts.env.TZ).toBe('UTC');
    expect(lstartCall.opts.timeout).toBeGreaterThan(0);
  });

  it('drops dead pids, reused pids, other profiles and non-claude processes', async () => {
    const dir = profileDir('work');
    session(dir, 1);
    session(dir, 2);
    session(dir, 3);
    session(dir, 4);
    session(dir, 5);
    const exec = fakeExec({
      2: { lstart: 'Sun Dec 13 11:00:00 2026', command: `claude CLAUDE_CONFIG_DIR=${dir}` },
      3: { command: `claude CLAUDE_CONFIG_DIR=${profileDir('other')}` },
      4: { command: `/bin/zsh -l CLAUDE_CONFIG_DIR=${dir}` },
      5: { command: `node /n/lib/node_modules/@anthropic-ai/claude-code/cli.js CLAUDE_CONFIG_DIR=${dir} PATH=/bin` },
    });
    const res = await sessions.liveSessions({ configDir: dir, exec, platform: 'darwin', alive: alive([2, 3, 4, 5]) });
    expect(res.map((s) => s.pid)).toEqual([5]);
  });

  it('matches the default config dir only when CLAUDE_CONFIG_DIR is unset or points at it', async () => {
    const dir = path.join(home, '.claude');
    session(dir, 7);
    session(dir, 8);
    session(dir, 9);
    const exec = fakeExec({
      7: { command: 'claude TERM=xterm' },
      8: { command: `claude CLAUDE_CONFIG_DIR=${dir}` },
      9: { command: `claude CLAUDE_CONFIG_DIR=${profileDir('work')}` },
    });
    const res = await sessions.liveSessions({ configDir: dir, exec, platform: 'darwin', alive: alive([7, 8, 9]) });
    expect(res.map((s) => s.pid).sort()).toEqual([7, 8]);
  });

  it('matches the default config dir when home is spelled through a link', async () => {
    const link = path.join(fs.realpathSync(os.tmpdir()), `cc-sess-link-${process.pid}`);
    fs.symlinkSync(home, link, 'junction');
    os.homedir = () => link;
    try {
      const dir = path.join(link, '.claude');
      session(dir, 7);
      const res = await sessions.liveSessions({ configDir: dir, exec: fakeExec({ 7: { command: 'claude' } }), platform: 'darwin', alive: alive([7]) });
      expect(res.map((s) => s.pid)).toEqual([7]);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });

  it('reads a config dir that contains spaces', async () => {
    const dir = profileDir('my work');
    session(dir, 12);
    const exec = fakeExec({ 12: { command: `claude CLAUDE_CONFIG_DIR=${dir} TERM=xterm` } });
    const res = await sessions.liveSessions({ configDir: dir, exec, platform: 'darwin', alive: alive([12]) });
    expect(res.map((s) => s.pid)).toEqual([12]);
  });

  it('ignores junk in the sessions folder', async () => {
    const dir = profileDir('work');
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', 'abc.json'), '{}');
    fs.writeFileSync(path.join(dir, 'sessions', '13.json'), '{oops');
    fs.writeFileSync(path.join(dir, 'sessions', '14.json'), JSON.stringify({ pid: 99 }));
    const exec = fakeExec({});
    expect(await sessions.liveSessions({ configDir: dir, exec, platform: 'darwin', alive: () => true })).toEqual([]);
    expect(await sessions.liveSessions({ configDir: profileDir('none'), exec, platform: 'darwin' })).toEqual([]);
  });
});

describe('liveSessions elsewhere', () => {
  it('Linux reads the environment from /proc', async () => {
    const dir = profileDir('work');
    session(dir, 21);
    session(dir, 22);
    const exec = fakeExec({ 21: {}, 22: {} });
    const files = {
      '/proc/21/environ': `TERM=xterm\0CLAUDE_CONFIG_DIR=${dir}\0`,
      '/proc/21/cmdline': '/home/u/.local/bin/claude\0--resume\0',
      '/proc/22/environ': `CLAUDE_CONFIG_DIR=${profileDir('other')}\0`,
      '/proc/22/cmdline': 'claude\0',
    };
    const readFile = (f) => {
      if (!(f in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[f];
    };
    const res = await sessions.liveSessions({ configDir: dir, exec, readFile, platform: 'linux', alive: alive([21, 22]) });
    expect(res.map((s) => [s.pid, s.verified])).toEqual([[21, true]]);
  });

  it('Windows trusts the session files and says it could not verify', async () => {
    const dir = profileDir('work');
    session(dir, 31);
    session(dir, 32);
    const exec = fakeExec({});
    const res = await sessions.liveSessions({ configDir: dir, exec, platform: 'win32', alive: alive([31]) });
    expect(res.map((s) => [s.pid, s.verified])).toEqual([[31, false]]);
    expect(exec.calls).toEqual([]);
  });
});

describe('sessionsForRepo', () => {
  it('finds sessions in the repo or below it, across every profile', async () => {
    const repo = path.join(home, 'code', 'app');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(home, 'code', 'app2'), { recursive: true });
    session(profileDir('work'), 41, { cwd: path.join(repo, 'src') });
    session(profileDir('work'), 42, { cwd: path.join(home, 'code', 'app2') });
    session(path.join(home, '.claude'), 43, { cwd: repo });
    const exec = fakeExec({
      41: { command: `claude CLAUDE_CONFIG_DIR=${profileDir('work')}` },
      42: { command: `claude CLAUDE_CONFIG_DIR=${profileDir('work')}` },
      43: { command: 'claude' },
    });
    const res = await sessions.sessionsForRepo(repo, { exec, platform: 'darwin', alive: () => true });
    expect(res.map((s) => [s.pid, s.profile]).sort()).toEqual([[41, 'work'], [43, 'default']]);
  });
});

describe.skipIf(isWin)('liveSessions for real', () => {
  it('sees a real claude process and stops seeing it once it exits', async () => {
    const dir = profileDir('work');
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'claude'));
    const child = spawn(path.join(bin, 'claude'), ['-e', 'setTimeout(() => {}, 20000)'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: dir },
      stdio: 'ignore',
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      session(dir, child.pid, { startedAt: Date.now() });
      const res = await sessions.liveSessions({ configDir: dir });
      expect(res).toEqual([expect.objectContaining({ pid: child.pid, verified: true })]);
      expect(await sessions.liveSessions({ configDir: profileDir('other') })).toEqual([]);
    } finally {
      child.kill();
    }
    await new Promise((r) => child.on('exit', r));
    expect(await sessions.liveSessions({ configDir: dir })).toEqual([]);
  }, 20000);
});
