import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import commands from '../lib/cli/commands.js';
import term from '../lib/cli/term.js';
import ccforward from '../lib/ccforward.js';
import cli from '../lib/cli/index.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const CLI_DIR = path.join(__dirname, '..', 'lib', 'cli');

// 'status', 'mcp copy', ...: every key that has its own flag table.
function specKeys() {
  return commands.COMMANDS.flatMap((c) => {
    if (c.subs) return Object.keys(c.subs).map((s) => `${c.name} ${s}`);
    return c.flags ? [c.name] : [];
  });
}

describe('command table drift', () => {
  it('every parseArgs call reads its flags from the table, and every table entry is parsed in its module', () => {
    const used = new Map();
    for (const f of fs.readdirSync(CLI_DIR).filter((n) => n.endsWith('.js') && n !== 'term.js')) {
      const src = fs.readFileSync(path.join(CLI_DIR, f), 'utf8');
      for (const m of src.matchAll(/parseArgs\(([^)]*)\)/g)) {
        const key = /^[\w.]+, '([a-z ]+)'$/.exec(m[1].trim());
        expect(key, `${f}: parseArgs(${m[1]}) must name a table key`).not.toBeNull();
        used.set(key[1], `./${f.replace(/\.js$/, '')}`);
      }
    }
    for (const key of used.keys()) expect(specKeys(), `parseArgs key "${key}"`).toContain(key);
    for (const key of specKeys()) {
      expect(used.get(key), `table key "${key}" is never parsed`).toBe(commands.find(key.split(' ')[0]).module);
    }
  });

  it('parseArgs accepts exactly the flags in the table', () => {
    for (const key of specKeys()) {
      const { flags, values } = commands.spec(key);
      for (const f of flags) expect(term.parseArgs([f], key).flags.has(f), `${key} ${f}`).toBe(true);
      for (const f of values) expect(term.parseArgs([`${f}=x`], key).values[f], `${key} ${f}`).toBe('x');
      expect(() => term.parseArgs(['--zz-not-a-flag'], key)).toThrow(/Unknown flag/);
    }
  });

  it('every table command has a module function and is dispatched by run()', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-cmds-'));
    const homedir = os.homedir;
    os.homedir = () => home;
    try {
      for (const c of commands.COMMANDS) {
        expect(typeof require(path.join(CLI_DIR, c.module))[c.fn], `${c.name}: ${c.module}.${c.fn}`).toBe('function');
        if (!c.flags && !c.subs) continue;
        for (const n of [c.name, ...(c.aliases || [])]) {
          const argv = c.subs ? [n, Object.keys(c.subs)[0], '--zz-not-a-flag'] : [n, '--zz-not-a-flag'];
          await expect(cli.run(argv), n).rejects.toThrow(/Unknown flag: --zz-not-a-flag/);
        }
      }
    } finally {
      os.homedir = homedir;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('cc never forwards a table command to the C compiler', () => {
    for (const n of commands.names()) expect(ccforward.shouldForward([n, 'x']), n).toBe(false);
    for (const n of ['help', '--help', '-h']) expect(ccforward.shouldForward([n]), n).toBe(false);
  });
});

describe('removed commands', () => {
  let out;
  let err;
  const orig = {};

  beforeEach(() => {
    out = '';
    err = '';
    orig.out = process.stdout.write;
    orig.err = process.stderr.write;
    process.stdout.write = (s) => { out += s; return true; };
    process.stderr.write = (s) => { err += s; return true; };
  });

  afterEach(() => {
    process.stdout.write = orig.out;
    process.stderr.write = orig.err;
  });

  it('env and migrate are unknown commands', async () => {
    for (const c of ['env', 'migrate']) {
      expect(commands.find(c)).toBeNull();
      expect(await cli.run([c, 'x'])).toBe(2);
      expect(err).toContain(`Unknown command: ${c}`);
      expect(ccforward.shouldForward([c, 'x'])).toBe(true);
    }
  });
});

describe('generated --help', () => {
  let out;
  let orig;

  beforeEach(() => {
    out = '';
    orig = process.stdout.write;
    process.stdout.write = (s) => { out += s; return true; };
  });

  afterEach(() => {
    process.stdout.write = orig;
  });

  it('lists every visible command from the table in about 32 lines', async () => {
    await cli.run(['--help']);
    expect(out.split('\n').length).toBeLessThanOrEqual(40);
    for (const c of commands.COMMANDS.filter((x) => !x.hidden)) expect(out).toContain(`cchost ${c.usage}`);
    expect(out).not.toMatch(/C compiler|migrate|v0\.\d/);
    expect(out).toContain('cchost help cc');
  });

  it('help cc explains the compiler forwarding', async () => {
    await cli.run(['help', 'cc']);
    expect(out).toMatch(/C compiler/);
    expect(out).not.toMatch(/████/);
  });

  it('every command has per-command help', async () => {
    for (const n of commands.names()) {
      out = '';
      await cli.run(['help', n]);
      expect(out, n).not.toMatch(/████/);
    }
  });
});

describe('startup stays lean', () => {
  it('help, version and the home screen do not load legacy.js or the action registry', () => {
    const root = path.join(__dirname, '..');
    const probe = `
      const cli = require('./lib/cli');
      require('./lib/ccforward');
      (async () => {
        for (const a of [[], ['--help'], ['--version'], ['help', 'pin']]) await cli.run(a);
        const loaded = Object.keys(require.cache).map((p) => require('path').relative(process.cwd(), p));
        process.stderr.write(JSON.stringify(loaded));
      })();`;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-lean-'));
    try {
      const r = spawnSync(process.execPath, ['-e', probe], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
      const loaded = JSON.parse(r.stderr);
      expect(loaded).toContain(path.join('lib', 'cli', 'commands.js'));
      for (const m of ['legacy.js', 'actions.js', 'doctor.js', 'share.js']) expect(loaded).not.toContain(path.join('lib', m));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
