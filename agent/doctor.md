# Health and fixes

```
cchost doctor --json                 # all checks; status ok | warn | error | info
cchost doctor --fix --dry-run --json # which safe fixes would run
cchost doctor --fix --json           # apply the safe fixes
```

Doctor exits 0 (ok), 1 (warnings) or 2 (errors); `info` never fails it.
Explain warnings in plain words; each comes with a `fix` and often a `cmd`.
Text output lists only problems; `--verbose` lists every check.

Some fixes need confirmation (`--force`, e.g. resetting a corrupt
`.claude.json`). Do not use `--force` without asking.

## Common situations

| Symptom | What to do |
|---|---|
| Profile not logged in | Person runs `! cchost use <p>`, then `/login` |
| Custom endpoint "has no token" | Person runs `! cchost token <p>` |
| MCP server missing in a profile | `cchost mcp list`, then `cchost agent mcp` |
| A resource is "missing" or "broken" | `cchost doctor --fix` relinks it |
| `claude` not found, or "Claude Code install" error | `cchost doctor --fix`, or `cchost update claude` (ask first) |
| Claude Code update available | `cchost update claude` (ask first); "pinned at X" means the person held it there: `--unpin` only if they ask |
| A Claude Code update broke something | `cchost update claude --rollback --dry-run`, then without `--dry-run` (ask first) |
| "Claude self-update" warning | `cchost doctor --fix` sets `env.DISABLE_AUTOUPDATER="1"` (ask first) |
| "Claude is ignoring this whole file" | Show the person the bad value; they fix it by hand |
| Accounts warnings | Explain; never delete Keychain items |
| cchost update available | `npm install -g cchost@latest` (ask first) |
| Skills outdated | `cchost skill install` |

The web view (`cchost ui`) shows the same checks with Fix buttons.
