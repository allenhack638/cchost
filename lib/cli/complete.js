'use strict';

// `cchost __complete v1 --cword=N --cur=WORD [--shell=bash] [--] WORDS...`:
// what TAB offers. Runs on every TAB, before anything else in bin/cc.js, so it
// reads only folder listings and the small registry file, writes nothing and
// prints nothing on stderr. Output: one candidate per line. A candidate
// ending in '=' or '/' wants no space after it.
//
// Every candidate is limited to SAFE characters: shims insert them as typed
// text, so a profile folder named `$(touch x)` must never reach a shell.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { COMMANDS, FLAG_VALUES, SHELLS, find } = require('./commands');

const SAFE = /^[A-Za-z0-9._@+=,~/:-]+$/;
// PowerShell and cmd take a backslash as text, and Windows paths need it.
const SAFE_WIN = /^[A-Za-z0-9._@+=,~/:\\-]+$/;
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/;
const BACKUP_ID_RE = /^\d{8}-\d{6}-\d{3}-[a-z0-9-]+$/;
const HELP_TOPICS = ['sharing', 'cc'];
const MAX_DIRS = 200;
const KINDS = ['profile', 'target', 'backup', 'dir', 'topic', 'help', 'install-shell'];

function parse(argv) {
  if (!Array.isArray(argv) || argv[0] !== 'v1') return null;
  const req = { cword: null, cur: '', shell: null, words: [] };
  let i = 1;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a.startsWith('--cword=')) req.cword = /^\d+$/.test(a.slice(8)) ? Number(a.slice(8)) : NaN;
    else if (a.startsWith('--cur=')) req.cur = a.slice(6);
    else if (a.startsWith('--shell=')) req.shell = a.slice(8);
    else break;
  }
  if (!Number.isInteger(req.cword) || req.cword < 1) return null;
  req.words = argv.slice(i);
  return req;
}

function readdir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function profiles(home) {
  const base = path.join(home, '.claude-profiles');
  const out = readdir(base).filter((e) => e.isDirectory() && PROFILE_RE.test(e.name)).map((e) => e.name);
  try {
    const alias = JSON.parse(fs.readFileSync(path.join(base, '.cchost.json'), 'utf8')).defaultAlias;
    if (typeof alias === 'string' && PROFILE_RE.test(alias) && !out.includes(alias)) out.push(alias);
  } catch { /* no registry */ }
  return out.sort();
}

function dirs(prefix, { home, cwd, platform = process.platform }) {
  const win = platform === 'win32';
  if (prefix === '~') return [win ? '~\\' : '~/'];
  const cut = Math.max(prefix.lastIndexOf('/'), win ? prefix.lastIndexOf('\\') : -1) + 1;
  const head = prefix.slice(0, cut);
  const base = prefix.slice(cut);
  const sep = win && head.endsWith('\\') ? '\\' : '/';
  let dir = head || '.';
  if (/^~[\\/]/.test(head) && (win || head[1] === '/')) dir = path.join(home, head.slice(2));
  const abs = path.resolve(cwd, dir);
  const out = [];
  for (const e of readdir(abs)) {
    if (out.length >= MAX_DIRS) break;
    if (!e.name.startsWith(base) || (e.name.startsWith('.') && !base.startsWith('.'))) continue;
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try { isDir = fs.statSync(path.join(abs, e.name)).isDirectory(); } catch { /* dangling */ }
    }
    if (isDir) out.push(`${head}${e.name}${sep}`);
  }
  return out.sort();
}

// Words for one argument kind, before prefix filtering.
function kindWords(kind, ctx, positional) {
  if (Array.isArray(kind)) return [...kind].sort();
  switch (kind) {
    case 'profile': return profiles(ctx.home);
    case 'target': return [...profiles(ctx.home), 'default', 'pool'].sort();
    case 'backup': return readdir(path.join(ctx.home, '.cchost-backups'))
      .filter((e) => e.isDirectory() && BACKUP_ID_RE.test(e.name)).map((e) => e.name).sort().reverse();
    case 'topic': return readdir(path.join(__dirname, '..', '..', 'agent'))
      .filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name.slice(0, -3)).sort();
    case 'help': return [...COMMANDS.map((c) => c.name), ...HELP_TOPICS].sort();
    case 'install-shell': return positional[positional.length - 1] === 'install' ? [...SHELLS].sort() : [];
    default: return [];
  }
}

