'use strict';

// The one file cchost changes inside a repo: <main checkout>/.claude/settings.local.json,
// and in it only skillOverrides[folder], enabledPlugins[name@marketplace] and
// {serverName} entries of deniedMcpServers.
// The repo comes from discovery by id, never from a path the caller sends.

const fs = require('fs');
const path = require('path');

const repos = require('./repos');
const backupLib = require('./backup');
const jsonfile = require('./jsonfile');
const paths = require('./paths');
const errors = require('./errors');
const { safeGit } = require('./git');
const { SKILL_OVERRIDE_VALUES, problem } = require('./settings');

const MAX_BYTES = 1024 * 1024;
const REL = '.claude/settings.local.json';
const EXCLUDE_LINE = `/${REL}`;
const FIELD = { skill: 'skillOverrides', plugin: 'enabledPlugins', mcp: 'deniedMcpServers' };

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => isObj(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const line = (kind, label, text, code) => ({ n: null, resource: null, label, kind, text, ...(code ? { code } : {}) });

function lstat(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// Claude ignores the whole file if any of this is wrong; cchost won't build on it.
function validate(data, where) {
  const why = problem(data);
  if (why) throw errors.refused(`Claude ignores this whole file: ${why} (${where}). Fix it first.`);
  if (data.deniedMcpServers !== undefined && !Array.isArray(data.deniedMcpServers)) {
    throw errors.refused(`deniedMcpServers is not a list (${where}). Fix it first.`);
  }
}

const isDeny = (key) => (e) => repos.isDenyEntry(e) && e.serverName === key;

function readTarget(file) {
  const where = paths.shortPath(file);
  const st = lstat(file);
  if (st && st.isSymbolicLink()) throw errors.refused(`${where} is a link; cchost only changes a plain file here.`);
  if (st && !st.isFile()) throw errors.refused(`${where} is not a plain file.`);
  if (st && st.size > MAX_BYTES) throw errors.refused(`Claude ignores this whole file: over 1 MiB (${where}). Fix it first.`);
  const raw = st ? fs.readFileSync(file, 'utf8') : '';
  jsonfile.noteRead(file, raw);
  let data = {};
  try {
    if (raw.trim()) data = JSON.parse(raw);
  } catch {
    throw errors.refused(`Claude ignores this whole file: not valid JSON (${where}). Fix it first.`);
  }
  validate(data, where);
  return { exists: Boolean(st), data };
}

function checkChange(c, eff) {
  if (!isObj(c) || !FIELD[c.kind]) throw errors.usage('Each change needs kind "skill", "plugin" or "mcp".');
  if (typeof c.key !== 'string' || !c.key || c.key === '__proto__') throw errors.usage('Each change needs a key.');
  if (c.kind === 'mcp') {
    if (c.value !== 'off' && c.value !== 'inherit') throw errors.usage(`MCP server ${c.key}: the value must be "off" or "inherit".`);
    const row = eff.mcp.find((s) => s.key === c.key);
    if (!row) throw errors.notFound(`No MCP server ${c.key} here (plugin servers are plugin:<plugin>:<server>). See: cchost repo`);
    if (row.locked) throw errors.refused(`MCP server ${c.key}: ${row.reason}`);
    return;
  }
  if (c.kind === 'plugin') {
    if (c.value !== 'inherit' && typeof c.value !== 'boolean') throw errors.usage(`Plugin ${c.key}: the value must be true, false or "inherit".`);
    if (!eff.plugins.some((p) => p.id === c.key)) throw errors.notFound(`No plugin ${c.key} here. See: cchost repo`);
    return;
  }
  const row = eff.skills.find((s) => s.key === c.key);
  if ((row && row.scope === 'plugin') || (!row && c.key.includes(':'))) {
    throw errors.refused(`${c.key} is a plugin skill: skillOverrides has no effect on it. Turn its plugin on or off instead.`);
  }
  if (c.value !== 'inherit' && !SKILL_OVERRIDE_VALUES.includes(c.value)) {
    throw errors.usage(`Skill ${c.key}: the value must be one of ${SKILL_OVERRIDE_VALUES.join(', ')} or "inherit".`);
  }
  if (!row) throw errors.notFound(`No skill folder "${c.key}" here (names are folder names, case-sensitive). See: cchost repo`);
}

// tracked / ignored: true, false, or null when git couldn't say. canExclude:
// .git is a plain folder, so .git/info/exclude is this checkout's.
async function gitState(main, exists) {
  const dotGit = lstat(path.join(main, '.git'));
  if (!dotGit) return null;
  const ask = async (args) => {
    try {
      await safeGit(main, args);
      return true;
    } catch (err) {
      return err.code === 1 ? false : null;
    }
  };
  const tracked = await ask(['ls-files', '--error-unmatch', '--', REL]);
  const ignored = exists ? null : await ask(['check-ignore', '-q', '--', REL]);
  return { tracked, ignored, canExclude: dotGit.isDirectory() };
}

// Everything checked, nothing written.
async function planRepoChange({ repoId, changes, profile } = {}, { live } = {}) {
  if (typeof repoId !== 'string' || !/^[0-9a-f]{16}$/.test(repoId)) throw errors.usage('repoId must be a folder id from cchost repos.');
  if (!Array.isArray(changes) || !changes.length) throw errors.usage('changes must be a non-empty list.');
  if (profile !== undefined && typeof profile !== 'string') throw errors.usage('profile must be a name.');
  const list = await repos.discover({ live });
  const repo = list.find((r) => r.id === repoId);
  if (!repo) throw errors.notFound(`No folder with id ${repoId}. See: cchost repos`);
  if (repo.readOnly) throw errors.refused(`${repo.display} is read-only. ${repo.readOnly}`);
  if (repo.kind === 'temp') throw errors.refused(`${repo.display} is a temporary folder; cchost does not change it.`);
  const main = list.find((r) => r.id === repo.mainId) || repo;
  if (main.readOnly || main.kind === 'temp') throw errors.refused(`${repo.display} is read-only: its main checkout ${main.display} is. ${main.readOnly || ''}`.trim());
  const dotClaude = path.join(repo.main, '.claude');
  const st = lstat(dotClaude);
  if (st && !st.isDirectory()) throw errors.refused(`${paths.shortPath(dotClaude)} is ${st.isSymbolicLink() ? 'a link' : 'not a folder'}; cchost does not write through it.`);
  const target = path.join(dotClaude, 'settings.local.json');
  const file = readTarget(target);
  const eff = repos.effective(repoId, profile);
  for (const c of changes) checkChange(c, eff);
  const todo = changes.map((c) => {
    const field = file.data[FIELD[c.kind]];
    const from = c.kind === 'mcp' ? ((field || []).some(isDeny(c.key)) ? 'off' : undefined)
      : own(field, c.key) ? field[c.key] : undefined;
    // from may be a list (enabledPlugins); it never equals a new value, and
    // inherit deletes it like any other.
    return { ...c, from, same: c.value === 'inherit' ? from === undefined : from === c.value };
  });
  return { repo, main, dotClaude, target, exists: file.exists, todo, git: await gitState(repo.main, file.exists) };
}

// A list in enabledPlugins can't be set here, only replaced or removed.
const show = (v) => (v === undefined || v === 'inherit' ? 'not set'
  : typeof v === 'boolean' ? (v ? 'on' : 'off')
    : Array.isArray(v) ? `list: ${v.join(',')}` : v);

function changeLines(plan) {
  return plan.todo.map((c) => (c.same
    ? line('same', c.kind, `${c.key}: already ${show(c.from)} here`)
    : line('change', c.kind, `${c.key}: ${show(c.from)} → ${show(c.value)}`)));
}

function gitLines(plan, { allowTracked, excludeLocal }, dryRun) {
  const g = plan.git;
  if (!g) return [];
  const out = [];
  if (g.tracked !== false) {
    const what = g.tracked ? 'git tracks this file' : 'cchost could not check whether git tracks this file';
    out.push(allowTracked
      ? line('warn', 'git', `${what}; the change shows up in git diff`)
      : line('warn', 'git', `${what}; the change would show up in git diff. Confirm to change it anyway.`, 'tracked'));
  }
  if (!plan.exists && g.ignored !== true && !g.canExclude) {
    out.push(line('warn', 'git', 'git does not ignore this new file; it would show up as untracked.'));
  } else if (!plan.exists && g.ignored !== true) {
    out.push(excludeLocal
      ? line('change', 'git', `${dryRun ? 'add' : 'added'} ${EXCLUDE_LINE} to .git/info/exclude`)
      : line('warn', 'git', 'git does not ignore this new file; it would show up as untracked. Add it to .git/info/exclude to keep it local.', 'not-ignored'));
  }
  return out;
}

function noteLines(plan) {
  const out = [line('info', 'sessions', 'takes effect in new Claude sessions')];
  const n = (plan.main.sessions || []).length;
  if (n) out.push(line('warn', 'sessions', `${plural(n, 'session')} running here; restart them`));
  const w = plan.main.worktrees.length;
  if (w) out.push(line('info', 'worktrees', `applies to ${plural(w, 'worktree')}`));
  if (plan.repo.main !== plan.repo.path && fs.existsSync(path.join(plan.repo.path, REL))) {
    out.push(line('info', 'file', 'this folder\'s own settings.local.json also applies; the main checkout\'s wins over it'));
  }
  return out;
}

function mutate(todo, where) {
  return (d) => {
    validate(d, where);
    for (const c of todo) {
      const field = FIELD[c.kind];
      if (c.kind === 'mcp') {
        const list = d[field] || [];
        const kept = c.value === 'off' ? list : list.filter((e) => !isDeny(c.key)(e));
        if (c.value === 'off' && !list.some(isDeny(c.key))) kept.push({ serverName: c.key });
        if (kept.length) d[field] = kept;
        else delete d[field];
      } else if (c.value !== 'inherit') {
        d[field] = { ...(isObj(d[field]) ? d[field] : {}), [c.key]: c.value };
      } else if (own(d[field], c.key)) {
        delete d[field][c.key];
        if (!Object.keys(d[field]).length) delete d[field];
      }
    }
  };
}

// Refuses an exclude file reached through a link; appends the line once.
function excludeFile(main, { write = false } = {}) {
  const info = path.join(main, '.git', 'info');
  const file = path.join(info, 'exclude');
  for (const p of [path.join(main, '.git'), info, file]) {
    const st = lstat(p);
    if (st && st.isSymbolicLink()) throw errors.refused(`${paths.shortPath(p)} is a link; not adding to .git/info/exclude.`);
  }
  if (!write) return;
  fs.mkdirSync(info, { recursive: true });
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (cur.split(/\r?\n/).includes(EXCLUDE_LINE)) return;
  fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}${EXCLUDE_LINE}\n`);
}

// The repo-set action. params: repoId, changes [{kind, key, value}], profile
// (whose inventory the keys are checked against), allowTracked, excludeLocal.
async function repoSet(params = {}, { dryRun, live } = {}) {
  const plan = await planRepoChange(params, { live });
  const flags = { allowTracked: params.allowTracked === true, excludeLocal: params.excludeLocal === true };
  const todo = plan.todo.filter((c) => !c.same);
  if (!todo.length) return changeLines(plan);
  const head = line('info', 'file', `${plan.exists ? 'change' : 'create'} ${paths.shortPath(plan.target)}`);
  const lines = [head, ...changeLines(plan), ...gitLines(plan, flags, dryRun), ...noteLines(plan)];
  if (dryRun) return lines;
  if (plan.git && plan.git.tracked !== false && !flags.allowTracked) {
    throw errors.refused(`git tracks ${paths.shortPath(plan.target)} (or cchost could not check); confirm with allowTracked to change it anyway.`);
  }
  const exclude = flags.excludeLocal && plan.git && plan.git.canExclude && !plan.exists && plan.git.ignored !== true;
  if (exclude) excludeFile(plan.repo.main, { write: true });
  const tx = backupLib.begin('repo-set');
  const made = !fs.existsSync(plan.dotClaude);
  try {
    tx.touch(plan.target, { kind: 'repo-local' });
    if (made) fs.mkdirSync(plan.dotClaude);
    jsonfile.patchJson(plan.target, mutate(todo, paths.shortPath(plan.target)));
  } catch (err) {
    if (err.written) {
      err.message = `${err.message} Undo cchost's change: cchost restore ${tx.done()}`;
      throw err;
    }
    if (tx.used) fs.rmSync(path.join(backupLib.root(), tx.id), { recursive: true, force: true });
    if (made) {
      try {
        fs.rmdirSync(plan.dotClaude);
      } catch { /* no longer empty: leave it */ }
    }
    throw err;
  }
  head.text = `${plan.exists ? 'changed' : 'created'} ${paths.shortPath(plan.target)}`;
  const id = tx.done();
  lines.push(line('info', 'backup', `undo: cchost restore ${id}`));
  return lines;
}

module.exports = { planRepoChange, repoSet, gitState };
