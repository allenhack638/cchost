'use strict';

// Folders Claude has used, and the skills, plugins and MCP servers each one resolves to.

const color = require('../color');
const errors = require('../errors');
const paths = require('../paths');
const repos = require('../repos');
const { renderTable } = require('../format');
const { parseArgs } = require('./term');
const { ago } = require('./search');

const w = (t = '') => process.stdout.write(`${t}\n`);
const indent = (text) => text.split('\n').map((l) => `  ${l}`).join('\n');

function kindText(r) {
  return r.kind === 'home' ? 'home (read-only)' : r.kind;
}

function row(r, pad) {
  const overrides = r.main !== r.path ? '' : r.invalidLocal ? 'invalid' : r.overrides || '';
  const running = r.sessions && r.sessions.length ? `${r.sessions.length} running` : '';
  return [`${pad}${r.display}`, kindText(r), r.profiles.join(', ') || '-', r.lastUsed ? ago(r.lastUsed.at) : '-', overrides, running];
}

async function cmdRepos(rest) {
  const { flags, positional } = parseArgs(rest, 'repos');
  if (positional.length) throw errors.usage('Usage: cchost repos [--json]');
  const list = await repos.discover();
  if (flags.has('--json')) {
    w(JSON.stringify({ repos: list }, null, 2));
    return 0;
  }
  if (!list.length) {
    w('No folders yet: Claude Code has not been used anywhere by these profiles.');
    return 0;
  }
  const byId = new Map(list.map((r) => [r.id, r]));
  const rows = [['FOLDER', 'KIND', 'PROFILES', 'LAST USED', 'OVERRIDES', '']];
  for (const r of list.filter((x) => x.kind !== 'worktree')) {
    rows.push(row(r, ''));
    for (const wt of r.worktrees) rows.push(row(byId.get(wt.id), '  '));
  }
  w(indent(renderTable(rows)));
  w();
  w(color.stdout.dim('  Overrides: skills and plugins set in the folder\'s .claude/settings.local.json.'));
  w(color.stdout.dim('  One folder in detail: cchost repo <path> [--profile=NAME]'));
  return 0;
}

const show = (v) => (v === undefined ? '-' : typeof v === 'boolean' ? (v ? 'on' : 'off') : Array.isArray(v) ? `list: ${v.join(',')}` : String(v));
const MCP_STATUS = { on: 'on', denied: 'off', 'denied-locked': 'off', 'disabled-for-project': 'disabled for project', 'tools-hidden': 'on, tools hidden', 'plugin-off': 'off (plugin off)', 'pending-approval': 'waits for approval', 'not-allowed': 'off (not allowed)' };
const DENIED_BY = { managed: 'managed settings', user: 'user settings', project: 'team settings', own: 'this folder\'s own file', local: 'this folder' };

function mcpNote(s) {
  if (s.status === 'denied' && s.locked) return 'denied by a url/command rule here';
  if (s.status === 'denied-locked') return `denied by ${DENIED_BY[s.deniedBy]}`;
  if (s.status === 'not-allowed') return 'not in allowedMcpServers';
  const what = s.transport === 'stdio' ? [s.command, ...s.args].filter(Boolean).join(' ') : s.url || s.transport;
  return what.length > 60 ? `${what.slice(0, 59)}…` : what;
}

const levelNames = (eff) => ['user', 'project', ...(eff.files.own.exists ? ['own'] : []), 'local'];

function printRepo(eff) {
  const { repo, files } = eff;
  w(`${color.stdout.bold(repo.display)}  ${color.stdout.dim(`${kindText(repo)} · as ${eff.profile} · id ${repo.id}`)}`);
  if (repo.main !== repo.path) w(`  Also uses ${paths.shortPath(repo.main)}/.claude/settings.local.json, which wins over this folder's own`);
  if (repo.worktrees.length) w(`  Applies to ${repo.worktrees.length} worktree(s): ${repo.worktrees.map((x) => paths.shortPath(x.path)).join(', ')}`);
  if (repo.readOnly) w(color.stdout.yellow(`  Read-only. ${repo.readOnly}`));
  for (const [lv, f] of Object.entries(files)) {
    if (f.error) w(color.stdout.red(`  ! ${paths.shortPath(f.path)} (${lv}): ${f.error}`));
  }
  w();
  w(color.stdout.bold('Skills'));
  const lvs = levelNames(eff);
  const heads = lvs.map((lv) => ({ user: 'USER', project: 'TEAM', own: 'OWN LOCAL', local: 'LOCAL' }[lv]));
  const levels = (x) => lvs.map((lv) => show(x.values[lv]));
  const skills = [['SKILL', 'NAME', ...heads, 'CLAUDE USES', '']];
  for (const s of eff.skills) {
    const note = s.scope === 'plugin' ? `locked to plugin ${s.plugin}` : s.broken ? 'broken link' : s.scope === 'other' ? 'not on disk (built-in?)' : '';
    skills.push([s.key, s.label !== s.key ? s.label : '', ...levels(s), s.effective, note]);
  }
  w(skills.length > 1 ? indent(renderTable(skills)) : '  (none)');
  w();
  w(color.stdout.bold('Plugins'));
  const plugins = [['PLUGIN', ...heads, 'CLAUDE USES', 'INSTALLED IN']];
  for (const p of eff.plugins) plugins.push([p.id, ...levels(p), p.effective === null ? 'not installed' : show(p.effective), p.installedIn.join(', ')]);
  w(plugins.length > 1 ? indent(renderTable(plugins)) : '  (none)');
  w();
  w(color.stdout.bold('MCP servers'));
  const servers = [['SERVER', 'SCOPE', ...heads, 'CLAUDE USES', '']];
  for (const s of eff.mcp) servers.push([s.key, s.scope, ...levels(s), MCP_STATUS[s.status] || s.status, mcpNote(s)]);
  w(servers.length > 1 ? indent(renderTable(servers)) : '  (none)');
  const reason = eff.skills.concat(eff.plugins).find((x) => x.locked && x.scope !== 'plugin');
  if (reason && !repo.readOnly) {
    w();
    w(color.stdout.yellow(`  Locked: ${reason.reason}`));
  }
}

async function cmdRepo(rest) {
  const { flags, values, positional } = parseArgs(rest, 'repo');
  if (positional.length > 1) throw errors.usage('Usage: cchost repo [<path>|<id>] [--profile=NAME] [--json]');
  const eff = repos.effective(positional[0] || process.cwd(), values['--profile']);
  if (flags.has('--json')) w(JSON.stringify(eff, null, 2));
  else printRepo(eff);
  return 0;
}

module.exports = { cmdRepos, cmdRepo };
