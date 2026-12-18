'use strict';

// Which account owns a conversation. Claude Code (about 2.1.325 and later)
// writes {"type":"session-owner","accountUuid":...} lines into each
// transcript and, when another account resumes it, asks before going on:
// "This session belongs to another account" (exit, change login, or copy it
// to the current account from the last compaction). History is shared across
// profiles, so cchost uses the owner to open a conversation in the profile
// signed in to that account. Older transcripts have no owner and open anywhere.

const fs = require('fs');

const accounts = require('./accounts');
const profiles = require('./profiles');

const TAIL_BYTES = 1 << 20;
const HEAD_BYTES = 1 << 16;

function chunk(fd, start, length) {
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, start);
  return buf.toString('utf8', 0, n);
}

function lastOwner(text) {
  let found = null;
  for (const line of text.split('\n')) {
    if (!line.includes('"session-owner"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === 'session-owner' && typeof e.accountUuid === 'string') found = e.accountUuid;
    } catch { /* a line cut by the chunk edge */ }
  }
  return found;
}

// accountUuid of the newest owner line, or null (no file, or no owner yet).
// Reads the end of the file, then the start: owner lines repeat throughout a
// live conversation, and a copied one has its owner on the first line.
function ownerOf(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const tailStart = Math.max(0, size - TAIL_BYTES);
    return lastOwner(chunk(fd, tailStart, size - tailStart))
      || (tailStart > 0 ? lastOwner(chunk(fd, 0, Math.min(HEAD_BYTES, size))) : null);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// accountUuid each profile is signed in to. The existing account appears
// under its alias, or with name null before it has one (it can't be launched
// by name until then).
function signedIn() {
  const alias = profiles.getAlias();
  return accounts.list().map((a) => {
    const j = readJson(a.claudeJson);
    const uuid = j && j.oauthAccount && j.oauthAccount.accountUuid;
    return { name: a.isDefault && !alias ? null : a.name, isDefault: Boolean(a.isDefault), uuid: typeof uuid === 'string' ? uuid : null };
  });
}

// Owner of `file` and the launchable profiles signed in to it that can see
// the file (`canSee(name)`; a profile with private history may not).
// `owner` null = no owner recorded.
function lookup(file, list = signedIn(), canSee = () => true) {
  const owner = ownerOf(file);
  if (!owner) return { owner: null, profiles: [], unnamed: false };
  const mine = list.filter((p) => p.uuid === owner);
  return {
    owner,
    profiles: mine.filter((p) => p.name && canSee(p.name)).map((p) => p.name),
    unnamed: mine.some((p) => p.isDefault && !p.name),
  };
}

// Would `profile` resuming this conversation hit Claude's ownership prompt?
// Explains what will happen, or returns null when it won't. `keep(name)` is
// the command that resumes it under the owner's profile instead.
function mismatchNote(info, profile, keep, list = signedIn()) {
  if (!info || !info.owner) return null;
  const mine = list.find((p) => p.name === profile);
  if (mine && mine.uuid === info.owner) return null;
  const ownerName = info.profiles[0];
  const who = ownerName ? `the account of '${ownerName}'`
    : info.unnamed ? 'your existing account (name it to open it there: cchost add <name> --existing)'
      : 'an account no profile here that can open it is signed in to';
  return `this conversation belongs to ${who}. Claude Code will ask before '${profile}' resumes it: `
    + `"Copy … and continue" makes a copy owned by '${profile}' that starts from the last compaction; `
    + `the original stays with its account.${ownerName ? ` To keep it as it is: ${keep(ownerName)}` : ''}`;
}

module.exports = { ownerOf, signedIn, lookup, mismatchNote };
