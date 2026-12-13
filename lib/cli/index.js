'use strict';

// Entry point: reads the command and hands it to its module.

const color = require('../color');
const commands = require('./commands');
const { printHelp } = require('./help');
const { io } = require('./term');

// Bare `cchost`: who you are and the few commands used every day. The full
// reference is `cchost --help`.
function printHome() {
  const profiles = require('../profiles');
  const pinsLib = require('../pins');
  const paths = require('../paths');
  const { renderBanner } = require('../banner');
  const w = (t = '') => process.stdout.write(`${t}\n`);
  const label = (t) => color.stdout.dim(t.padEnd(10));
  process.stdout.write(renderBanner().replace(/\n\n$/, '\n'));
  w();
  let names = [];
  try {
    names = profiles.listProfiles().map((p) => p.name);
  } catch { /* unreadable profiles dir: still show the commands */ }
  w(`  ${label('Profiles')}${names.length ? names.join('  ') : `none yet — ${color.stdout.bold('cchost add <name>')}`}`);
  try {
    const hit = pinsLib.resolve();
    if (hit && hit.kind === 'pin') w(`  ${label('Here')}${paths.shortPath(hit.dir)} → ${color.stdout.bold(hit.profile)}`);
    else if (names.length && !pinsLib.isRootLike(process.cwd())) w(`  ${label('Here')}${color.stdout.dim(`not pinned · cchost go asks which account and can pin it`)}`);
  } catch { /* no pin info */ }
  w();
  const rows = [
    ['Start', 'cchost use <profile>', 'cchost go'],
    ['Find', 'cchost find <words>', 'cchost open <id>'],
    ['Manage', 'cchost ui', 'cchost status'],
    ['Help', 'cchost --help', 'cchost help <command>'],
  ];
  for (const [k, a, b] of rows) w(`  ${label(k)}${a.padEnd(24)}${b}`);
  w();
  w(`  ${color.stdout.dim('Docs: github.com/allenhack638/cchost')}`);
  return 0;
}

async function run(argv) {
  const [action, ...rest] = argv;
  if (!action) return printHome();
  if (action === '--help' || action === '-h') {
    printHelp();
    return 0;
  }
  if (action === '--version' || action === '-v') {
    const { version } = require('../../package.json');
    process.stdout.write(version + '\n');
    return 0;
  }
  const cmd = commands.find(action);
  if (!cmd) {
    process.stderr.write(color.stderr.red(`Unknown command: ${action}`) + '\n\n');
    printHelp();
    return 2;
  }
  return await require(cmd.module)[cmd.fn](rest);
}

module.exports = { run, io };
