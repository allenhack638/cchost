'use strict';

// `cchost login move|swap`: only from a terminal, after a typed confirmation
// (or --yes when an agent already asked the person).

const errors = require('../errors');
const loginLib = require('../login');
const { parseArgs, printLines, linesOk, prompt } = require('./term');

const LOGIN_USAGE = `Usage:
  cchost login move <from> <to> [--force] [--yes] [--dry-run] [--json]
  cchost login swap <a> <b> [--yes] [--dry-run] [--json]`;

function out(lines, { json, dryRun }) {
  const ok = linesOk(lines);
  if (json) process.stdout.write(`${JSON.stringify({ ok, dryRun, lines }, null, 2)}\n`);
  else {
    if (dryRun) process.stdout.write('Dry run — nothing will be changed.\n');
    printLines(lines);
  }
  return ok ? 0 : 1;
}

async function confirm(op, a, b, { yes, json }) {
  if (yes) return;
  if (!process.stdin.isTTY) throw errors.usage(`Moving a login needs confirmation. Ask the person, then re-run with --yes. Preview: cchost login ${op} ${a} ${b} --dry-run`);
  const word = op === 'move' ? b : 'swap';
  const answer = await prompt(`Type "${word}" to ${op === 'move' ? `move the login of ${a} to ${b}` : `swap the logins of ${a} and ${b}`}: `, json ? process.stderr : process.stdout);
  if (answer.trim() !== word) throw errors.refused('Cancelled; nothing was changed.');
}

async function cmdLogin(rest) {
  const [sub, ...args] = rest;
  if (!sub || sub === 'help' || sub === '--help') {
    process.stdout.write(`${LOGIN_USAGE}\n`);
    return sub ? 0 : 2;
  }
  if (sub !== 'move' && sub !== 'swap') throw errors.usage(`Unknown login command "${sub}".\n${LOGIN_USAGE}`);
  const { flags, positional } = sub === 'move' ? parseArgs(args, 'login move') : parseArgs(args, 'login swap');
  if (positional.length !== 2) throw errors.usage(LOGIN_USAGE);
  const [a, b] = positional;
  const json = flags.has('--json');
  const dryRun = flags.has('--dry-run');
  const force = flags.has('--force');
  try {
    if (dryRun) return out(await loginLib.preview(sub, [a, b], { force }), { json, dryRun });
    // Refuse early, before asking, when it can't work.
    const pre = await loginLib.preview(sub, [a, b], { force });
    if (!linesOk(pre)) return out(pre, { json, dryRun: false });
    await confirm(sub, a, b, { yes: flags.has('--yes'), json });
    return out(await loginLib.apply(sub, [a, b], { force }), { json, dryRun });
  } catch (err) {
    const code = err.exitCode || (err.status === 400 ? 2 : 1);
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, dryRun, error: err.message })}\n`);
      return code;
    }
    throw Object.assign(err, { exitCode: code });
  }
}

module.exports = { cmdLogin, LOGIN_USAGE };
