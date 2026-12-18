'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const profiles = require('./profiles');
const share = require('./share');
const envLib = require('./env');
const { findClaude, getClaudeVersion, lastKnownVersion, compareVersion, MIN_VERSION } = require('./spawn');
const claudeInstall = require('./claude-install');
const lock = require('./lock');
const settingsLib = require('./settings');
const accountsLib = require('./accounts');
const updateLib = require('./update');
const color = require('./color');

// Groups print in this order; any other group follows, in order of appearance.
const GROUP_ORDER = ['Environment', 'Settings', 'Accounts', 'Storage', 'Profiles', 'MCP', 'Search', 'Agent', 'Platform', 'Sanity'];

// Default sink for fix progress. JSON mode passes a stderr writer instead.
const stdoutWrite = (text) => process.stdout.write(text);

// fix: { safe, description, cmd, apply }. Safe fixes run on --fix; others need
// --force and a y/N prompt. `cmd` is printed when there is no `apply`.

function mk(group, name, status, message, fix) {
  return { group, name, status, message, fix: fix || null };
}

// Oldest release of each supported line with the Dec 2026 security fixes
// (Dec 9 release, plus 26.15.1 for the Dec 17 JSON.parse CVE). Lines not
// listed below the newest one are end-of-life and get no fixes.
const NODE_PATCHED = { 22: [22, 24, 0], 24: [24, 24, 0], 26: [26, 15, 1] };

function checkNodeVersion(version = process.versions.node) {
  const v = `v${version}`;
  const parts = version.split('.').map((n) => parseInt(n, 10) || 0);
  const major = parts[0];
  const newest = Math.max(...Object.keys(NODE_PATCHED).map(Number));
  const min = NODE_PATCHED[major];
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (major > newest || (min && cmp(parts, min) >= 0)) {
    return mk('Environment', 'Node.js version', 'ok', v);
  }
  const description = min
    ? `missing security fixes; update to ${min.join('.')} or newer`
    : `end-of-life, no security fixes; install 24.24.0 or newer`;
  return mk('Environment', 'Node.js version', 'warn', `${v} — ${description}`, {
    safe: false, description, cmd: 'https://nodejs.org', apply: null,
  });
}

function checkClaudeOnPath() {
  const bin = findClaude();
  if (bin) return mk('Environment', 'claude on PATH', 'ok', bin);
  return mk('Environment', 'claude on PATH', 'error', 'not found', {
    safe: false,
    description: 'Install Claude Code',
    cmd: 'cchost update claude',
    apply: null,
  });
}

function checkClaudeVersion() {
  const bin = findClaude();
  if (!bin) return null;
  const v = getClaudeVersion(bin);
  const minStr = MIN_VERSION.join('.');
  if (!v) {
    return mk('Environment', 'claude version', 'warn', 'could not determine', {
      safe: false, description: 'Update Claude Code', cmd: 'cchost update claude', apply: null,
    });
  }
  if (compareVersion(v, MIN_VERSION) >= 0) return mk('Environment', 'claude version', 'ok', `${v.raw} (>=${minStr})`);
  return mk('Environment', 'claude version', 'warn', `${v.raw} < ${minStr} — CLAUDE_CONFIG_DIR isolation unreliable`, {
    safe: false, description: 'Update Claude Code', cmd: 'cchost update claude', apply: null,
  });
}

function checkClaudeInstall() {
  let info;
  try {
    info = claudeInstall.inspect();
  } catch {
    return null;
  }
  if (!info || (!info.installed && !info.leftovers.length)) return null;
  if (info.broken) {
    return mk('Environment', 'Claude Code install', 'error', `an update stopped halfway: ${info.problems.join(', ')}`, {
      safe: true,
      description: 'Reinstall Claude Code and remove what the interrupted update left behind',
      apply: async (write = stdoutWrite) => { await claudeInstall.update({ write, target: 'npm', stdio: ['ignore', 2, 2] }); },
    });
  }
  if (info.leftovers.length) {
    return mk('Environment', 'Claude Code install', 'warn', info.problems.join(', '), {
      safe: true,
      description: 'Remove what the interrupted update left behind',
      apply: async (write = stdoutWrite) => { await claudeInstall.cleanLeftovers({ write, info }); },
    });
  }
  return mk('Environment', 'Claude Code install', 'ok', 'complete (npm)');
}

function checkConflictingEnv() {
  const set = envLib.authEnvConflicts();
  if (set.length === 0) return mk('Environment', 'conflicting env vars', 'ok', 'none set');
  const cmd = process.platform === 'win32'
    ? set.map(k => `Remove-Item Env:${k}`).join('; ')
    : set.map(k => `unset ${k}`).join('; ');
  return mk('Environment', 'conflicting env vars', 'warn', `set: ${set.join(', ')}`, {
    safe: false, description: 'Unset to avoid auth interference with cchost use', cmd, apply: null,
  });
}

function findAllOnPath(name, platform = process.platform) {
  const PATH = process.env.PATH || process.env.Path || '';
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(s => s.trim()).filter(Boolean)
    : [''];
  const found = [];
  const seen = new Set();
  for (const dir of PATH.split(sep).filter(Boolean)) {
    for (const ext of exts) {
      try {
        const full = path.join(dir, name + ext);
        if (fs.statSync(full).isFile()) {
          const key = platform === 'win32' ? full.toLowerCase() : full;
          if (!seen.has(key)) { seen.add(key); found.push(full); }
          break;
        }
      } catch { /* skip */ }
    }
  }
  return found;
}

