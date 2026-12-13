import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import share from '../lib/share.js';
import paths from '../lib/paths.js';
import actions from '../lib/actions.js';
import backup from '../lib/backup.js';
import jsonfile from '../lib/jsonfile.js';

// Windows without Developer Mode shares config files by hard link. fs.linkSync
// works on every OS, so these run everywhere.
let home;
let realHomedir;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-hl-')));
  realHomedir = os.homedir;
  os.homedir = () => home;
});

afterEach(() => {
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

const pool = (f) => path.join(home, '.claude', f);
const prof = (f) => path.join(home, '.claude-profiles', 'work', f);
const ino = (f) => fs.statSync(f, { bigint: true }).ino;

function hardLinked(file, data) {
  fs.mkdirSync(path.dirname(pool(file)), { recursive: true });
  fs.mkdirSync(path.dirname(prof(file)), { recursive: true });
  fs.writeFileSync(pool(file), JSON.stringify(data, null, 2) + '\n');
  fs.linkSync(pool(file), prof(file));
}

const stillLinked = (file) => {
  expect(ino(prof(file))).toBe(ino(pool(file)));
  expect(fs.statSync(pool(file)).nlink).toBe(2);
};

describe('hard-linked shared files (Windows fallback)', () => {
  it('counts a hard link as shared, and a replaced copy as not shared', () => {
    hardLinked('settings.json', {});
    expect(share.isSharedResource(path.dirname(prof('x')), 'settings.json')).toBe(true);
    fs.rmSync(prof('settings.json'));
    fs.writeFileSync(prof('settings.json'), '{}\n');
    expect(share.isSharedResource(path.dirname(prof('x')), 'settings.json')).toBe(false);
  });

  it('sameFile compares 64-bit file ids exactly', () => {
    hardLinked('settings.json', {});
    fs.writeFileSync(pool('other.json'), '{}');
    expect(paths.sameFile(pool('settings.json'), prof('settings.json'))).toBe(true);
    expect(paths.sameFile(pool('settings.json'), pool('other.json'))).toBe(false);
    expect(paths.sameFile(pool('settings.json'), pool('missing.json'))).toBe(false);
  });

  it('sameFile tells apart ids that are equal only as plain numbers', () => {
    const ids = { a: 9007199254740992n, b: 9007199254740993n };
    const real = fs.statSync;
    fs.statSync = (f, opts) => {
      const id = ids[path.basename(String(f))];
      if (id === undefined) return real(f, opts);
      const big = Boolean(opts && opts.bigint);
      return { isFile: () => true, ino: big ? id : Number(id), dev: big ? 1n : 1 };
    };
    try {
      expect(paths.sameFile('a', 'b')).toBe(false);
      expect(paths.sameFile('a', 'a')).toBe(true);
    } finally {
      fs.statSync = real;
    }
  });

  it('the self-update fix writes through the link, so every profile sees it', async () => {
    hardLinked('settings.json', { theme: 'dark' });
    await actions.ACTIONS['autoupdate-off']({}, { dryRun: false });
    stillLinked('settings.json');
    expect(JSON.parse(fs.readFileSync(prof('settings.json'), 'utf8'))).toEqual({ theme: 'dark', env: { DISABLE_AUTOUPDATER: '1' } });
  });

  it('patchJson and restore keep the link', async () => {
    hardLinked('mcp.json', { mcpServers: {} });
    const tx = backup.begin('test');
    jsonfile.patchJson(tx.touch(prof('mcp.json')), (d) => { d.mcpServers.a = { command: 'x' }; });
    stillLinked('mcp.json');
    const id = tx.id || backup.list()[0].id;
    await backup.restore(id);
    stillLinked('mcp.json');
    expect(JSON.parse(fs.readFileSync(pool('mcp.json'), 'utf8'))).toEqual({ mcpServers: {} });
  });
});
