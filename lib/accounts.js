'use strict';

// Where each subscription login lives, read-only. macOS: Claude keeps the
// tokens in a Keychain item named after the config dir; only its attributes
// are read here (no -w, no -g), so there is no prompt and no secret.
// Elsewhere: <configDir>/.credentials.json.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const profiles = require('./profiles');
const envLib = require('./env');

const SERVICE = 'Claude Code-credentials';
const TIMEOUT_MS = 5000;

function keychainService(configDir, isDefault = false) {
  if (isDefault) return SERVICE;
  return `${SERVICE}-${crypto.createHash('sha256').update(configDir).digest('hex').slice(0, 8)}`;
}

// The default account (if found) and every profile, endpoint ones included.
function list() {
  const out = [];
  if (fs.existsSync(profiles.defaultClaudeJson()) || fs.existsSync(profiles.defaultClaudeDir())) {
    out.push({ name: profiles.getAlias() || 'default', dir: profiles.defaultClaudeDir(), claudeJson: profiles.defaultClaudeJson(), isDefault: true, endpoint: false });
  }
  for (const p of profiles.listProfiles()) {
    if (p.alias) continue;
    out.push({ name: p.name, dir: p.dir, claudeJson: p.claudeJson, isDefault: false, endpoint: envLib.hasEnvConfig(p.dir) });
  }
  return out;
}

function security(args) {
  const res = spawnSync('security', args, { encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  if (res.error) return null;
  return res;
}

// true / false, or null when the Keychain can't be asked.
function keychainHas(service) {
  const res = security(['find-generic-password', '-s', service]);
  if (!res) return null;
  if (res.status === 0) return true;
  return res.status === 44 ? false : null;
}

// Every Claude Code login service in the Keychain, or null.
function keychainServices() {
  const res = security(['dump-keychain']);
  if (!res || res.status !== 0) return null;
  const out = new Set();
  const re = /"svce"<blob>="(Claude Code-credentials(?:-[0-9a-f]{8})?)"/g;
  let m;
  while ((m = re.exec(res.stdout))) out.add(m[1]);
  return [...out];
}

const hasCredentialsFile = (dir) => fs.existsSync(path.join(dir, '.credentials.json'));

module.exports = { keychainService, list, keychainHas, keychainServices, hasCredentialsFile };
