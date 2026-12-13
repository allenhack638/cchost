import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import profiles from '../lib/profiles.js';

// The instance profiles.js itself requires: vitest's import gives a separate copy.
const lock = createRequire(import.meta.url)('../lib/lock.js');

const isWin = process.platform === 'win32';

let home;
let realHomedir;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reg-'));
  realHomedir = os.homedir;
  os.homedir = () => home;
});

afterEach(() => {
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

const file = () => path.join(home, '.claude-profiles', '.cchost.json');

describe('setRegistryKey', () => {
  it('merges into what is on disk now, not an older copy', () => {
    profiles.setRegistryKey('a', 1);
    fs.writeFileSync(file(), JSON.stringify({ a: 1, b: 2 }));
    profiles.setRegistryKey('c', 3);
    expect(profiles.readRegistry()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('deletes a key set to undefined', () => {
    profiles.setRegistryKey('a', 1);
    profiles.setRegistryKey('a', undefined);
    expect(profiles.readRegistry()).toEqual({});
  });

  it('writes atomically with mode 0600 and holds the state lock while writing', () => {
    profiles.setRegistryKey('a', 1);
    expect(fs.readdirSync(path.dirname(file()))).toEqual(['.cchost.json']);
    if (!isWin) expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(lock.isStateLocked()).toBe(false);
  });

  it('works inside an action that already holds the state lock', () => {
    lock.withStateLock(() => profiles.setRegistryKey('a', 1));
    expect(profiles.readRegistry()).toEqual({ a: 1 });
  });

  it('setAlias and pins keep each other\'s keys', async () => {
    const pins = (await import('../lib/pins.js')).default;
    fs.mkdirSync(path.join(home, '.claude-profiles', 'work'), { recursive: true });
    const proj = fs.mkdtempSync(path.join(home, 'proj-'));
    profiles.setAlias('main');
    pins.pin('work', proj);
    expect(profiles.readRegistry().defaultAlias).toBe('main');
    profiles.setAlias(null);
    expect(Object.values(profiles.readRegistry().pins)).toEqual(['work']);
  });
});

describe('profiles exports', () => {
  it('exports every profiles.<name> that bin/ and lib/ call', () => {
    const root = path.join(__dirname, '..');
    const files = ['bin', 'lib', 'lib/cli', 'lib/ui']
      .map((d) => path.join(root, d))
      .filter((d) => fs.existsSync(d))
      .flatMap((d) => fs.readdirSync(d).filter((f) => f.endsWith('.js')).map((f) => path.join(d, f)));
    const used = new Set();
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      if (!/const profiles = require\(['"][./]+(lib\/)?profiles['"]\)/.test(src)) continue;
      for (const m of src.matchAll(/(?<![.\w])profiles\.(\w+)/g)) used.add(m[1]);
    }
    expect([...used].filter((name) => !(name in profiles))).toEqual([]);
  });
});
