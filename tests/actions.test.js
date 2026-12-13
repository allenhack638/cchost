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
    const spy = vi.spyOn(lock, 'withStateLockAsync');
    for (const [name, fn] of Object.entries(actions.ACTIONS)) {
      spy.mockClear();
      spy.mockImplementation(() => []);
      fn({}, { dryRun: false });
      expect(spy, name).toHaveBeenCalledTimes(1);
    }
  });
});

describe('doctor fixes', () => {
  const doctor = require('../lib/doctor.js');

  it('each fix runs under the state lock, and one failing fix does not stop the rest', async () => {
    const seen = [];
    const results = [
      { name: 'a', fix: { safe: true, apply: async () => { seen.push(['a', lock.isStateLocked()]); } } },
      { name: 'b', fix: { safe: true, apply: async () => { throw new Error('boom'); } } },
      { name: 'c', fix: { safe: true, apply: async () => { seen.push(['c', lock.isStateLocked()]); } } },
    ];
    let out = '';
    const r = await doctor.applyFixes(results, false, async () => 'y', (t) => { out += t; });
    expect(seen).toEqual([['a', true], ['c', true]]);
    expect(r.applied).toBe(2);
    expect(r.failed).toEqual([{ name: 'b', message: 'boom' }]);
    expect(out).toMatch(/b.*boom/);
    expect(lock.isStateLocked()).toBe(false);
  });

  it('a stale-preview conflict stops the fixes and propagates', async () => {
    const errors = require('../lib/errors.js');
    const seen = [];
    const results = [
      { name: 'a', fix: { safe: true, apply: async () => { throw errors.conflict('changed'); } } },
      { name: 'b', fix: { safe: true, apply: async () => { seen.push('b'); } } },
    ];
    await expect(doctor.applyFixes(results, false, async () => 'y', () => {}))
      .rejects.toMatchObject({ code: 'ECONFLICT' });
    expect(seen).toEqual([]);
    expect(lock.isStateLocked()).toBe(false);
  });

  it('the web fix reports failed fixes as errors and lets conflicts through', async () => {
    const errors = require('../lib/errors.js');
    vi.spyOn(doctor, 'runChecks').mockReturnValue([
      { name: 'good', status: 'warn', fix: { safe: true, apply: async (w) => { w('  done\n'); } } },
      { name: 'bad', status: 'warn', fix: { safe: true, apply: async () => { throw new Error('boom'); } } },
    ]);
    const lines = await actions.ACTIONS['doctor-fix']({}, { dryRun: false });
    expect(lines.filter((l) => l.kind === 'error').map((l) => l.text)).toEqual([expect.stringMatching(/bad.*boom/)]);
    expect(lines.some((l) => l.kind === 'change' && /boom/.test(l.text))).toBe(false);

    doctor.runChecks.mockReturnValue([
      { name: 'x', status: 'warn', fix: { safe: true, apply: async () => { throw errors.conflict('changed'); } } },
    ]);
    await expect(actions.ACTIONS['doctor-fix']({}, { dryRun: false })).rejects.toMatchObject({ code: 'ECONFLICT' });
  });

  it('doctor --fix exits non-zero and lists failures when a fix fails', async () => {
    vi.spyOn(doctor, 'runChecks').mockReturnValue([
      { group: 'g', name: 'bad', status: 'info', message: 'm', fix: { safe: true, apply: async () => { throw new Error('boom'); } } },
    ]);
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((t) => { out += t; return true; });
    const code = await doctor.runDoctor({ fix: true, force: false, json: false, prompt: async () => 'y' });
    expect(code).not.toBe(0);
    expect(out).toMatch(/failed/i);
    expect(out).toMatch(/bad.*boom/);
  });
});
