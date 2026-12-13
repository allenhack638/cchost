import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import lock from '../lib/lock.js';
import install from '../lib/claude-install.js';
import profiles from '../lib/profiles.js';

const LIB = path.resolve(__dirname, '..', 'lib');

let home;
let realHomedir;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-lock-'));
  realHomedir = os.homedir;
  os.homedir = () => home;
});

afterEach(() => {
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

const held = (token = 'other', pid = process.pid, at = Date.now()) => {
  fs.mkdirSync(path.dirname(lock.stateLockFile()), { recursive: true });
  fs.writeFileSync(lock.stateLockFile(), JSON.stringify({ pid, at, token }));
  fs.utimesSync(lock.stateLockFile(), at / 1000, at / 1000);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('state lock', () => {
  it('is held while the action runs and released after', () => {
    expect(lock.isStateLocked()).toBe(false);
    const res = lock.withStateLock(() => {
      expect(lock.isStateLocked()).toBe(true);
      return 42;
    });
    expect(res).toBe(42);
    expect(lock.isStateLocked()).toBe(false);
    expect(fs.existsSync(lock.stateLockFile())).toBe(false);
  });

  it('is released when the action throws', () => {
    expect(() => lock.withStateLock(() => { throw new Error('boom'); })).toThrow('boom');
    expect(lock.isStateLocked()).toBe(false);
  });

  it('nested actions in the same call reuse the lock', async () => {
    const res = lock.withStateLock(() => lock.withStateLock(() => 'inner'));
    expect(res).toBe('inner');
    await lock.withStateLock(async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(lock.withStateLock(() => 1)).toBe(1);
    });
    expect(lock.isStateLocked()).toBe(false);
  });

  it('holds an async action until it settles', async () => {
    let release;
    const p = lock.withStateLock(() => new Promise((r) => { release = r; }));
    expect(lock.isStateLocked()).toBe(true);
    release('done');
    expect(await p).toBe('done');
    expect(lock.isStateLocked()).toBe(false);
  });

  it('refuses while another live process holds it, and leaves its lock alone', () => {
    held('other');
    expect(lock.isStateLocked()).toBe(true);
    let ran = false;
    expect(() => lock.withStateLock(() => { ran = true; }, { wait: 50 })).toThrow(/Another cchost change is running/);
    expect(ran).toBe(false);
    expect(JSON.parse(fs.readFileSync(lock.stateLockFile(), 'utf8')).token).toBe('other');
  });

  it('reclaims a dead owner\'s lock', () => {
    held('other', 2 ** 22 + 7);
    expect(lock.isStateLocked()).toBe(false);
    expect(lock.withStateLock(() => 'ok', { wait: 50 })).toBe('ok');
  });

  it('reclaims a lock held too long', () => {
    held('old', process.pid, Date.now() - lock.STATE_STALE_MS - 1);
    expect(lock.isStateLocked()).toBe(false);
    expect(lock.withStateLock(() => 'ok')).toBe('ok');
  });

  it('a live owner keeps its lock fresh for as long as it holds it', async () => {
    const a = lock.createLock('.t.lock', { staleMs: 200 });
    const b = lock.createLock('.t.lock', { staleMs: 200 });
    expect(a.acquire()).toBe(true);
    await wait(500);
    expect(b.isLocked()).toBe(true);
    expect(b.acquire()).toBe(false);
    a.release();
    expect(b.acquire()).toBe(true);
    b.release();
  });

  it('reclaim guards are made per lock and never removed by another reclaimer', () => {
    held('dead', 2 ** 22 + 7);
    const guard = (n) => `${lock.stateLockFile()}.guard-dead.${n}`;
    fs.writeFileSync(guard(0), '1');
    expect(() => lock.withStateLock(() => 'x', { wait: 50 })).toThrow(/Another cchost change/);
    const old = (Date.now() - 2 * 60 * 1000) / 1000;
    fs.utimesSync(guard(0), old, old);
    fs.writeFileSync(guard(1), '1');
    expect(() => lock.withStateLock(() => 'x', { wait: 50 })).toThrow(/Another cchost change/);
    expect(fs.existsSync(guard(0))).toBe(true);
    fs.utimesSync(guard(1), old, old);
    expect(lock.withStateLock(() => 'ok', { wait: 50 })).toBe('ok');
    expect(fs.readdirSync(path.dirname(lock.stateLockFile())).filter((n) => n.includes('.guard'))).toEqual([]);
  });

  it('a guard made for an older lock does not block reclaiming the current one', () => {
    fs.mkdirSync(path.dirname(lock.stateLockFile()), { recursive: true });
    fs.writeFileSync(`${lock.stateLockFile()}.guard-older.0`, '1');
    held('dead', 2 ** 22 + 7);
    expect(lock.withStateLock(() => 'ok', { wait: 50 })).toBe('ok');
  });

  it('a transient read error while releasing still removes our own lock', () => {
    const read = fs.readFileSync;
    const lstat = fs.lstatSync;
    let fail = false;
    const flaky = (real) => (f, ...rest) => {
      if (fail && String(f) === lock.stateLockFile()) { fail = false; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); }
      return real(f, ...rest);
    };
    try {
      for (const which of ['read', 'lstat']) {
        fs.readFileSync = which === 'read' ? flaky(read) : read;
        fs.lstatSync = which === 'lstat' ? flaky(lstat) : lstat;
        expect(lock.withStateLock(() => { fail = true; return 'ok'; })).toBe('ok');
        expect(fs.existsSync(lock.stateLockFile())).toBe(false);
      }
    } finally {
      fs.readFileSync = read;
      fs.lstatSync = lstat;
    }
  });

  it('on Windows, a lock or guard being deleted by another process counts as busy, not an error', () => {
    held('dead', 2 ** 22 + 7);
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    const write = fs.writeFileSync;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    fs.writeFileSync = (f, ...rest) => {
      if (/\.lock(\.guard-|$)/.test(String(f))) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return write(f, ...rest);
    };
    try {
      expect(() => lock.withStateLock(() => 'x', { wait: 50 })).toThrow(/Another cchost change/);
    } finally {
      fs.writeFileSync = write;
      Object.defineProperty(process, 'platform', real);
    }
    expect(lock.withStateLock(() => 'ok', { wait: 50 })).toBe('ok');
  });

  it('on Windows, a guard another process is deleting does not fail our cleanup', () => {
    held('dead', 2 ** 22 + 7);
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    const rmSync = fs.rmSync;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    fs.rmSync = (f, ...rest) => {
      if (/\.guard-/.test(String(f))) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return rmSync(f, ...rest);
    };
    try {
      expect(lock.withStateLock(() => 'ok', { wait: 50 })).toBe('ok');
    } finally {
      fs.rmSync = rmSync;
      Object.defineProperty(process, 'platform', real);
    }
  });

  it('waiting for the lock never blocks the event loop', async () => {
    held('other');
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    await expect(lock.withStateLockAsync(() => 'x', { wait: 200 })).rejects.toThrow(/Another cchost change is running/);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
    fs.rmSync(lock.stateLockFile());
    expect(await lock.withStateLockAsync(async () => { await wait(5); return lock.isStateLocked(); })).toBe(true);
    expect(lock.isStateLocked()).toBe(false);
  });

  it('is separate from the update lock', () => {
    expect(install.acquireLock()).toBe(true);
    expect(lock.isStateLocked()).toBe(false);
    expect(lock.withStateLock(() => install.acquireLock())).toBe(false);
    install.releaseLock();
    expect(fs.existsSync(install.lockFile())).toBe(false);
  });
});

function child(script, env) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', script], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err}`))));
  });
}

