import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { patchJson, hash, fileHash, readJson, recordReads, withExpect, checkExpect } from '../lib/jsonfile.js';

const isWin = process.platform === 'win32';

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-json-'));
  file = path.join(dir, 'settings.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const text = () => fs.readFileSync(file, 'utf8');

describe('patchJson', () => {
  it('creates a missing file with 2-space indent, a trailing newline and mode 0600', () => {
    const res = patchJson(file, (d) => { d.a = 1; });
    expect(text()).toBe('{\n  "a": 1\n}\n');
    expect(res.data).toEqual({ a: 1 });
    expect(res.hash).toBe(hash(text()));
    if (!isWin) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('keeps the indent, line endings and missing trailing newline', () => {
    fs.writeFileSync(file, '{\r\n\t"a": 1\r\n}');
    patchJson(file, (d) => { d.b = 2; });
    expect(text()).toBe('{\r\n\t"a": 1,\r\n\t"b": 2\r\n}');
    fs.writeFileSync(file, '{\n    "a": 1\n}\n');
    patchJson(file, (d) => ({ ...d, c: 3 }));
    expect(text()).toBe('{\n    "a": 1,\n    "c": 3\n}\n');
  });

  it.skipIf(isWin)('keeps the file mode', () => {
    fs.writeFileSync(file, '{}');
    fs.chmodSync(file, 0o644);
    patchJson(file, (d) => { d.a = 1; });
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
  });

  it.skipIf(isWin)('sets the mode it is given, also on a hard-linked file', () => {
    fs.writeFileSync(file, '{}');
    fs.chmodSync(file, 0o644);
    patchJson(file, (d) => { d.a = 1; }, { mode: 0o600 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o644);
    fs.linkSync(file, path.join(dir, 'linked.json'));
    patchJson(file, (d) => { d.a = 2; }, { mode: 0o600 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writes when the expected hash matches what is on disk', () => {
    fs.writeFileSync(file, '{"a":1}');
    patchJson(file, (d) => { d.a = 2; }, { expect: fileHash(file) });
    expect(JSON.parse(text())).toEqual({ a: 2 });
  });

  it('refuses with ECONFLICT (409) when the file changed since the preview', () => {
    fs.writeFileSync(file, '{"a":1}');
    const seen = fileHash(file);
    fs.writeFileSync(file, '{"a":5}');
    let err;
    try {
      patchJson(file, (d) => { d.a = 2; }, { expect: seen });
    } catch (e) {
      err = e;
    }
    expect(err.code).toBe('ECONFLICT');
    expect(err.status).toBe(409);
    expect(text()).toBe('{"a":5}');
  });

  it('retries when the file changes while it is being edited, keeping the other write', () => {
    fs.writeFileSync(file, '{"a":1}');
    let calls = 0;
    patchJson(file, (d) => {
      calls++;
      if (calls === 1) fs.writeFileSync(file, '{"a":1,"other":true}');
      d.mine = true;
    });
    expect(calls).toBe(2);
    expect(JSON.parse(text())).toEqual({ a: 1, other: true, mine: true });
  });

  it('gives up with ECONFLICT after three changed reads', () => {
    fs.writeFileSync(file, '{"n":0}');
    let n = 0;
    expect(() => patchJson(file, (d) => {
      fs.writeFileSync(file, JSON.stringify({ n: ++n }));
      d.mine = true;
    })).toThrow(expect.objectContaining({ code: 'ECONFLICT' }));
    expect(n).toBe(3);
    expect(JSON.parse(text())).toEqual({ n: 3 });
  });

  it('writes a hard-linked file in place so every link sees the change', () => {
    fs.writeFileSync(file, '{}');
    const other = path.join(dir, 'linked.json');
    fs.linkSync(file, other);
    patchJson(file, (d) => { d.a = 1; });
    expect(JSON.parse(fs.readFileSync(other, 'utf8'))).toEqual({ a: 1 });
    expect(fs.statSync(file).ino).toBe(fs.statSync(other).ino);
  });

  it.skipIf(isWin)('writes through a symlink and keeps the link', () => {
    const target = path.join(dir, 'pool.json');
    fs.writeFileSync(target, '{}');
    fs.symlinkSync(target, file);
    patchJson(file, (d) => { d.a = 1; });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ a: 1 });
  });

  it.skipIf(isWin)('refuses a link that points at nothing and keeps the link', () => {
    fs.symlinkSync(path.join(dir, 'gone.json'), file);
    expect(() => patchJson(file, (d) => { d.a = 1; })).toThrow(/does not exist/);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it('refuses invalid JSON and leaves it alone', () => {
    fs.writeFileSync(file, '{oops');
    expect(() => patchJson(file, (d) => { d.a = 1; })).toThrow(/not valid JSON/);
    expect(text()).toBe('{oops');
  });

  it('leaves no temp files behind', () => {
    patchJson(file, (d) => { d.a = 1; });
    expect(fs.readdirSync(dir)).toEqual(['settings.json']);
  });

  it('hashes a missing file like an empty one', () => {
    expect(fileHash(file)).toBe(hash(''));
  });
});

describe('patchJson: a change right after the write', () => {
  it('is a conflict marked written, so callers keep their backup', () => {
    fs.writeFileSync(file, '{}\n');
    const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      rename(a, b);
      fs.writeFileSync(b, '{"other":1}\n');
    });
    let err;
    try {
      patchJson(file, (d) => { d.a = 1; });
    } catch (e) {
      err = e;
    } finally {
      spy.mockRestore();
    }
    expect(err).toMatchObject({ code: 'ECONFLICT', written: true });
  });
});

describe('preview expect hashes', () => {
  const conflictOf = (fn) => {
    try { fn(); } catch (e) { return e; }
    return null;
  };

  it('records what a preview read, keyed by real path', async () => {
    fs.writeFileSync(file, '{"a":1}');
    const missing = path.join(dir, 'new.json');
    const { result, expect: seen } = await recordReads(async () => {
      readJson(file);
      readJson(missing);
      return 'done';
    });
    expect(result).toBe('done');
    expect(seen).toEqual({ [fs.realpathSync(file)]: fileHash(file), [path.join(fs.realpathSync(dir), 'new.json')]: hash('') });
    expect(readJson(file)).toEqual({ a: 1 });
  });

  it('apply refuses with ECONFLICT when a previewed file changed, before and at write time', async () => {
    fs.writeFileSync(file, '{"a":1}');
    const { expect: seen } = await recordReads(() => readJson(file));
    expect(checkExpect(seen)).toBe(undefined);
    withExpect(seen, () => patchJson(file, (d) => { d.b = 1; }));
    expect(JSON.parse(text())).toEqual({ a: 1, b: 1 });

    fs.writeFileSync(file, '{"a":9}');
    expect(conflictOf(() => checkExpect(seen)).code).toBe('ECONFLICT');
    const err = conflictOf(() => withExpect(seen, () => patchJson(file, (d) => { d.b = 2; })));
    expect(err.code).toBe('ECONFLICT');
    expect(text()).toBe('{"a":9}');
  });

  it('an apply can write the same previewed file twice', async () => {
    fs.writeFileSync(file, '{"a":1}');
    const { expect: seen } = await recordReads(() => readJson(file));
    withExpect(seen, () => {
      patchJson(file, (d) => { d.b = 1; });
      patchJson(file, (d) => { d.c = 1; });
    });
    expect(JSON.parse(text())).toEqual({ a: 1, b: 1, c: 1 });
  });

  it('never reads a path that is not a plain file', () => {
    if (isWin) return;
    expect(conflictOf(() => checkExpect({ '/dev/zero': hash('') })).code).toBe('ECONFLICT');
    expect(conflictOf(() => checkExpect({ [dir]: hash('') })).code).toBe('ECONFLICT');
  });

  it('a file created since the preview is a conflict too', async () => {
    const { expect: seen } = await recordReads(() => readJson(file));
    fs.writeFileSync(file, '{"other":1}');
    expect(conflictOf(() => checkExpect(seen)).code).toBe('ECONFLICT');
  });

  it('rejects malformed expect input', () => {
    expect(() => checkExpect({ 'relative/path': 'x' })).toThrow(/expect/);
    expect(() => checkExpect([1])).toThrow(/expect/);
    expect(checkExpect(undefined)).toBe(undefined);
  });
});
