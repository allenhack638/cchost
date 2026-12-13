'use strict';

// Claude Code's own install: spot an npm update that stopped halfway, and
// update it one process at a time across every profile, to the latest or a
// chosen version, with a history to roll back through.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { findClaude, resolveRealClaude, getClaudeVersion, cachedClaudeVersion, MIN_VERSION } = require('./spawn');
const { isNewer, claudePin } = require('./update');
const errors = require('./errors');
const lock = require('./lock');

const PKG = '@anthropic-ai/claude-code';
const npmArgs = (spec) => ['install', '-g', `--allow-scripts=${PKG}`, `${PKG}@${spec}`];
// Exact versions and the two channels only: the value ends up in npm's
// arguments, which on Windows go through a shell.
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const CHANNELS = ['stable', 'latest'];
const MIN = MIN_VERSION.join('.');
const HISTORY_MAX = 20;
const VIEW_TIMEOUT_MS = 30 * 1000;
const STUB_MARK = 'native binary not installed';
const LEFTOVER_MIN_AGE_MS = 10 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const PKG_LEFTOVER = /^\.claude-code-[A-Za-z0-9]{8}$/;
const BIN_LEFTOVER = /^\.claude(\.cmd|\.ps1)?-[A-Za-z0-9]{8}$/;

const isWin = () => process.platform === 'win32';

// Windows runs npm.cmd through cmd.exe: stop npm with it, not just the shell.
function stop(child) {
  if (isWin() && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
  else child.kill();
}

function run(cmd, args, { stdio = 'inherit', timeout, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio, cwd, shell: isWin() && cmd === 'npm.cmd', windowsHide: true });
    } catch {
      resolve({ status: null });
      return;
    }
    const timer = timeout ? setTimeout(() => stop(child), timeout) : null;
    child.on('error', () => { clearTimeout(timer); resolve({ status: null }); });
    child.on('exit', (status) => { clearTimeout(timer); resolve({ status }); });
  });
}

// Output of a short command; status null when it could not start or timed out.
// A timeout returns at once: a child of the command may keep the output open.
function capture(cmd, args, timeout) {
  return new Promise((resolve) => {
    let child;
    const out = { stdout: '', stderr: '' };
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: isWin() && cmd === 'npm.cmd', windowsHide: true });
    } catch {
      resolve({ status: null, ...out });
      return;
    }
    const done = (r) => { clearTimeout(timer); resolve({ ...r, ...out }); };
    const timer = setTimeout(() => { stop(child); done({ status: null }); }, timeout);
    child.stdout.on('data', (d) => { out.stdout += d; });
    child.stderr.on('data', (d) => { out.stderr += d; });
    child.on('error', (err) => done({ status: null, missing: err.code === 'ENOENT' }));
    child.on('close', (status) => done({ status }));
  });
}

// Through cmd.exe a missing npm.cmd is an exit status, not ENOENT: look first.
function npmOnPath() {
  const name = isWin() ? 'npm.cmd' : 'npm';
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  return dirs.some((d) => {
    try {
      return fs.statSync(path.join(d, name)).isFile();
    } catch {
      return false;
    }
  });
}