describe('state lock across processes', () => {
  const env = () => ({ HOME: home, USERPROFILE: home });

  it('two processes incrementing one counter never lose an update', async () => {
    const counter = path.join(home, 'counter');
    fs.writeFileSync(counter, '0');
    const script = `
      const fs = require('fs');
      const lock = require(${JSON.stringify(path.join(LIB, 'lock.js'))});
      for (let i = 0; i < 40; i++) {
        lock.withStateLock(() => {
          const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
          const until = Date.now() + 1; while (Date.now() < until);
          fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
        }, { wait: 20000 });
      }`;
    await Promise.all([child(script, env()), child(script, env())]);
    expect(fs.readFileSync(counter, 'utf8')).toBe('80');
    expect(fs.existsSync(lock.stateLockFile())).toBe(false);
  }, 60000);

  it('three processes reclaiming dead locks left after every step never lose an update', async () => {
    const counter = path.join(home, 'counter');
    fs.writeFileSync(counter, '0');
    const script = `
      const fs = require('fs');
      const lock = require(${JSON.stringify(path.join(LIB, 'lock.js'))});
      for (let i = 0; i < 30; i++) {
        lock.withStateLock(() => {
          const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
          fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
        }, { wait: 20000 });
        try {
          fs.writeFileSync(lock.stateLockFile(), JSON.stringify({ pid: ${2 ** 22 + 7}, at: Date.now(), token: 'dead' + process.pid + '-' + i }), { flag: 'wx' });
        } catch {}
      }`;
    await Promise.all([child(script, env()), child(script, env()), child(script, env())]);
    expect(fs.readFileSync(counter, 'utf8')).toBe('90');
  }, 60000);

  it('two processes setting registry keys keep every key', async () => {
    const script = (tag) => `
      const profiles = require(${JSON.stringify(path.join(LIB, 'profiles.js'))});
      for (let i = 0; i < 25; i++) profiles.setRegistryKey('${tag}' + i, i);`;
    await Promise.all([child(script('a'), env()), child(script('b'), env())]);
    const reg = profiles.readRegistry();
    expect(Object.keys(reg)).toHaveLength(50);
  }, 60000);
});