function pathIdentity(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// True only when `p` really is the cchost CLI. A bare `cc` may be a compiler
// (clang, gcc, ccache, conda) and must not be mistaken for the legacy alias.
function isCchostBinary(p) {
  const target = pathIdentity(p);
  if (/[\\/]cchost[\\/]bin[\\/]cc\.js$/i.test(target)) return true;
  try {
    const st = fs.statSync(target);
    if (!st.isFile() || st.size > 256 * 1024) return false;
    const text = fs.readFileSync(target, 'utf8');
    return /cchost/i.test(text) && /(node_modules|cc\.js)/i.test(text);
  } catch {
    return false;
  }
}

// Windows npm writes separate cc.cmd and cchost.cmd shims. Their bin/cc.js
// target tells whether two shims belong to the same install.
function shimTarget(p) {
  if (!/\.(cmd|bat|ps1)$/i.test(p)) return null;
  try {
    const text = fs.readFileSync(p, 'utf8');
    const m = text.match(
      /(?:[A-Za-z]:[\\/]|%dp0%[\\/]|%~dp0[\\/]|(?:\.\.?[\\/]))[^"\r\n]*?node_modules[\\/]+cchost[\\/]+bin[\\/]+cc\.js/i,
    );
    if (!m) return null;
    const raw = m[0];
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      return raw.replace(/[\\/]/g, '\\').toLowerCase();
    }
    const relative = raw
      .replace(/^%dp0%|^%~dp0/i, '')
      .replace(/^[\\/]+/, '')
      .replace(/[\\/]/g, path.sep);
    return path.resolve(path.dirname(p), relative).replace(/[\\/]/g, '\\').toLowerCase();
  } catch {
    return null;
  }
}

function shadowIdentity(p, platform = process.platform) {
  if (platform === 'win32') {
    const target = shimTarget(p);
    if (target) return `shim:${target}`;
  }
  return pathIdentity(p);
}

function checkCcShadow(platform = process.platform) {
  const found = [];
  for (const name of ['cchost', 'cc']) {
    for (const p of findAllOnPath(name, platform)) {
      if (name === 'cc' && !isCchostBinary(p)) continue;
      found.push({ name, path: p });
    }
  }

  const unique = [];
  const seen = new Set();
  for (const entry of found) {
    const key = shadowIdentity(entry.path, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }

  if (unique.length <= 1) {
    return mk(
      'Environment',
      'cchost on PATH',
      'ok',
      unique.length ? unique[0].path : 'not found yet (expected after npm install -g cchost)',
    );
  }
  return mk('Environment', 'cchost on PATH', 'warn', `multiple: ${unique.map((e) => e.path).join(', ')}`, {
    safe: false,
    description: 'Remove duplicate cchost/cc entries to avoid version confusion',
    cmd: null,
    apply: null,
  });
}

function checkProfilesDirWritable() {
  const base = profiles.baseDir();
  if (!fs.existsSync(base)) {
    return mk('Storage', '~/.claude-profiles/', 'warn', 'does not exist', {
      safe: true,
      description: `Create ${base}`,
      cmd: null,
      apply: async (write = stdoutWrite) => {
        fs.mkdirSync(base, { recursive: true });
        write(`  Created ${base}\n`);
      },
    });
  }
  try {
    fs.accessSync(base, fs.constants.W_OK);
    return mk('Storage', '~/.claude-profiles/', 'ok', 'writable');
  } catch {
    const cmd = process.platform === 'win32'
      ? `icacls "${base}" /grant "%USERNAME%:F"`
      : `chmod u+w "${base}"`;
    return mk('Storage', '~/.claude-profiles/', 'error', `not writable: ${base}`, {
      safe: false, description: 'Fix directory permissions', cmd, apply: null,
    });
  }
}

function checkProfileClaudeJson(prof) {
  const p = path.join(prof.dir, '.claude.json');
  if (!fs.existsSync(p)) return mk('Storage', `"${prof.name}" .claude.json`, 'ok', 'not yet logged in');
  try {
    const raw = fs.readFileSync(p, 'utf8');
    if (raw.trim()) JSON.parse(raw);
    return mk('Storage', `"${prof.name}" .claude.json`, 'ok', 'valid JSON');
  } catch (e) {
    return mk('Storage', `"${prof.name}" .claude.json`, 'error', `parse error: ${e.message}`, {
      safe: false,
      description: `Back up ${path.basename(p)} and reset to {}`,
      cmd: null,
      apply: async (write = stdoutWrite) => {
        const bak = `${p}.bak.${Date.now()}`;
        fs.renameSync(p, bak);
        fs.writeFileSync(p, '{}');
        write(`  Backed up to ${path.basename(bak)}, reset to {}\n`);
      },
    });
  }
}

function checkProfileLinks(prof) {
  const results = [];
  for (const resource of share.SHARED_RESOURCES) {
    const pp = path.join(prof.dir, resource);
    const isFile = share.isFileResource(resource);
    const label = isFile ? resource : `${resource}/`;
    const expected = path.join(profiles.defaultClaudeDir(), resource);

    let stat;
    try { stat = fs.lstatSync(pp); } catch { stat = null; }

    // Private on purpose (add --private / unlink): never offer to re-share it.
    if (
      (!stat || !stat.isSymbolicLink()) &&
      !share.isSharedResource(prof.dir, resource) &&
      share.isMarkedPrivate(prof.dir, resource)
    ) {
      results.push(mk('Storage', `"${prof.name}" ${label}`, 'ok', 'private by choice'));
      continue;
    }

    if (!stat) {
      results.push(
        mk('Storage', `"${prof.name}" ${label}`, 'warn', 'missing — not linked', {
          safe: true,
          description: `Create link to ~/.claude/${resource}`,
          cmd: null,
          apply: async (write = stdoutWrite) => {
            const r = share.shareLink(prof.name, subsetForResource(resource))[0];
            if (r && r.status === 'linked') {
              write(`  Linked: ${pp} -> ${expected}\n`);
            } else if (r) {
              write(`  Could not link ${pp}: ${r.message || r.status}\n`);
            }
          },
        }),
      );
      continue;
    }

    if (stat.isSymbolicLink()) {
      if (share.isSharedResource(prof.dir, resource)) {
        results.push(mk('Storage', `"${prof.name}" ${label} link`, 'ok', 'valid'));
        continue;
      }
      results.push(
        mk('Storage', `"${prof.name}" ${label} link`, 'error', 'broken — target missing or wrong', {
          safe: true,
          description: `Recreate link to ${expected}`,
          cmd: null,
          apply: async (write = stdoutWrite) => {
            share.removeLink(pp);
            const r = share.shareLink(prof.name, subsetForResource(resource))[0];
            if (r && (r.status === 'linked' || r.status === 'already-linked')) {
              write(`  Recreated: ${pp} -> ${expected}\n`);
            } else if (r) {
              write(`  Could not recreate ${pp}: ${r.message || r.status}\n`);
            }
          },
        }),
      );
      continue;
    }

    // Not a symlink: a hard link (Windows file fallback) is fine.
    if (share.isSharedResource(prof.dir, resource)) {
      results.push(mk('Storage', `"${prof.name}" ${label} link`, 'ok', 'valid (hard link)'));
      continue;
    }

    // Private: empty is safe to auto-link, content only warns.
    let hasContent = false;
    try {
      if (isFile) hasContent = stat.size > 0;
      else hasContent = fs.readdirSync(pp).length > 0;
    } catch { hasContent = true; }

    if (!hasContent) {
      results.push(
        mk('Storage', `"${prof.name}" ${label}`, 'warn', 'private (empty) — not linked', {
          safe: true,
          description: `Replace with link to ~/.claude/${resource}`,
          cmd: null,
          apply: async (write = stdoutWrite) => {
            try {
              if (isFile) fs.unlinkSync(pp);
              else fs.rmdirSync(pp);
            } catch { /* fall through */ }
            const r = share.shareLink(prof.name, subsetForResource(resource))[0];
            if (r && r.status === 'linked') {
              write(`  Linked: ${pp} -> ${expected}\n`);
            } else if (r) {
              write(`  Could not link ${pp}: ${r.message || r.status}\n`);
            }
          },
        }),
      );
      continue;
    }

    results.push(
      mk('Storage', `"${prof.name}" ${label}`, 'warn', 'private (has content) — not linked', {
        safe: false,
        description: 'Move or remove the private content, then re-run cchost link',
        cmd: `cchost copy default ${prof.name}  # if you want to merge it the other way; ` +
          `or manually move ${pp} aside, then: cchost link ${prof.name}`,
        apply: null,
      }),
    );
  }
  return results;
}

function subsetForResource(resource) {
  if (share.PROJECT_SUBDIRS.includes(resource)) return { projects: true };
  if (share.TOOL_SUBDIRS.includes(resource)) {
    // Targets all tool dirs; already-linked ones are no-ops.
    return { tools: true };
  }
  if (share.CONFIG_FILES.includes(resource)) return { config: true };
  return {};
}

// The legacy ~/.claude-shared/ pool still exists: offer the one-time migration.
function checkLegacyPool() {
  const old = profiles.sharedDir();
  if (!fs.existsSync(old)) return null;
  // A junction from ~/.claude/<sub> into the pool is the same dir, so an
  // auto-fix would be a self-move. Give manual steps instead.
  const pool = profiles.defaultClaudeDir();
  for (const sub of share.SHARED_DIRS) {
    const poolSub = path.join(pool, sub);
    const legacySub = path.join(old, sub);
    try {
      if (fs.existsSync(poolSub) && fs.realpathSync(poolSub) === fs.realpathSync(legacySub)) {
        return mk('Storage', '~/.claude-shared/ (legacy)', 'warn',
          `~/.claude/${sub}/ is a junction into ~/.claude-shared/${sub}/ — same physical dir, safe to remove the junction and migrate by hand`,
          {
            safe: false,
            description: 'Manually move ~/.claude-shared/<sub>/ contents to ~/.claude/<sub>/, remove the junction, then delete ~/.claude-shared/',
            cmd: null,
            apply: null,
          });
      }
    } catch { /* fall through */ }
  }
  let hasContent = false;
  try {
    hasContent = fs.readdirSync(old).length > 0;
  } catch {
    // Unreadable — still flag it.
    hasContent = true;
  }
  if (!hasContent) {
    return mk('Storage', '~/.claude-shared/ (legacy)', 'warn', 'empty dir from a prior cchost version', {
      safe: true,
      description: 'Remove the empty legacy pool',
      cmd: null,
      apply: async (write = stdoutWrite) => {
        try { fs.rmdirSync(old); write(`  Removed ${old}\n`); } catch (e) {
          write(`  Could not remove ${old}: ${e.message}\n`);
        }
      },
    });
  }
  return mk('Storage', '~/.claude-shared/ (legacy)', 'warn', 'pre-v0.4 pool with content — migrate into ~/.claude/', {
    safe: true,
    description: 'Move legacy pool contents into ~/.claude/ and re-point profile symlinks',
    cmd: null,
    apply: async (write = stdoutWrite) => {
      const result = require('./legacy').migrateLegacyPool({ log: (line) => write(`  ${line}\n`) });
      write(
        `  Done: ${result.moves.length} item(s) moved, ${result.relinked.length} link(s) repointed.\n`,
      );
    },
  });
}

// Session files with `__legacy` in the name break `claude --resume`, which expects
// <uuid>.jsonl. The fix strips the suffix, or picks a new UUID if the name is taken.
function checkDamagedSessionFilenames() {
  const projectsDir = path.join(profiles.defaultClaudeDir(), 'projects');
  if (!fs.existsSync(projectsDir)) return null;
  let folders;
  try {
    folders = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  const damagedRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:__legacy(?:_\d+)?)+(\.jsonl)?$/i;
  let count = 0;
  const sampleFolders = new Set();
  for (const folder of folders) {
    const folderPath = path.join(projectsDir, folder);
    let st;
    try { st = fs.statSync(folderPath); } catch { continue; }
    if (!st.isDirectory()) continue;
    let children;
    try { children = fs.readdirSync(folderPath); } catch { continue; }
    for (const child of children) {
      if (damagedRe.test(child)) {
        count += 1;
        if (sampleFolders.size < 3) sampleFolders.add(folder);
      }
    }
  }
  if (count === 0) return null;
  const sample = Array.from(sampleFolders).join(', ') + (sampleFolders.size < 3 ? '' : ', ...');
  return mk(
    'Storage',
    '~/.claude/projects/ damaged session filenames',
    'warn',
    `${count} session file${count === 1 ? '' : 's'} with __legacy in UUID — invisible to claude --resume (${sample})`,
    {
      safe: true,
      description: 'Restore <uuid>.jsonl filenames (reissue a fresh UUID when canonical is taken)',
      cmd: null,
      apply: async (write = stdoutWrite) => {
        const result = require('./legacy').repairProjectFilenames({
          log: (line) => write(`${line}\n`),
        });
        write(
          `  Done: ${result.repaired.length} filename${result.repaired.length === 1 ? '' : 's'} restored.\n`,
        );
        if (result.failures.length) {
          for (const f of result.failures) {
            write(`  Failure (${f.kind}): ${f.folder ? f.folder + '/' : ''}${f.name || ''} ${f.message}\n`);
          }
        }
      },
    },
  );
}

// projects/<base>__legacy* folders hide their sessions from `claude --resume`,
// which matches by folder name. The fix merges or renames them to <base>.
function checkLegacyProjectFolders() {
  const projectsDir = path.join(profiles.defaultClaudeDir(), 'projects');
  if (!fs.existsSync(projectsDir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  const found = entries.filter((e) => /__legacy(?:_\d+)?$/.test(e));
  if (found.length === 0) return null;
  const sample = found.slice(0, 3).join(', ') + (found.length > 3 ? ', ...' : '');
  return mk(
    'Storage',
    '~/.claude/projects/ legacy folders',
    'warn',
    `${found.length} folder${found.length === 1 ? '' : 's'} with __legacy suffix hide sessions from --resume (${sample})`,
    {
      safe: true,
      description: 'Merge each legacy projects/ folder into its canonical sibling',
      cmd: null,
      apply: async (write = stdoutWrite) => {
        const result = require('./legacy').healProjectsLegacy({
          log: (line) => write(`  ${line}\n`),
        });
        write(
          `  Done: ${result.healed.length} folder${result.healed.length === 1 ? '' : 's'} healed.\n`,
        );
        if (result.failures.length) {
          for (const f of result.failures) {
            write(`  Failure (${f.kind}): ${f.name || ''} ${f.message}\n`);
          }
        }
      },
    },
  );
}

function checkOneDrive() {
  if (process.platform !== 'win32') return null;
  if (/onedrive/i.test(os.homedir()) || /onedrive/i.test(process.env.USERPROFILE || '')) {
    return mk('Platform', 'OneDrive home folder', 'warn',
      'home is OneDrive-synced — can corrupt directory junctions', {
      safe: false, description: 'Exclude ~/.claude-profiles from OneDrive sync', cmd: null, apply: null,
    });
  }
  return mk('Platform', 'OneDrive home folder', 'ok', 'not OneDrive-redirected');
}

function checkWindowsAppsCc() {
  if (process.platform !== 'win32') return null;
  const p = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'cc.cmd');
  if (!fs.existsSync(p)) return mk('Platform', 'WindowsApps cc.cmd', 'ok', 'not present');
  return mk('Platform', 'WindowsApps cc.cmd', 'warn', `${p} may shadow npm-installed cchost`, {
    safe: false, description: 'Delete the stale stub', cmd: `del "${p}"`, apply: null,
  });
}

function checkStaleBinCc() {
  if (process.platform !== 'win32') return null;
  const p = path.join(os.homedir(), 'bin', 'cc');
  if (!fs.existsSync(p)) return null;
  return mk('Platform', '~/bin/cc', 'warn', `${p} may be an old version shadowing npm-installed cchost`, {
    safe: false, description: 'Remove the old script', cmd: `Remove-Item "${p}"`, apply: null,
  });
}

function checkCygpath() {
  if (process.platform !== 'win32') return null;
  if (!process.env.MSYSTEM && !process.env.MINGW_PREFIX) return null;
  if (findAllOnPath('cygpath').length > 0) return mk('Platform', 'cygpath (Git Bash)', 'ok', 'available');
  return mk('Platform', 'cygpath (Git Bash)', 'warn', 'not found — path conversion may fail', {
    safe: false, description: 'Use Git for Windows which bundles cygpath', cmd: null, apply: null,
  });
}

// macOS keeps OAuth tokens in the Keychain, keyed by CLAUDE_CONFIG_DIR path;
// cchost rename moves the login with the folder.
function checkMacKeychain(platform = process.platform) {
  if (platform !== 'darwin') return null;
  let profilesList = [];
  try {
    profilesList = profiles.listProfiles(platform);
  } catch {
    return null;
  }
  const keychainProfiles = profilesList.filter(
    (p) => !envLib.hasEnvConfig(p.dir) && p.credentialSource === 'keychain',
  );
  // Nothing to explain until some profile actually logs in through the Keychain.
  if (keychainProfiles.length === 0) return null;
  return mk(
    'Platform',
    'macOS credentials (Keychain)',
    'ok',
    `${keychainProfiles.length} profile(s) with a Keychain login; entries are namespaced by CLAUDE_CONFIG_DIR path (cchost rename keeps the login when renaming)`,
  );
}

function checkSpawnClaude() {
  const bin = findClaude();
  if (!bin) return null;
  const v = getClaudeVersion(bin);
  if (v) return mk('Sanity', 'test-spawn claude --version', 'ok', v.raw);
  return mk('Sanity', 'test-spawn claude --version', 'error', 'no version output', {
    safe: false, description: 'Reinstall Claude Code', cmd: 'cchost update claude', apply: null,
  });
}

function checkMcpDrift() {
  const mcp = require('./mcp');
  let drift;
  try {
    drift = mcp.drift();
  } catch {
    return null;
  }
  if (!drift.length) return mk('MCP', 'pool MCP servers in sharing profiles', 'ok', 'in sync');
  const who = drift.map((d) => `${d.profile} (${d.servers.join(', ')})`).join('; ');
  return mk('MCP', 'pool MCP servers in sharing profiles', 'warn', `not synced: ${who}`, {
    safe: true,
    description: 'Write the pool\'s MCP servers into the profiles that share mcp.json',
    cmd: 'cchost mcp sync',
    apply: async (write = stdoutWrite) => {
      for (const l of mcp.sync({}, { dryRun: false })) if (l.kind !== 'same') write(`  ${l.label}: ${l.text}\n`);
    },
  });
}

function checkPoolPermissions() {
  const mcp = require('./mcp');
  if (!mcp.poolExposed()) return null;
  const file = mcp.poolFile();
  return mk('MCP', '~/.claude/mcp.json permissions', 'warn', 'holds MCP secrets and is readable by other users', {
    safe: true,
    description: 'Make ~/.claude/mcp.json readable by you only (chmod 600)',
    cmd: `chmod 600 ${file}`,
    apply: async (write = stdoutWrite) => {
      fs.chmodSync(file, 0o600);
      write('  ~/.claude/mcp.json is now 600\n');
    },
  });
}

function checkAlias() {
  const name = profiles.getAlias();
  if (!name) return null;
  const found = fs.existsSync(profiles.defaultClaudeJson()) || fs.existsSync(profiles.defaultClaudeDir());
  if (found) return mk('Profiles', `"${name}" (existing account)`, 'ok', 'uses ~/.claude, like plain `claude`');
  return mk('Profiles', `"${name}" (existing account)`, 'warn', '~/.claude and ~/.claude.json are gone', {
    safe: true,
    description: `Forget the name "${name}"`,
    cmd: `cchost remove ${name}`,
    apply: async (write = stdoutWrite) => {
      profiles.setAlias(null);
      write(`  Forgot "${name}"\n`);
    },
  });
}

// A folder renamed away by cchost rename that exists again: something
// started Claude with the old path.
function checkRenamed() {
  let back = [];
  try {
    back = require('./rename').reappeared();
  } catch {
    return null;
  }
  return back.map((r) => mk('Profiles', `"${r.from}" (renamed to "${r.to}")`, 'warn',
    `~/.claude-profiles/${r.from} exists again: something started Claude with the old path (an exported CLAUDE_CONFIG_DIR, alias or script)`, {
      safe: false,
      description: `Fix what uses the old path, then remove the leftover folder (check it holds nothing you need)`,
      cmd: `cchost remove ${r.from}`,
      apply: null,
    }));
}

function checkAgentSkills() {
  let st;
  try {
    st = require('./agent').skillStatus();
  } catch {
    return null;
  }
  if (!st.installed) return mk('Agent', 'cchost skills for AI agents', 'ok', 'not installed (optional): cchost skill install');
  if (st.current) return mk('Agent', 'cchost skills for AI agents', 'ok', 'installed and current');
  return mk('Agent', 'cchost skills for AI agents', 'warn', 'installed but older than this cchost', {
    safe: true,
    description: 'Update the cchost skills in ~/.claude/skills',
    cmd: 'cchost skill install',
    apply: async (write = stdoutWrite) => {
      for (const l of require('./agent').install({}, { dryRun: false })) write(`  ${l.label}: ${l.text}\n`);
    },
  });
}

function checkSearchIndex() {
  if (process.platform === 'win32') return null;
  const findLib = require('./find');
  const loose = [];
  for (const i of findLib.indexSummary()) {
    const dir = i.dir.replace(/^~/, os.homedir());
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      continue;
    }
    if ((st.mode & 0o077) !== 0) loose.push(dir);
    for (const n of fs.readdirSync(dir)) {
      try {
        if ((fs.statSync(path.join(dir, n)).mode & 0o077) !== 0) { loose.push(path.join(dir, n)); break; }
      } catch { /* gone */ }
    }
  }
  if (!loose.length) return null;
  return mk('Search', 'search index permissions', 'warn', `${loose.length} index folder(s) or file(s) are readable by other users`, {
    safe: true,
    description: 'Make the search index readable by you only (chmod 700 folders, 600 files)',
    cmd: 'chmod -R go-rwx ~/.claude-profiles/*/.cchost-index ~/.claude/.cchost-index',
    apply: async (write = stdoutWrite) => {
      for (const i of findLib.indexSummary()) {
        const dir = i.dir.replace(/^~/, os.homedir());
        if (!fs.existsSync(dir)) continue;
        fs.chmodSync(dir, 0o700);
        for (const n of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, n), 0o600);
        write(`  ${i.dir}: owner-only\n`);
      }
    },
  });
}

function checkSettingsFiles() {
  const files = settingsLib.knownFiles();
  const bad = [];
  for (const { file, label } of files) {
    const { data, error } = settingsLib.read(file);
    const why = error || settingsLib.problem(data);
    if (why) {
      bad.push(mk('Settings', label, 'error', `Claude is ignoring this whole file: ${why}`, {
        safe: false, description: 'Correct or remove that value; until then none of this file applies, permissions.deny included', cmd: null, apply: null,
      }));
    }
  }
  if (bad.length) return bad;
  return [mk('Settings', 'settings files', 'ok', files.length ? `${files.length} valid` : 'none yet')];
}

// cchost turns Claude's updater off only in sessions it starts itself.
function checkSelfUpdate() {
  const targets = settingsLib.selfUpdateTargets();
  if (!targets.length) return null;
  const on = targets.filter((t) => !t.off);
  if (!on.length) return mk('Environment', 'Claude self-update', 'ok', 'off in every settings file; cchost update claude updates once for all');
  const message = `on in ${on.map((t) => t.label).join(', ')}: sessions not started by cchost (cmux, plain claude, VS Code) run Claude's own updater against the same install`;
  if (!on.some((t) => !t.invalid && !t.outside)) {
    return mk('Environment', 'Claude self-update', 'warn', `${message}. cchost doesn't write there; set env.DISABLE_AUTOUPDATER="1" in it yourself`);
  }
  return mk('Environment', 'Claude self-update', 'warn', message, {
    safe: true,
    description: 'Set env.DISABLE_AUTOUPDATER="1" in those settings files (backed up first); cchost update claude still works',
    cmd: null,
    apply: async (write = stdoutWrite) => {
      for (const l of await require('./actions').ACTIONS['autoupdate-off']({}, { dryRun: false })) write(`  ${l.label}: ${l.text}\n`);
    },
  });
}

// From the update cache only: no network, no spawn.
function checkNewerClaude(current = lastKnownVersion()) {
  const c = updateLib.claudeAvailable(current);
  if (!c) return null;
  const n = updateLib.claudeNewer(c);
  return mk('Environment', 'newer Claude available', 'info', n.text, {
    safe: false, description: n.held ? 'Unpin, then update Claude Code' : 'Update Claude Code once for all profiles', cmd: n.cmd, apply: null,
  });
}

function readAccount(file) {
  const data = profiles.readJsonObject(file);
  return data && data.oauthAccount && typeof data.oauthAccount === 'object' ? data.oauthAccount : null;
}

function checkAccounts(platform = process.platform) {
  const out = [];
  const list = accountsLib.list();
  const mac = platform === 'darwin';
  let keychainOk = true;
  const seen = new Map();
  for (const a of list) {
    const label = `"${a.name}"`;
    if (process.platform !== 'win32') {
      let mode = null;
      try { mode = fs.statSync(a.claudeJson).mode & 0o777; } catch { /* missing */ }
      if (mode !== null && (mode & 0o077)) {
        out.push(mk('Accounts', `${label} .claude.json permissions`, 'warn', `readable by other users (mode ${mode.toString(8)}); it holds account details`, {
          safe: true,
          description: 'Make it readable by you only (chmod 600)',
          cmd: `chmod 600 ${a.claudeJson}`,
          apply: async (write = stdoutWrite) => {
            fs.chmodSync(a.claudeJson, 0o600);
            write(`  ${a.claudeJson} is now 600\n`);
          },
        }));
      }
    }
    if (a.endpoint) continue;
    const acct = readAccount(a.claudeJson);
    if (acct && acct.accountUuid) {
      const key = `${acct.accountUuid}|${acct.organizationUuid || ''}`;
      seen.set(key, [...(seen.get(key) || []), a.name]);
    }
    let stored = accountsLib.hasCredentialsFile(a.dir);
    if (!stored && mac && keychainOk) {
      const has = accountsLib.keychainHas(accountsLib.keychainService(a.dir, a.isDefault));
      if (has === null) keychainOk = false;
      stored = Boolean(has);
    }
    if (mac && !keychainOk) continue;
    if (acct && !stored) {
      out.push(mk('Accounts', `${label} login`, 'warn', 'has account details but no stored login: Claude will ask to log in again', {
        safe: false, description: 'Log in again', cmd: a.isDefault ? 'claude, then /login' : `cchost use ${a.name}, then /login`, apply: null,
      }));
    } else if (!acct && stored) {
      out.push(mk('Accounts', `${label} login`, 'warn', 'has a stored login but no account details in .claude.json', {
        safe: false, description: 'Start Claude once on it to refill them, or /logout there to drop the login', cmd: a.isDefault ? 'claude' : `cchost use ${a.name}`, apply: null,
      }));
    }
  }
  for (const names of seen.values()) {
    if (names.length < 2) continue;
    out.push(mk('Accounts', 'same account twice', 'warn',
      `${names.map((n) => `"${n}"`).join(' and ')} are logged in to the same account and org; refreshing one login can sign the other out`, {
        safe: false, description: 'Log one of them in to a different account, or remove the duplicate profile', cmd: null, apply: null,
      }));
  }
  if (mac && !keychainOk) {
    out.push(mk('Accounts', 'Keychain', 'info', 'could not read the Keychain; login checks skipped'));
  } else if (mac) {
    const known = new Set(list.map((a) => accountsLib.keychainService(a.dir, a.isDefault)));
    const orphans = (accountsLib.keychainServices() || []).filter((s) => !known.has(s));
    if (orphans.length) {
      out.push(mk('Accounts', 'other Claude logins', 'info',
        `${orphans.length === 1 ? '1 Keychain login matches' : `${orphans.length} Keychain logins match`} no cchost profile (maybe cmux, an IDE or a sandbox); left alone`));
    }
  }
  if (!out.some((r) => r.status !== 'info') && list.length) out.push(mk('Accounts', 'logins', 'ok', `${list.length} checked`));
  return out;
}

// Shared history across accounts: Claude Code asks before one account resumes
// a conversation another owns ("This session belongs to another account").
function checkSharedHistoryOwners() {
  const ownerLib = require('./owner');
  const share = require('./share');
  const alias = profiles.getAlias();
  const sharing = new Set([alias || 'default']);
  for (const p of profiles.listProfiles()) {
    if (!p.alias && share.resourceState(p.dir, 'projects') === 'shared') sharing.add(p.name);
  }
  const uuids = new Set(ownerLib.signedIn().filter((a) => sharing.has(a.name) && a.uuid).map((a) => a.uuid));
  if (uuids.size < 2) return null;
  return mk('Profiles', 'conversation owners', 'ok',
    `history is shared across ${uuids.size} accounts; Claude Code asks before one account resumes another's conversation, so cchost open uses the owner's profile`);
}

function runChecks() {
  const results = [
    checkNodeVersion(),
    checkClaudeOnPath(),
    checkClaudeVersion(),
    checkClaudeInstall(),
    checkConflictingEnv(),
    checkSelfUpdate(),
    checkNewerClaude(),
    checkCcShadow(),
    ...checkSettingsFiles(),
    ...checkAccounts(),
    checkProfilesDirWritable(),
  ];
  results.push(checkLegacyPool());
  results.push(checkLegacyProjectFolders());
  results.push(checkDamagedSessionFilenames());
  for (const prof of profiles.listProfiles()) {
    if (prof.alias) continue;
    results.push(checkProfileClaudeJson(prof));
    results.push(...checkProfileLinks(prof));
  }
  results.push(...checkRenamed());
  results.push(
    checkAlias(),
    checkMcpDrift(),
    checkPoolPermissions(),
    checkSearchIndex(),
    checkSharedHistoryOwners(),
    checkAgentSkills(),
    checkMacKeychain(),
    checkOneDrive(),
    checkWindowsAppsCc(),
    checkStaleBinCc(),
    checkCygpath(),
    checkSpawnClaude(),
  );
  return results.filter(Boolean);
}

const ICONS = { ok: ['✓', 32], warn: ['⚠', 33], error: ['✗', 31], info: ['i', 36] };

function colorIcon(status) {
  const [icon, code] = ICONS[status] || ICONS.info;
  return color.colorEnabled(process.stdout) ? `\x1b[${code}m${icon}\x1b[39m` : icon;
}

function orderedGroups(results) {
  const seen = [...new Set(results.map((r) => r.group))];
  return [...GROUP_ORDER.filter((g) => seen.includes(g)), ...seen.filter((g) => !GROUP_ORDER.includes(g))];
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function summaryLine(results) {
  const n = (s) => results.filter((r) => r.status === s).length;
  const parts = [plural(n('ok'), 'check') + ' OK'];
  if (n('warn')) parts.push(plural(n('warn'), 'warning'));
  if (n('error')) parts.push(plural(n('error'), 'error'));
  if (n('info')) parts.push(plural(n('info'), 'note'));
  return parts.join(', ');
}

// Default: only what needs a look, then a summary. verbose: every check.
function formatText(results, { verbose = false } = {}) {
  const shown = verbose ? results : results.filter((r) => r.status !== 'ok');
  const lines = [];
  for (const g of orderedGroups(shown)) {
    lines.push(g);
    for (const r of shown.filter((x) => x.group === g)) {
      lines.push(`  ${colorIcon(r.status)}  ${r.name}: ${r.message}`);
      if (r.status !== 'ok' && r.fix) {
        if (r.fix.cmd) {
          lines.push(`       → Run: ${r.fix.cmd}`);
        } else if (r.fix.apply) {
          lines.push(`       → Run: ${r.fix.safe ? 'cchost doctor --fix' : 'cchost doctor --fix --force'}`);
        }
      }
    }
    lines.push('');
  }
  lines.push(summaryLine(results));
  return `${lines.join('\n')}\n`;
}

function serializeFix(fix) {
  if (!fix) return null;
  return { safe: fix.safe, description: fix.description || null, cmd: fix.cmd || null };
}

function formatJson(results) {
  const counts = { ok: 0, warn: 0, error: 0, info: 0 };
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;
  return JSON.stringify({
    summary: counts,
    checks: results.map(r => ({
      group: r.group, name: r.name, status: r.status, message: r.message,
      fix: serializeFix(r.fix),
    })),
  }, null, 2);
}

// Runs each fix under the state lock. A failing fix doesn't stop the rest; it
// is reported (writeError) and returned in `failed`. A stale-preview conflict
// (ECONFLICT) stops everything and propagates, so the web view answers 409.
async function applyFixes(results, force, promptFn, write = stdoutWrite, writeError = write) {
  const toFix = results.filter(r => r.fix && r.fix.apply && (r.fix.safe || force));
  const failed = [];
  if (toFix.length === 0) {
    write('Nothing auto-fixable found.\n');
    return { applied: 0, failed };
  }
  let applied = 0;
  for (const r of toFix) {
    if (r.fix.safe) {
      write(`Fixing: ${r.name}\n`);
    } else {
      const ans = await promptFn(`Fix "${r.name}" — ${r.fix.description || r.name}? [y/N]: `);
      if (ans.trim().toLowerCase() !== 'y') {
        write('  Skipped.\n');
        continue;
      }
    }
    try {
      await lock.withStateLockAsync(() => r.fix.apply(write));
      applied += 1;
    } catch (err) {
      if (err && err.code === 'ECONFLICT') throw err;
      const message = err && err.message ? err.message : String(err);
      failed.push({ name: r.name, message });
      writeError(`  Could not fix ${r.name}: ${message}\n`);
    }
  }
  return { applied, failed };
}

function failureSummary(failed) {
  return `\n${failed.length} fix${failed.length === 1 ? '' : 'es'} failed:\n${failed.map((f) => `  ${f.name}: ${f.message}\n`).join('')}`;
}

function exitCode(results) {
  if (results.some(r => r.status === 'error')) return 2;
  if (results.some(r => r.status === 'warn')) return 1;
  return 0;
}

async function runDoctor({ fix, force, json, verbose, prompt: promptFn }) {
  // Through module.exports so tests can stub the checks.
  const check = () => module.exports.runChecks();
  let results = check();
  // A failed fix makes the run fail even if the re-check looks clean.
  const withFailures = (code, failed) => (failed.length ? Math.max(code, 1) : code);

  if (json && fix) {
    // Fix progress must not corrupt the JSON document: send it (and any
    // prompts) to stderr, then emit one report of the post-fix state.
    const stderrWrite = (text) => process.stderr.write(text);
    const promptOnStderr = (question) => promptFn(question, process.stderr);
    const { applied, failed } = await applyFixes(results, force, promptOnStderr, stderrWrite);
    if (applied > 0) results = check();
    if (failed.length) stderrWrite(failureSummary(failed));
    process.stdout.write(formatJson(results) + '\n');
    return withFailures(exitCode(results), failed);
  }

  if (json) {
    process.stdout.write(formatJson(results) + '\n');
    return exitCode(results);
  }

  process.stdout.write(formatText(results, { verbose }));

  let failed = [];
  if (fix) {
    process.stdout.write('Applying fixes...\n');
    const r = await applyFixes(results, force, promptFn);
    failed = r.failed;
    if (r.applied > 0) {
      results = check();
      process.stdout.write('\nAfter fixes:\n' + formatText(results, { verbose }));
    }
    if (failed.length) process.stdout.write(failureSummary(failed));
  } else if (results.some((r) => r.status === 'warn' || r.status === 'error')) {
    if (results.some((r) => r.fix && r.fix.apply && r.fix.safe)) process.stdout.write('Run: cchost doctor --fix\n');
    else if (results.some((r) => r.fix && r.fix.apply && !r.fix.safe)) process.stdout.write('Run: cchost doctor --fix --force\n');
  }

  return withFailures(exitCode(results), failed);
}

module.exports = {
  runChecks, runDoctor, applyFixes, formatText, summaryLine, exitCode, checkNodeVersion, checkSharedHistoryOwners,
  checkCcShadow, checkMacKeychain, checkRenamed, checkSettingsFiles, checkSelfUpdate, checkNewerClaude, checkAccounts,
};