async function registryVersion(spec) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), VIEW_TIMEOUT_MS);
  try {
    const res = await fetch(`https://registry.npmjs.org/${PKG.replace('/', '%2f')}/${spec}`, { signal: ctrl.signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(String(res.status));
    return (await res.json()).version;
  } catch {
    throw errors.fail(`Could not check the npm registry for Claude Code ${spec}. Check your connection and try again.`, 409);
  } finally {
    clearTimeout(timer);
  }
}

// The exact version `spec` names in the registry, or null if it isn't published.
// Uses npm (and its registry settings); without npm, the public registry.
async function viewVersion(spec) {
  const r = npmOnPath() ? await capture(isWin() ? 'npm.cmd' : 'npm', ['view', `${PKG}@${spec}`, 'version'], VIEW_TIMEOUT_MS) : { status: null, missing: true };
  let v;
  if (r.status === null && r.missing) v = await registryVersion(spec);
  else if (r.status === 0) v = r.stdout.trim().split(/\r?\n/).pop();
  else if (/\bE404\b/.test(r.stderr)) v = null;
  else throw errors.fail(`Could not check the npm registry for Claude Code ${spec} (npm view failed). Check your connection and try again.`, 409);
  v = String(v || '').trim();
  return VERSION_RE.test(v) ? v : null;
}

function checkVersion(v, { channels = true } = {}) {
  const s = String(v);
  if (VERSION_RE.test(s) || (channels && CHANNELS.includes(s))) return s;
  throw errors.usage(`Not a version: ${JSON.stringify(s)}. Use X.Y.Z${channels ? ', stable or latest' : ''}.`);
}

const historyFile = () => path.join(os.homedir(), '.claude-profiles', '.claude-versions.json');

function readHistory() {
  try {
    const h = JSON.parse(fs.readFileSync(historyFile(), 'utf8')).history;
    return Array.isArray(h) ? h.filter((e) => e && typeof e === 'object') : [];
  } catch {
    return [];
  }
}

// Called under the update lock. change(history) returns the new list.
function writeHistory(change, max = HISTORY_MAX) {
  const file = historyFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ history: change(readHistory()).slice(-max) }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// The newest change not yet undone, whose `from` differs from what runs now.
// Undoing it marks it, so repeated rollbacks step back instead of bouncing.
function rollbackEntry(current) {
  const h = readHistory();
  const undone = new Set(h.filter((e) => e.rolledBack).map((e) => e.undid));
  for (let i = h.length - 1; i >= 0; i--) {
    const e = h[i];
    if (!e.rolledBack && !undone.has(e.at) && VERSION_RE.test(e.from || '') && e.from !== current) return e;
  }
  return null;
}

function supported(v) {
  if (isNewer(MIN, v)) throw errors.refused(`Claude Code ${v} is older than ${MIN}, the oldest cchost supports.`);
  return v;
}

// What to install: null keeps the plain update (latest, or the pin when set).
async function chooseVersion({ current, version, rollback, force, confirm, view, dryRun, write }) {
  const pin = claudePin();
  let undo = null;
  if (rollback) {
    undo = rollbackEntry(current);
    if (!undo) throw errors.refused('No earlier version recorded. Pick one: cchost update claude --version=X');
  }
  const spec = undo ? undo.from : version || pin;
  if (!spec) return null;
  checkVersion(spec);
  const v = await view(spec);
  if (!v) throw errors.refused(`Claude Code ${spec} is not published.`);
  supported(v);
  if (pin && spec !== pin && isNewer(v, pin)) throw errors.refused(`Claude Code is pinned at ${pin}. To go past it: cchost update claude --unpin`);
  if (!version && !undo) write(`Claude Code is pinned at ${pin}\n`);
  if (current && isNewer(current, v) && !undo && !force) {
    const q = `This moves Claude Code back from ${current} to ${v} for every profile.`;
    if (dryRun) write(`${q} It needs --force or a yes.\n`);
    else if (!(await confirm(`${q} Continue? [y/N] `))) throw errors.refused(`${q} Not changed. To go ahead: add --force`);
  }
  return { version: v, undo };
}

const runNpm = (args, opts) => run(isWin() ? 'npm.cmd' : 'npm', args, { timeout: INSTALL_TIMEOUT_MS, ...opts });
const runSetup = (pkgDir, opts) => run(process.execPath, [path.join(pkgDir, 'install.cjs')], { cwd: pkgDir, timeout: SETUP_TIMEOUT_MS, ...opts });

// npm masks anything in its output that looks like a secret, paths included.
function npmRoot() {
  if (process.env.CCHOST_NPM_ROOT) return process.env.CCHOST_NPM_ROOT;
  try {
    const res = spawnSync(isWin() ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8', shell: isWin(), timeout: 10000 });
    const out = res && res.status === 0 ? String(res.stdout).trim() : '';
    if (out && !out.includes('***')) return out;
  } catch { /* fall back to node's own prefix */ }
  return isWin()
    ? path.join(path.dirname(process.execPath), 'node_modules')
    : path.join(path.dirname(path.dirname(process.execPath)), 'lib', 'node_modules');
}

function binDirOf(root) {
  return isWin() ? path.dirname(root) : path.join(root, '..', '..', 'bin');
}

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function leftoversIn(dir, re, now) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((n) => re.test(n)).map((n) => {
    const p = path.join(dir, n);
    const st = lstat(p);
    return { path: p, stale: !st || now - st.mtimeMs > LEFTOVER_MIN_AGE_MS };
  });
}

function isStub(file) {
  const st = lstat(file);
  if (!st || !st.isFile() || st.size > 4096) return false;
  try {
    return fs.readFileSync(file, 'utf8').includes(STUB_MARK);
  } catch {
    return false;
  }
}

function inspect({ root = npmRoot(), now = Date.now() } = {}) {
  if (!root) return null;
  const scope = path.join(root, '@anthropic-ai');
  const pkgDir = path.join(scope, 'claude-code');
  const binDir = path.resolve(binDirOf(root));
  const installed = fs.existsSync(path.join(pkgDir, 'package.json'));
  // existsSync follows the link: one pointing at nothing does not count.
  const linked = ['claude', 'claude.cmd'].some((n) => fs.existsSync(path.join(binDir, n)));
  const stub = installed && isStub(path.join(pkgDir, 'bin', 'claude.exe'));
  const leftovers = [...leftoversIn(scope, PKG_LEFTOVER, now), ...leftoversIn(binDir, BIN_LEFTOVER, now)];
  const stale = leftovers.filter((l) => l.stale).map((l) => l.path);
  const problems = [];
  if (stub) problems.push('the claude program was never unpacked');
  if (installed && !linked) problems.push('the claude command is missing');
  if (stale.length) problems.push(`${stale.length} leftover${stale.length === 1 ? '' : 's'} from an interrupted update`);
  return { root, binDir, pkgDir, installed, linked, stub, leftovers: stale, broken: stub || (installed && !linked), problems };
}

async function withLock(fn) {
  if (!lock.update.acquire()) throw errors.refused('Another Claude Code update is running. Try again in a minute.');
  try {
    return await fn();
  } finally {
    lock.update.release();
  }
}

function removeLeftovers(paths, write) {
  for (const p of paths) {
    fs.rmSync(p, { recursive: true, force: true });
    write(`  removed ${p}\n`);
  }
}

// Decided by the `claude` that actually runs: an npm copy elsewhere is not it.
function method(info, bin) {
  if (!bin) return info ? 'npm' : null;
  if (!info) return 'native';
  let real = bin;
  try {
    real = fs.realpathSync(bin);
  } catch { /* keep the path as found */ }
  let pkgReal = info.pkgDir;
  try {
    pkgReal = fs.realpathSync(info.pkgDir);
  } catch { /* not installed */ }
  const inNpm = real.startsWith(pkgReal + path.sep) || path.resolve(path.dirname(bin)) === info.binDir;
  return inNpm ? 'npm' : managedBy(real) || 'native';
}

function managedBy(real) {
  if (/[\\/](Caskroom|Cellar)[\\/]/.test(real)) return 'brew';
  if (/[\\/]WinGet[\\/]/i.test(real)) return 'winget';
  return null;
}

// Homebrew and winget own their installs: cchost only says what to run.
function manualCommand(how, version) {
  if (how === 'brew') {
    return `Claude Code was installed with Homebrew${version ? ', which can\'t install a chosen version' : ''}. Update it with: brew upgrade --cask claude-code`;
  }
  const cmd = version ? `winget install --id Anthropic.ClaudeCode --version ${version}` : 'winget upgrade --id Anthropic.ClaudeCode';
  return `Claude Code was installed with winget. Run: ${cmd}`;
}

const realClaude = () => resolveRealClaude().bin || findClaude();

function plan({ info = inspect(), bin = realClaude(), target, version } = {}) {
  const how = target || method(info, bin);
  if (how === 'npm') {
    const args = npmArgs(version || 'latest');
    return { how, args, cmd: `npm ${args.join(' ')}`, leftovers: info ? info.leftovers : [] };
  }
  if (how === 'native') {
    const args = version ? ['install', version] : ['update'];
    return { how, args, cmd: `claude ${args.join(' ')}`, leftovers: [] };
  }
  if (how) return { how, manual: manualCommand(how, version), cmd: null, leftovers: [] };
  return { how: null, cmd: null, leftovers: [] };
}

// Also repairs a half-finished install. npm 12 blocks the package's postinstall
// unless allowed, which leaves the placeholder; its own setup script fills it in.
// target: 'npm' repairs the npm install even when another claude runs first.
// Running sessions keep the old version; Windows can't replace files in use.
async function sessionsNote({ write, dryRun, live, platform }) {
  const found = await live();
  const n = found.length;
  if (!n) return;
  const running = `${n} session${n === 1 ? '' : 's'} running`;
  if (platform !== 'win32') {
    write(`${running}; they keep the old version until restarted\n`);
    return;
  }
  const unsure = found.filter((s) => !s.verified && s.configDir).map((s) => path.join(s.configDir, 'sessions', `${s.pid}.json`));
  const msg = `${running}. Windows can't replace Claude Code while it runs: close ${n === 1 ? 'it' : 'them'} first.`
    + (unsure.length ? ` cchost could not check that ${unsure.length === 1 ? 'it is' : 'they are'} Claude; if none is running, delete ${unsure.join(', ')}` : '');
  if (!dryRun) throw errors.refused(msg);
  write(`${msg}\n`);
}

// version: X.Y.Z, stable or latest. rollback: the last recorded earlier version.
// Without either, a pin set with --pin caps the update.
// Holds the lock from reading the current version on, so two updates can't
// both decide from the same starting point.
async function update(opts = {}) {
  if (opts.version) checkVersion(opts.version);
  return opts.dryRun ? updateLocked(opts) : withLock(() => updateLocked(opts));
}

async function updateLocked({
  write = (t) => process.stdout.write(t), dryRun = false, stdio = 'inherit', target, npm = runNpm, setup = runSetup, claude,
  live = () => require('./sessions').allSessions(), platform = process.platform,
  version, rollback = false, force = false, confirm = async () => false, view = viewVersion,
}) {
  const { bin: real, wrappers } = resolveRealClaude();
  const bin = real || findClaude();
  const how = plan({ bin, target }).how;
  if (!how) throw errors.refused(`npm was not found. Install Claude Code: npm install -g ${PKG}`);
  const before = bin && how === method(inspect(), bin) ? getClaudeVersion(bin) : null;
  if (how !== 'npm' && how !== 'native') throw errors.refused(plan({ target: how, version }).manual);
  if (real && wrappers.length) write(`Claude Code: ${real} (via wrapper ${wrappers.join(', ')})\n`);
  const current = before ? before.raw : null;
  const want = await chooseVersion({ current, version, rollback, force, confirm, view, dryRun, write });
  const p = plan({ bin, target: how, version: want && want.version });
  const pick = want ? { target: want.version } : {};
  if (want && current === want.version) {
    write(`Claude Code ${current} is already installed\n`);
    return { ran: false, cmd: null, before: current, after: current, ...pick };
  }
  await sessionsNote({ write, dryRun, live, platform });
  if (dryRun) {
    write(`Would run: ${p.cmd}\n`);
    for (const l of p.leftovers) write(`Would remove: ${l}\n`);
    return { ran: false, cmd: p.cmd, ...pick };
  }
  const entry = { from: current, to: want ? want.version : 'latest', at: new Date().toISOString(), method: how };
  if (want && want.undo) Object.assign(entry, { rolledBack: true, undid: want.undo.at });
  // Recorded first, so an update that dies halfway can still be rolled back;
  // dropped again when the installer fails or nothing changed, and trimmed
  // only once kept, so a dropped entry never pushes out a real one.
  writeHistory((h) => [...h, entry], HISTORY_MAX + 1);
  const drop = () => writeHistory((h) => h.filter((e) => e.at !== entry.at || e.from !== entry.from));
  write(`Running: ${p.cmd}\n`);
  const runClaude = claude || ((args, o) => run(bin, args, { timeout: INSTALL_TIMEOUT_MS, ...o }));
  const res = how === 'npm' ? await npm(p.args, { stdio }) : await runClaude(p.args, { stdio });
  if (!res || res.status !== 0) {
    drop();
    throw errors.fail(`${p.cmd} failed. Nothing else was changed.`, 409);
  }
  let checked = realClaude();
  if (p.how === 'npm') {
    let after = inspect();
    if (after && after.stub) {
      write('Unpacking the claude program (its install script did not run)\n');
      const r = await setup(after.pkgDir, { stdio });
      if (!r || r.status !== 0) throw errors.fail(`Could not unpack Claude Code. Run: node ${path.join(after.pkgDir, 'install.cjs')}`, 409);
      after = inspect();
    }
    if (after) {
      removeLeftovers(after.leftovers, write);
      const own = path.join(after.binDir, isWin() ? 'claude.cmd' : 'claude');
      if (fs.existsSync(own)) checked = own;
    }
  }
  const v = checked ? cachedClaudeVersion(checked) : null;
  if (v && before && v.raw === before.raw) drop();
  else writeHistory((h) => h);
  if (!v) throw errors.fail('Claude Code still does not start after the update. Run: cchost doctor', 409);
  if (want && v.raw !== want.version) throw errors.fail(`${p.cmd} finished, but Claude Code reports ${v.raw}, not ${want.version}. Run: cchost doctor`, 409);
  const msg = !before ? `Claude Code ${v.raw} starts again` : before.raw !== v.raw ? `Claude Code ${before.raw} → ${v.raw}` : `Claude Code ${v.raw} is up to date`;
  write(`${msg}\n`);
  return { ran: true, cmd: p.cmd, before: current, after: v.raw, ...pick };
}

async function cleanLeftovers({ write = (t) => process.stdout.write(t), info = inspect() } = {}) {
  if (!info || !info.leftovers.length) return 0;
  return withLock(async () => {
    removeLeftovers(info.leftovers, write);
    return info.leftovers.length;
  });
}

module.exports = {
  inspect,
  plan,
  update,
  cleanLeftovers,
  checkVersion,
  supported,
  viewVersion,
  capture,
  npmOnPath,
  acquireLock: () => lock.update.acquire(),
  releaseLock: () => lock.update.release(),
  lockFile: () => lock.update.file(),
  LOCK_STALE_MS: lock.UPDATE_STALE_MS,
};
