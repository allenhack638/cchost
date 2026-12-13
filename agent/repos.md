# Folders, skills and plugins

`cchost repos` lists every folder Claude Code has been used in, by any
profile. `cchost repo` shows which skills and plugins Claude loads in one
folder, and from which settings file each value comes. Both only read.

## See them

```
cchost repos --json                          # every folder: kind, profiles, last used, overrides
cchost repo <path> --json                    # one folder, as the profile that used it last
cchost repo <path> --profile=<name> --json   # as another profile
```

Kinds: `repo`, `worktree` (listed under its main checkout), `folder`, `temp`,
`missing`, and `home`. Home is read-only: its `.claude/settings.local.json`
is the person's user settings for every folder.

## Reading the result

- Skills are keyed by **folder name** (`key`); `label` is the name Claude
  shows. Each one has `values.user`, `values.project` (the team's committed
  `.claude/settings.json`), `values.local` (`.claude/settings.local.json`),
  and `effective`: local beats project beats user.
- Plugin skills (`scope: "plugin"`) follow their plugin's switch and are
  `locked`; only the whole plugin can be turned off.
- `files.local.error` means Claude ignores that whole file, its permission
  rules included. Tell the person; do not edit it yourself.
- A worktree without its own `.claude` folder uses its main checkout's files.
