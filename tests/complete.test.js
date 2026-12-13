import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import complete from '../lib/cli/complete.js';
import commands from '../lib/cli/commands.js';
import help from '../lib/cli/help.js';
import backup from '../lib/backup.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'cc.js');
const SAFE = /^[A-Za-z0-9._@+=,~/:-]+$/;
const WEIRD = ['$(touch x)', '`touch y`', 'has space', "it's", 'a"b', 'semi;colon', 'new\nline', 'tab\tname'];

let home;

// Words as a shell passes them: everything typed so far plus the current word.
function ask(line, { shell, cwd } = {}) {
  const words = line.split(' ');
  const cur = words[words.length - 1];
  return complete.candidates({ words, cword: words.length - 1, cur, shell }, { home, cwd: cwd || home });
}

function mkProfiles(names) {
  for (const n of names) fs.mkdirSync(path.join(home, '.claude-profiles', n), { recursive: true });
}

function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      out.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-complete-'));
  mkProfiles(['work', 'personal', '.hidden', ...(process.platform === 'win32' ? [] : WEIRD)]);
  fs.writeFileSync(path.join(home, '.claude-profiles', '.cchost.json'), JSON.stringify({ defaultAlias: 'me' }));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('__complete candidates', () => {
  it('offers commands for the first word, filtered by prefix', () => {
    const all = ask('cchost ');
    for (const c of ['status', 'use', 'mcp', 'completion', 'restore', 'help']) expect(all).toContain(c);
    expect(all).not.toContain('__complete');
    expect(ask('cchost sta')).toEqual(['status']);
    expect(ask('cchost zzz')).toEqual([]);
  });

  it('offers profile names, the named default account included, and only safe names', () => {
    expect(ask('cchost use ')).toEqual(['me', 'personal', 'work']);
    expect(ask('cchost use w')).toEqual(['work']);
    expect(ask('cchost remove ')).toEqual(['me', 'personal', 'work']);
    expect(ask('cchost link work ')).toEqual(['me', 'personal', 'work']);
    expect(ask('cchost copy ')).toEqual(['default']);
    expect(ask('cchost copy default ')).toEqual(['me', 'personal', 'work']);
  });

  it('ignores an unsafe default account name', () => {
    fs.writeFileSync(path.join(home, '.claude-profiles', '.cchost.json'), JSON.stringify({ defaultAlias: '$(touch z)' }));
    expect(ask('cchost use ')).toEqual(['personal', 'work']);
    fs.writeFileSync(path.join(home, '.claude-profiles', '.cchost.json'), '{not json');
    expect(ask('cchost use ')).toEqual(['personal', 'work']);
  });

  it('works with no profiles folder at all', () => {
    fs.rmSync(path.join(home, '.claude-profiles'), { recursive: true });
    expect(ask('cchost use ')).toEqual([]);
    expect(ask('cchost mcp list ')).toEqual(['default', 'pool']);
  });

  it('passes nothing after use <profile> and go: those arguments belong to claude', () => {
    expect(ask('cchost use work ')).toEqual([]);
    expect(ask('cchost use work --')).toEqual([]);
    expect(ask('cchost go ')).toEqual([]);
  });

  it('offers subcommands, then their targets and flags', () => {
    expect(ask('cchost mcp ')).toEqual(['copy', 'list', 'remove', 'sync']);
    expect(ask('cchost mcp copy ')).toEqual(['default', 'me', 'personal', 'pool', 'work']);
    expect(ask('cchost mcp copy work p')).toEqual(['personal', 'pool']);
    expect(ask('cchost mcp copy --s')).toEqual(['--scope=', '--server=']);
    expect(ask('cchost skill ')).toEqual(['install', 'status']);
    expect(ask('cchost skills ')).toEqual(['install', 'status']);
    expect(ask('cchost skill install --')).toEqual(['--dry-run', '--json', '--profile=']);
  });

  it('offers flags, without bool flags already given', () => {
    const f = ask('cchost doctor --');
    for (const x of ['--fix', '--force', '--verbose', '--dry-run', '--json']) expect(f).toContain(x);
    expect(ask('cchost doctor --fix --')).not.toContain('--fix');
    expect(ask('cchost add x --pri')).toEqual(['--private', '--private=']);
    expect(ask('cchost find x -')).toContain('-n=');
  });

  it('offers flag values in one word (zsh, fish, PowerShell)', () => {
    expect(ask('cchost mcp copy --scope=l')).toEqual(['--scope=local']);
    expect(ask('cchost mcp copy --scope=')).toEqual(['--scope=all', '--scope=local', '--scope=user']);
    expect(ask('cchost add x --private=pro')).toEqual(['--private=projects']);
    expect(ask('cchost find x --profile=')).toEqual(['--profile=me', '--profile=personal', '--profile=work']);
    expect(ask('cchost update claude --version=')).toEqual(['--version=latest', '--version=stable']);
    expect(ask('cchost doctor --fix=')).toEqual([]);
  });

  it('offers flag values when bash split the word at =', () => {
    expect(ask('cchost mcp copy --scope =', { shell: 'bash' })).toEqual(['=all', '=local', '=user']);
    expect(ask('cchost mcp copy --scope = l', { shell: 'bash' })).toEqual(['local']);
    expect(ask('cchost repo x --profile = w', { shell: 'bash' })).toEqual(['work']);
  });

  it('offers backup ids for restore, and nothing else in that folder', () => {
    const root = path.join(home, '.cchost-backups');
    fs.mkdirSync(path.join(root, '20261201-101010-123-link'), { recursive: true });
    fs.mkdirSync(path.join(root, '20261202-101010-123-mcp-copy'), { recursive: true });
    fs.mkdirSync(path.join(root, 'junk $(x)'), { recursive: true });
    expect(ask('cchost restore ')).toEqual(['20261202-101010-123-mcp-copy', '20261201-101010-123-link']);
    expect(ask('cchost restore 20261201')).toEqual(['20261201-101010-123-link']);
    expect(complete.BACKUP_ID_RE.source).toBe(backup.ID_RE.source);
  });

  it('offers agent topics, help topics and shells', () => {
    expect(ask('cchost agent ')).toEqual(expect.arrayContaining(['overview', 'setup', 'mcp']));
    const h = ask('cchost help ');
    for (const k of Object.keys(help.HELP_BY_CMD)) expect(h, k).toContain(k);
    expect(ask('cchost completion ')).toEqual(['bash', 'fish', 'install', 'powershell', 'zsh']);
    expect(ask('cchost completion install ')).toEqual(['bash', 'fish', 'powershell', 'zsh']);
    expect(ask('cchost completion zsh ')).toEqual([]);
    expect(ask('cchost update ')).toEqual(['claude']);
  });

  it('offers folders for repo and --project, with no unsafe names', () => {
    fs.mkdirSync(path.join(home, 'proj', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(home, 'proj', '.git'), { recursive: true });
    fs.writeFileSync(path.join(home, 'proj', 'afile'), '');
    if (process.platform !== 'win32') fs.mkdirSync(path.join(home, 'proj', 'a $(touch q)'));
    const sep = '/';
    expect(ask(`cchost repo ${home}${sep}proj${sep}`)).toEqual([`${home}${sep}proj${sep}alpha${sep}`]);
    expect(ask('cchost repo pr')).toEqual(['proj/']);
    expect(ask('cchost repo proj/.')).toEqual(['proj/.git/']);
    expect(ask('cchost repo proj/')).toEqual(['proj/alpha/']);
    expect(ask('cchost repo ~/pr', { cwd: os.tmpdir() })).toEqual(['~/proj/']);
    expect(ask('cchost mcp copy a b --project=proj/')).toEqual(['--project=proj/alpha/']);
    expect(ask('cchost repo nope/')).toEqual([]);
  });

  it.skipIf(process.platform !== 'win32')('offers folders for Windows paths with backslashes', () => {
    fs.mkdirSync(path.join(home, 'proj', 'alpha'), { recursive: true });
    expect(ask(`cchost repo ${home}\\proj\\`)).toEqual([`${home}\\proj\\alpha\\`]);
    expect(ask('cchost repo proj\\')).toEqual(['proj\\alpha\\']);
    expect(ask('cchost repo .\\pr')).toEqual(['.\\proj\\']);
  });

  it('treats a backslash as a folder separator only on Windows', () => {
    fs.mkdirSync(path.join(home, 'proj', 'alpha'), { recursive: true });
    const words = ['cchost', 'repo', 'proj\\'];
    const req = { words, cword: 2, cur: words[2] };
    expect(complete.candidates(req, { home, cwd: home, platform: 'linux' })).toEqual([]);
  });

  it('every candidate for every command is shell-safe', () => {
    fs.mkdirSync(path.join(home, '.cchost-backups', '20261201-101010-123-link'), { recursive: true });
    const lines = ['cchost '];
    for (const c of commands.COMMANDS) {
      lines.push(`cchost ${c.name} `, `cchost ${c.name} --`, `cchost ${c.name} x `);
      for (const s of Object.keys(c.subs || {})) lines.push(`cchost ${c.name} ${s} `, `cchost ${c.name} ${s} --`, `cchost ${c.name} ${s} x `);
    }
    for (const l of lines) for (const c of ask(l)) expect(c, l).toMatch(SAFE);
  });

  it('every flag in the command table is offered', () => {
    for (const c of commands.COMMANDS) {
      if (c.flags === null) continue;
      const tables = c.subs ? Object.entries(c.subs).map(([s, t]) => [`cchost ${c.name} ${s} -`, t]) : [[`cchost ${c.name} -`, c.flags]];
      for (const [line, table] of tables) {
        const got = ask(line);
        for (const [f, kind] of Object.entries(table)) {
          expect(got, `${line} ${f}`).toContain(kind === 'value' ? `${f}=` : f);
        }
      }
    }
  });

  it('every positional kind in the table is one the completer knows', () => {
    const kinds = new Set();
    for (const c of commands.COMMANDS) {
      for (const list of [c.args || [], ...Object.values(c.subArgs || {})]) for (const k of list) if (typeof k === 'string' && k !== '...') kinds.add(k);
      if (c.subArgs) for (const s of Object.keys(c.subArgs)) expect(Object.keys(c.subs), `${c.name} ${s}`).toContain(s);
    }
    for (const v of Object.values(commands.FLAG_VALUES)) if (typeof v === 'string') kinds.add(v);
    for (const k of kinds) expect(complete.KINDS, k).toContain(k);
  });
});

describe('__complete protocol', () => {
  it('parses the request, with or without the -- separator', () => {
    expect(complete.parse(['v1', '--cword=2', '--cur=w', '--', 'cchost', 'use', 'w'])).toEqual({ cword: 2, cur: 'w', shell: null, words: ['cchost', 'use', 'w'] });
    expect(complete.parse(['v1', '--cword=1', '--cur=', 'cchost'])).toEqual({ cword: 1, cur: '', shell: null, words: ['cchost'] });
    expect(complete.parse(['v1', '--shell=bash', '--cword=1', '--cur=', '--', 'cchost']).shell).toBe('bash');
    expect(complete.parse(['v2', '--cword=1', '--cur=', '--', 'cchost'])).toBeNull();
    expect(complete.parse(['v1', '--cword=x', '--', 'cchost'])).toBeNull();
    expect(complete.parse([])).toBeNull();
  });

  it('uses --cur for the current word even when the shell dropped it from the words', () => {
    expect(complete.candidates({ words: ['cchost', 'use'], cword: 2, cur: 'w' }, { home, cwd: home })).toEqual(['work']);
  });
});

describe('__complete through bin/cc.js', () => {
  const env = () => ({ ...process.env, HOME: home, USERPROFILE: home, CCHOST_NO_UPDATE_CHECK: '1', XDG_CONFIG_HOME: '', XDG_DATA_HOME: '' });
  const run = (args, extra = {}) => spawnSync(process.execPath, [BIN, '__complete', ...args], { cwd: home, env: { ...env(), ...extra }, encoding: 'utf8' });

  it('prints one candidate per line, nothing on stderr, and writes nothing', () => {
    const before = snapshot(home);
    const r = run(['v1', '--cword=2', '--cur=', '--', 'cchost', 'use', '']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('me\npersonal\nwork\n');
    for (const args of [['v1', '--cword=1', '--cur=', '--', 'cchost'], ['v1', '--cword=2', '--cur=--', '--', 'cchost', 'doctor', '--'], ['v9'], ['v1', 'garbage']]) {
      const x = run(args);
      expect(x.status, args.join(' ')).toBe(0);
      expect(x.stderr, args.join(' ')).toBe('');
    }
    expect(snapshot(home)).toEqual(before);
    expect(fs.existsSync(path.join(home, 'x'))).toBe(false);
  });

  it('runs before the update check: no network stamp even when the check is on', () => {
    const before = snapshot(home);
    const r = run(['v1', '--cword=1', '--cur=st', '--', 'cchost', 'st'], { CCHOST_NO_UPDATE_CHECK: '', CI: '', NO_UPDATE_NOTIFIER: '' });
    expect(r.stdout).toBe('status\n');
    expect(snapshot(home)).toEqual(before);
  });

  it('answers quickly', () => {
    const t = [];
    for (let i = 0; i < 5; i++) {
      const s = process.hrtime.bigint();
      run(['v1', '--cword=2', '--cur=', '--', 'cchost', 'use', '']);
      t.push(Number(process.hrtime.bigint() - s) / 1e6);
    }
    t.sort((a, b) => a - b);
    // Node's own start is most of it; a generous bound so slow CI machines pass.
    expect(t[2]).toBeLessThan(1000);
  });
});
