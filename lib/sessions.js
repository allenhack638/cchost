'use strict';

// Is Claude running on a profile, or in a repo? Claude writes
// <configDir>/sessions/<pid>.json for each running session. A file outlives
// a crash and its pid can be reused, so each one is checked against the
// process: alive, started no later than the session, a claude program, and
// pointed at this config dir. Windows can't be checked that way; its
// sessions are reported as unverified.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const profiles = require('./profiles');
const paths = require('./paths');
const lock = require('./lock');

const TIMEOUT_MS = 3000;
// Claude writes startedAt just after it starts; ps lstart has 1 s resolution.
const START_SLACK_MS = 2000;
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const ENV_KEY = 'CLAUDE_CONFIG_DIR';

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout) => (err ? reject(err) : resolve({ stdout })));
  });
}

// `ps -o lstart` run with TZ=UTC, e.g. "Sun Dec 13 10:42:01 2026".
function parseLstart(text) {
  const m = /^\s*\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/.exec(String(text));
  if (!m || !(m[1] in MONTHS)) return null;
  return Date.UTC(Number(m[6]), MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}

function readSessions(configDir) {
  const dir = path.join(configDir, 'sessions');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!data || typeof data !== 'object' || (data.pid !== undefined && data.pid !== pid)) continue;
    const startedAt = typeof data.startedAt === 'number' ? data.startedAt : Date.parse(data.startedAt);
    out.push({
      pid,
      sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
      cwd: typeof data.cwd === 'string' ? data.cwd : null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
    });
  }
  return out;
}

function isClaude(argv0, command) {
  return /(^|[\\/])claude(\.exe)?$/i.test(argv0)
    || /@anthropic-ai[\\/]claude-code[\\/]/.test(command)
    || /[\\/]claude[\\/]versions[\\/]/.test(argv0);
}

// `ps eww` prints the command line, then the environment as KEY=value pairs.
function envFromPs(line, key) {
  const m = new RegExp(`(?:^|\\s)${key}=(.*?)(?=\\s[A-Za-z_][A-Za-z0-9_]*=|$)`).exec(line);
  return m ? m[1] : undefined;
}

// { argv0, command, configDir } of the process, or null if it can't be read.
async function processInfo(pid, platform, exec, readFile) {
  if (platform === 'linux') {
    try {
      const argv = String(readFile(`/proc/${pid}/cmdline`)).split('\0').filter(Boolean);
      const env = String(readFile(`/proc/${pid}/environ`)).split('\0');
      const hit = env.find((e) => e.startsWith(`${ENV_KEY}=`));
      return { argv0: argv[0] || '', command: argv.join(' '), configDir: hit ? hit.slice(ENV_KEY.length + 1) : undefined };
    } catch {
      return null;
    }
  }
  const { stdout } = await exec('ps', ['eww', '-o', 'command=', '-p', String(pid)], { timeout: TIMEOUT_MS });
  const line = String(stdout).trim();
  return { argv0: line.split(/\s/)[0], command: line, configDir: envFromPs(line, ENV_KEY) };
}

async function check(s, { configDir, platform, exec, readFile, alive }) {
  if (!alive(s.pid)) return null;
  if (platform === 'win32') return { ...s, verified: false };
  let started;
  try {
    const { stdout } = await exec('ps', ['-o', 'lstart=', '-p', String(s.pid)], { timeout: TIMEOUT_MS, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } });
    started = parseLstart(stdout);
  } catch (err) {
    return err.code === 'ENOENT' ? { ...s, verified: false } : null;
  }
  if (started !== null && s.startedAt !== null && started > s.startedAt + START_SLACK_MS) return null;
  let info;
  try {
    info = await processInfo(s.pid, platform, exec, readFile);
  } catch {
    return null;
  }
  if (!info) return { ...s, verified: false };
  if (!isClaude(info.argv0, info.command)) return null;
  const theirs = info.configDir ? paths.realpath(info.configDir) : profiles.defaultClaudeDir();
  if (paths.keyOf(theirs) !== paths.keyOf(paths.realpath(configDir))) return null;
  return { ...s, verified: started !== null && s.startedAt !== null };
}

async function liveSessions({
  configDir,
  platform = process.platform,
  exec = run,
  readFile = (f) => fs.readFileSync(f, 'utf8'),
  alive = lock.alive,
} = {}) {
  const opts = { configDir, platform, exec, readFile, alive };
  const res = await Promise.all(readSessions(configDir).map((s) => check(s, opts)));
  return res.filter(Boolean).map((s) => ({ ...s, configDir }));
}

// Live sessions on every profile and the default account.
async function allSessions(opts = {}) {
  const targets = profiles.listProfiles().filter((p) => !p.alias).map((p) => ({ name: p.name, dir: p.dir }));
  targets.push({ name: profiles.getAlias() || 'default', dir: profiles.defaultClaudeDir() });
  const found = await Promise.all(targets.map(async (t) => {
    const live = await liveSessions({ ...opts, configDir: t.dir });
    return live.map((s) => ({ ...s, profile: t.name }));
  }));
  return found.flat();
}

// Live sessions whose folder is `repo` or inside it, on every profile.
async function sessionsForRepo(repo, opts = {}) {
  return (await allSessions(opts)).filter((s) => s.cwd && paths.isUnderReal(s.cwd, repo));
}

module.exports = { liveSessions, allSessions, sessionsForRepo, parseLstart };
