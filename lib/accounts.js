'use strict';

// Where each subscription login lives, read-only. macOS: Claude keeps the
// tokens in a Keychain item named after the config dir; only its attributes
// are read here (no -w, no -g), so there is no prompt and no secret.
// Elsewhere: <configDir>/.credentials.json.

const fs = require('fs');
const path = require('path');

const profiles = require('./profiles');
const envLib = require('./env');
const keychain = require('./keychain');

const keychainService = keychain.serviceFor;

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

// true / false, or null when the Keychain can't be asked.
const keychainHas = (service) => keychain.findSync(service);

// Every Claude Code login service in the Keychain, or null.
function keychainServices() {
  const all = keychain.listServicesSync();
  return all && all.filter((s) => /^Claude Code-credentials(?:-[0-9a-f]{8})?$/.test(s));
}

const hasCredentialsFile = (dir) => fs.existsSync(path.join(dir, '.credentials.json'));

module.exports = { keychainService, list, keychainHas, keychainServices, hasCredentialsFile };
