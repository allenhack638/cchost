#!/usr/bin/env node
'use strict';

// TAB completion: answered first, with nothing else loaded, checked or written.
if (process.argv[2] === '__complete') {
  process.exitCode = require('../lib/cli/complete').main(process.argv.slice(3));
  return;
}

const { run } = require('../lib/cli');
const { maybeForward } = require('../lib/ccforward');
const update = require('../lib/update');
const color = require('../lib/color');

function showUpdateNotice(args) {
  if (update.disabled() || !process.stderr.isTTY) return;
  if (args.includes('--json') || ['-v', '--version', 'ui'].includes(args[0])) return;
  const claude = update.readCache().claudeLatest ? require('../lib/spawn').lastKnownVersion() : null;
  const msg = update.notice(undefined, claude);
  if (msg) process.stderr.write('\n' + color.stderr.yellow(msg) + '\n');
}

const QUIET = ['-v', '--version', 'ui', 'use', 'agent', 'skill', 'skills', 'help', '-h', '--help'];

// Once, on a terminal, point people at the agent skills.
function showSkillHint(args) {
  if (!process.stderr.isTTY || args.includes('--json') || QUIET.includes(args[0]) || !args[0]) return;
  try {
    const profiles = require('../lib/profiles');
    const reg = profiles.readRegistry();
    if (reg.skillHintShown) return;
    if (!require('../lib/agent').skillStatus().installed) {
      process.stderr.write(`\n${color.stderr.dim('Tip: let your AI agent set up and manage cchost: cchost skill install')}\n`);
    }
    profiles.setRegistryKey('skillHintShown', true);
  } catch { /* hints never break a command */ }
}

(async () => {
  try {
    const args = process.argv.slice(2);
    // Invoked as `cc` for a compile (`cc -c foo.c`)? Run the real compiler.
    const forwarded = maybeForward(args);
    if (forwarded !== null) process.exit(forwarded);
    update.checkInBackground();
    const code = await run(args);
    showUpdateNotice(args);
    showSkillHint(args);
    process.exit(typeof code === 'number' ? code : 0);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    process.stderr.write(message + '\n');
    const code = err && Number.isInteger(err.exitCode) ? err.exitCode : 1;
    process.exit(code);
  }
})();
