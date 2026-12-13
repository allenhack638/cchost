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
};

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

  it('two processes setting registry keys keep every key', async () => {
    const script = (tag) => `
      const profiles = require(${JSON.stringify(path.join(LIB, 'profiles.js'))});
      for (let i = 0; i < 25; i++) profiles.setRegistryKey('${tag}' + i, i);`;
    await Promise.all([child(script('a'), env()), child(script('b'), env())]);
    const reg = profiles.readRegistry();
    expect(Object.keys(reg)).toHaveLength(50);
  }, 60000);
});
