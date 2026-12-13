import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';

// No test may reach the real Keychain: lib/keychain.js runs the fake
// `security` named by CCHOST_SECURITY_BIN (it never looks on PATH, but the
// fake goes first there too).
// It knows the services listed in $CCHOST_TEST_KEYCHAIN (one per line) and
// logs every call to $CCHOST_TEST_KEYCHAIN_LOG.
if (process.platform !== 'win32') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-fake-security-'));
  fs.writeFileSync(path.join(dir, 'security'), `#!/bin/sh
[ -n "$CCHOST_TEST_KEYCHAIN_LOG" ] && echo "$*" >> "$CCHOST_TEST_KEYCHAIN_LOG"
f="$CCHOST_TEST_KEYCHAIN"
if [ "$1" = dump-keychain ]; then
  [ -f "$f" ] && while IFS= read -r s; do printf '    "svce"<blob>="%s"\\n' "$s"; done < "$f"
  exit 0
fi
if [ "$1" = find-generic-password ] && [ "$2" = -s ] && [ -f "$f" ] && grep -qxF -- "$3" "$f"; then
  printf 'class: "genp"\\n'
  exit 0
fi
echo 'security: The specified item could not be found in the keychain.' >&2
exit 44
`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
  process.env.CCHOST_SECURITY_BIN = path.join(dir, 'security');
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
}

// No test reads the machine's managed settings: point them at nothing.
process.env.CCHOST_MANAGED_SETTINGS = path.join(os.tmpdir(), 'cc-no-managed-settings', 'managed-settings.json');
