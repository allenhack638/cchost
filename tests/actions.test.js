import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Node's own require, so spies hit the instances actions.js uses.
const require = createRequire(import.meta.url);
const actions = require('../lib/actions.js');
const lock = require('../lib/lock.js');
const mcp = require('../lib/mcp.js');

let home;
let realHomedir;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-actions-'));
  realHomedir = os.homedir;
  os.homedir = () => home;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  os.homedir = realHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('state lock around actions', () => {
  it('every action applies under the state lock, previews without it', async () => {
    const seen = [];
    vi.spyOn(mcp, 'sync').mockImplementation(() => {
      seen.push(lock.isStateLocked());
      return [];
    });
    await actions.ACTIONS['mcp-sync']({}, { dryRun: true });
    await actions.ACTIONS['mcp-sync']({}, { dryRun: false });
    expect(seen).toEqual([false, true]);
    expect(lock.isStateLocked()).toBe(false);
  });

  it('wraps every mutating action', () => {
    const spy = vi.spyOn(lock, 'withStateLock');
    for (const [name, fn] of Object.entries(actions.ACTIONS)) {
      spy.mockClear();
      spy.mockImplementation(() => []);
      fn({}, { dryRun: false });
      expect(spy, name).toHaveBeenCalledTimes(1);
    }
  });
});
