'use strict';

// `cchost rename <old> <new>`. Undo is renaming it back, so no confirmation.

const errors = require('../errors');
const renameLib = require('../rename');
const { parseArgs, printLines, linesOk } = require('./term');

const USAGE = 'Usage: cchost rename <old> <new> [--dry-run] [--json]';

async function cmdRename(rest) {
  const { flags, positional } = parseArgs(rest, 'rename');
  if (positional.length !== 2) throw errors.usage(USAGE);
  const [from, to] = positional;
  const json = flags.has('--json');
  const dryRun = flags.has('--dry-run');
  try {
    const lines = dryRun ? await renameLib.preview(from, to) : await renameLib.apply(from, to);
    const ok = linesOk(lines);
    if (json) process.stdout.write(`${JSON.stringify({ ok, dryRun, lines }, null, 2)}\n`);
    else {
      if (dryRun) process.stdout.write('Dry run — nothing will be changed.\n');
      printLines(lines);
    }
    return ok ? 0 : 1;
  } catch (err) {
    const code = err.exitCode || (err.status === 400 ? 2 : 1);
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, dryRun, error: err.message })}\n`);
      return code;
    }
    throw Object.assign(err, { exitCode: code });
  }
}

module.exports = { cmdRename };