function values(kind, prefix, ctx) {
  if (kind === 'dir') return dirs(prefix, ctx);
  return kindWords(kind, ctx, []).filter((w) => w.startsWith(prefix));
}

// bash splits `--scope=lo` into `--scope`, `=`, `lo`; join them back.
function joinEquals(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '=' && out.length && out[out.length - 1].startsWith('-') && !out[out.length - 1].includes('=')) {
      out[out.length - 1] += '=' + (i + 1 < words.length ? words[++i] : '');
    } else out.push(w);
  }
  return out;
}

function candidates(req, ctx) {
  let prev = req.words.slice(1, req.cword);
  let cur = req.cur || '';
  let strip = 0; // characters of the joined word the shell does not show
  if (req.shell === 'bash') {
    const last = prev[prev.length - 1];
    if (cur === '=' && last && last.startsWith('-')) {
      prev = prev.slice(0, -1);
      cur = `${last}=`;
      strip = last.length;
    } else if (last === '=' && prev.length > 1 && prev[prev.length - 2].startsWith('-')) {
      cur = `${prev[prev.length - 2]}=${cur}`;
      strip = prev[prev.length - 2].length + 1;
      prev = prev.slice(0, -2);
    }
    prev = joinEquals(prev);
  }
  const safe = (ctx.platform || process.platform) === 'win32' ? SAFE_WIN : SAFE;
  const out = complete(prev, cur, ctx).filter((c) => safe.test(c));
  return strip ? out.map((c) => c.slice(strip)) : out;
}

function complete(prev, cur, ctx) {
  if (!prev.length) return COMMANDS.map((c) => c.name).filter((n) => n.startsWith(cur)).sort();
  const cmd = find(prev[0]);
  if (!cmd) return [];
  let rest = prev.slice(1);
  let table = cmd.flags;
  let args = cmd.args || [];
  if (cmd.subs) {
    const at = rest.findIndex((w) => !w.startsWith('-'));
    if (at === -1) return cur.startsWith('-') ? [] : Object.keys(cmd.subs).filter((s) => s.startsWith(cur)).sort();
    const sub = rest[at];
    if (!cmd.subs[sub]) return [];
    table = cmd.subs[sub];
    args = (cmd.subArgs && cmd.subArgs[sub]) || [];
    rest = rest.slice(at + 1);
  }
  const positional = rest.filter((w) => !w.startsWith('-'));
  if (table === null) {
    // Unparsed commands (use, go): only the first word is cchost's.
    return positional.length === 0 && args[0] && !cur.startsWith('-') ? kindWords(args[0], ctx, positional).filter((w) => w.startsWith(cur)) : [];
  }
  if (cur.startsWith('-')) {
    const eq = cur.indexOf('=');
    if (eq !== -1) {
      const name = cur.slice(0, eq);
      const kind = table[name];
      if (!kind || kind === 'bool' || !FLAG_VALUES[name]) return [];
      return values(FLAG_VALUES[name], cur.slice(eq + 1), ctx).map((v) => `${name}=${v}`);
    }
    const given = new Set(rest);
    const out = [];
    for (const [f, kind] of Object.entries(table)) {
      if (kind !== 'value' && !given.has(f)) out.push(f);
      if (kind !== 'bool') out.push(`${f}=`);
    }
    return out.filter((f) => f.startsWith(cur)).sort();
  }
  let kind = args[positional.length];
  if (kind === '...' || (kind === undefined && args[args.length - 1] === '...')) kind = args[args.length - 2];
  if (kind === undefined) return [];
  if (kind === 'dir') return dirs(cur, ctx);
  return kindWords(kind, ctx, positional).filter((w) => w.startsWith(cur));
}

function main(argv) {
  try {
    const req = parse(argv);
    if (!req) return 0;
    const out = candidates(req, { home: os.homedir(), cwd: process.cwd() });
    if (out.length) process.stdout.write(`${out.join('\n')}\n`);
  } catch { /* TAB never prints errors */ }
  return 0;
}

module.exports = { main, parse, candidates, KINDS, BACKUP_ID_RE, SAFE, PROFILE_RE };
