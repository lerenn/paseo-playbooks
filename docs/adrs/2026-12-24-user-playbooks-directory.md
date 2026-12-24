# User playbooks directory

**Status.** Accepted.

**Context.** Playbook definitions live in the repository (`.paseo/plugins/playbooks/`). Trying a change or keeping a
private playbook means committing it, and a worktree of the project sees only the definitions of its own checkout.
Some definitions are personal to the user and should apply to every worktree of a project without a commit.

**Decision.** Add a configurable user playbooks directory, outside Git, read for both the Project Playbooks Manager
and ordinary sessions, and merged with the repository definitions.

1. **Config.** `user_playbooks: { enabled, dir }` in the plugin's `config.yaml`. Enabled by default; `dir`
   defaults to `$PASEO_HOME/plugins/playbooks` (`~/.paseo/plugins/playbooks`), accepts an absolute path or `~`.
   A malformed value falls back to the default. An absent directory changes nothing.
2. **Layout and project scoping.** `<dir>/<project>/<playbook>.yaml`, with the same folder layout as a repository
   (`roles/`, `defaults/`, `scripts/`). `<project>` is the Paseo project name (`projectDisplayName`, else the
   project root directory name); the project id is accepted as the folder name too. Only the matching project's
   folder is read (project name first, then project id); an unknown project reads nothing.
3. **Merging.** In `loadPlaybooks`, a user playbook has the bare id and repository `user`. A user definition with the
   same id as a definition of the project's `default` repository replaces it and records `overrides`; the user
   definition wins (local override). Profiles and the `@global` library keep their qualified ids. User folders are
   self-contained for roles, defaults and scripts.
4. **Both read paths.** Because the merge happens in the loader, the shared checkout path
   (`loadPlaybooks(agent.cwd, ...)`), worktrees and the manager path (`verifiedProjectPlaybooks` through
   `readAtRef`) all read the user directory. `LoadOptions.projectName` lets callers pass the project name; the
   runtime fills it from the workspace or the project root.
5. **Reporting.** `PlaybookEntry.repo` is `user` and the panel shows it. `validate_playbooks` reports
   `source: "user"` (alongside `origin`, `workspace`, `global`) and `overrides` when a repository definition was
   replaced. Run definitions gain `source: "user"` (no ref or SHA) and a note says the definition came from the
   user playbooks directory. The warden does not flag a user definition as stale against origin.

**Consequences.** A user edit applies to new runs of every worktree without a commit; already pinned runs keep their
definition until refreshed. A user definition can shadow a repository playbook, so `validate_playbooks` names the
override and its source. The user directory is outside Git: it is not shared between machines and is not versioned.
