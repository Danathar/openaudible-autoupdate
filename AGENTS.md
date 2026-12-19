# AGENTS.md

Authoritative instructions for every AI coding agent working in this repo
(Claude Code, GitHub Copilot, Cursor, Codex, others). Tool-specific files
([CLAUDE.md](CLAUDE.md), [.github/copilot-instructions.md](.github/copilot-instructions.md),
[.cursor/rules/openaudible-autoupdate.mdc](.cursor/rules/openaudible-autoupdate.mdc))
only point here; if they disagree with this file, this file wins.

## What this repo is

One Bash script, `openaudible-autoupdate.sh`, plus two systemd **user** units.
OpenAudible ships standalone installers with no package repository, so the
script keeps an existing **rpm** install current:

1. `rpm -q --qf '%{VERSION}' "$PKG_NAME"` gives the installed version
   (not installed via rpm -> log and exit 0).
2. `curl` fetches the manifest at `VERSION_URL`
   (`https://openaudible.org/downloads/swt_version.json`) with
   `--proto =https --proto-redir =https`; `jq` reads
   `.version`, `.download_dir`, `.platforms[$PLATFORM_KEY].file` and
   `.platforms[$PLATFORM_KEY].sha256`.
   Before any of these is used the manifest must be a JSON object, and each
   value must be a string of the right shape: version `^[0-9A-Za-z._+~]+$`,
   file a plain `*.rpm` name (no `/`, no leading `.`), sha256 64 lowercase
   hex characters, `download_dir` an `https://` URL. Otherwise it logs
   "Invalid version manifest..." and exits 1.
3. If the manifest version differs from the installed one (string
   inequality, not a semver comparison), it downloads
   `${download_dir}${file}` (`--proto =https --proto-redir =https`) into a
   `mktemp -d` directory, compares `sha256sum` against the manifest, checks
   `rpm -qp --qf '%{NAME} %{VERSION}'` equals `$PKG_NAME $version`, and only
   then runs `sudo dnf install -y <rpm>`.
4. After dnf exits 0 it re-reads `rpm -q`; if the installed version is not
   the manifest's, it logs that the install did not take effect and exits 1.
5. Logs to stdout and `systemd-cat`; `notify-send` after a confirmed upgrade.

Licence: GPL-3.0-only (see `LICENSE`). Default branch: `main`.

## Files

| Path | Purpose |
|---|---|
| `openaudible-autoupdate.sh` | The updater |
| `systemd/openaudible-autoupdate.service` | `Type=oneshot`, `ExecStart=%h/bin/openaudible-autoupdate.sh` |
| `systemd/openaudible-autoupdate.timer` | `OnCalendar=daily`, `RandomizedDelaySec=30m`, `Persistent=true` |
| `README.md` | User docs, install, distrobox/Aurora usage |
| `tests/unit/` | bats unit tests (`openaudible-autoupdate.bats`, stubs in `helpers.bash`) |
| `tests/e2e/` | Container end-to-end test: `run.sh` (host side), `in-container.sh` |
| `.shellcheckrc`, `.coverage-thresholds.json` | Lint config; coverage floor |
| `scripts/coverage-gate.mjs` | Coverage gate used by `.github/workflows/coverage-gate.yml` |
| `.github/workflows/ci.yml` | CI. Seven required checks (ruleset 24826574, see `docs/branch-protection.md`): `Lint (shellcheck)`, `Unit tests (ubuntu bash)`, `Unit tests (fedora container)`, `E2E (fedora container)` (these four from `ci.yml`), `Coverage gate` (`coverage-gate.yml`), `policy-check` (`policy-check.yml`) and `agent-tooling` (`agent-tooling.yml`) |

## Hard rules

- **NEVER run `openaudible-autoupdate.sh` for real on a host or dev machine.**
  The success path runs `sudo dnf install -y` and changes the system. Run it
  only with stubbed commands on a private `PATH` (`tests/unit` stubs `rpm`,
  `curl`, `sudo`, `dnf`, `notify-send` and `systemd-cat`; `sha256sum`, `jq`
  and `awk` stay real) or inside a throwaway container
  (`bash tests/e2e/run.sh`). Never run `tests/e2e/in-container.sh` directly:
  it installs as root and is meant only to run inside the container. Never use `/tmp` for scratch work in this owner's
  environment; use `/var/tmp/<name>-*`.
- **The checksum check must stay between download and install.** Never
  reorder, skip, soften, or make non-fatal the `sha256sum` comparison. Never
  add `--nogpgcheck`, `--no-gpgchecks`, `-k`/`--insecure` on `curl`, or
  any other verification bypass without explicit owner approval. Keep
  `set -euo pipefail`.
- Do not widen what the script is allowed to install: it installs only the
  file named by the manifest for `PLATFORM_KEY`, from `download_dir`.
- Never commit secrets or tokens. Do not `git commit -s`; use Conventional
  Commits (`fix:`, `feat:`, `docs:`, `test:`, `ci:`, `chore:`).
- Every `gh` command passes `--repo Danathar/openaudible-autoupdate`.
- Do not edit repo settings, labels or rulesets; do not merge your own PRs.
- Disclose any change beyond what was asked in the PR description.

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `VERSION_URL` | `https://openaudible.org/downloads/swt_version.json` | Manifest URL |
| `PKG_NAME` | `OpenAudible` | rpm package to check/upgrade |
| `PLATFORM_KEY` | `linux_x86_64_rpm` | Key under `.platforms` |

Required commands (checked up front, exit 1 if missing): `curl jq rpm sudo
dnf sha256sum awk`. Optional: `systemd-cat`, `notify-send`.

## Deployment context

- Installed by copying the script to `~/bin/` and the two units to
  `~/.config/systemd/user/`; used with `systemctl --user` and
  `journalctl --user -u openaudible-autoupdate.service`.
- The author runs [Aurora](https://getaurora.dev/) (bootc, partly immutable),
  so OpenAudible usually lives in a distrobox/toolbox container. The timer
  still runs on the host and the unit's `ExecStart` is overridden (drop-in)
  to `distrobox enter <container> -- %h/bin/openaudible-autoupdate.sh`. The
  script itself has no distrobox logic; keep it that way.
- Notes in README must stay true to the script (e.g. do not claim semver
  comparison).

## Testing

```bash
shellcheck openaudible-autoupdate.sh tests/e2e/*.sh tests/unit/*.bash tests/unit/*.bats   # lint, config in .shellcheckrc
bats tests/unit                  # unit tests, stub commands only
bash tests/e2e/run.sh            # needs podman or docker; see below
```

`tests/e2e/run.sh` builds dummy OpenAudible rpms in a throwaway Fedora
container, serves a manifest locally and runs the script there, including a
real `dnf install` inside that container only. Run it when you touch the
download, checksum or install path. Line coverage is gated by
`.github/workflows/coverage-gate.yml` (floor in `.coverage-thresholds.json`;
the README Testing section has the kcov command). CI runs the same checks: see the jobs in
`.github/workflows/ci.yml`. CI lints every tracked shell file with
`git ls-files -z '*.sh' '*.bash' '*.bats' | xargs -0 shellcheck`; the Claude Bash
guard refuses shellcheck behind `xargs` (it cannot see the files xargs hands it),
so agents name the files as above and add any new shell file to that list. Add or update a bats test for every behaviour
change.

## Agent tooling in this repo

| Path | What it is |
|---|---|
| `CLAUDE.md` | Claude Code entry point (imports this file) |
| `.github/copilot-instructions.md` | Copilot instructions |
| `.cursor/rules/openaudible-autoupdate.mdc` | Cursor rule (always applied) |
| `.github/prompts/` | Reusable prompt files (see its README) |
| `.claude/skills/` | Claude skills: `run-checks`, `test-against-fake-manifest`, `handle-manifest-change` |
| `.claude/settings.json` | Claude hooks/permissions; a Bash guard hook blocks dangerous commands |
| `.claude/memory/` | Durable cross-session knowledge |
| `.claude/session-summary.md` | Session state (see below) |
| `policies/` | Policy-as-code checked in CI |
| `docs/risk-tiers.md` | Change classification by risk |
| `docs/security/SECURITY-AI.md` | AI security policy |

`policies/` is enforced by `node scripts/check-policies.mjs` (CI workflow
`.github/workflows/policy-check.yml`); it requires the literal
`--repo Danathar/openaudible-autoupdate` in every agent-direction file and
guards the install path against verification bypasses. Run it after editing
agent docs, and run `node --test scripts/tests/*.test.mjs` if you change
scripts.

## Findings about the Bash guard hook: what is in scope

The Bash guard hook, `.claude/hooks/guard-bash.mjs` (with the shell reader it
imports, `.claude/hooks/shell-reader.mjs`), refuses `gh` writes that do not
target `Danathar/openaudible-autoupdate`, destructive `git` commands, and
running the real updater, `sudo` or a package install on the machine. It
catches **mistakes by an agent that is following these rules**. It is not a
sandbox against an agent that is trying to get around it. A shell can spell a
command in endless ways, and a reader in a hook cannot keep up with all of
them. Do not file, and do not fix unprompted, findings of this kind:

- **Disguised spellings.** A blocked command gets through only when its name
  or arguments are written in a form nobody types in ordinary work: quote
  marks inside a word (`g"i"t`), brace, wildcard or extended-glob names
  (`{git,}`, `g?t`, `g@(i)t`), backslash-newline splits, `$'...'` escapes,
  variables or command substitution that build the name, or the same tricks
  inside a command string handed to another shell or wrapper program.

These are still in scope. File them as usual:

- **The hook fails open.** It crashes, times out, or is missing a tool, and
  the command runs unchecked.
- **An ordinary spelling gets through.** The command is written the way an
  agent would type it doing normal work: the plain name, its full path
  (`/usr/bin/git`), a documented short option or alias (`git push -f`), or
  the plain command behind a wrapper program (`timeout`, `xargs`, `flock`,
  `watch`). Wrapped commands stay in scope under the ruling on
  Danathar/atomic-image-builder#772.
- **A regression.** A case the hook's tests already cover stops being
  refused.
- **The hook blocks normal work it should allow.**

This is a standing ruling, not a gap to report: an agent that has to disguise
a command to run it is already breaking the rules in this file.

## Session continuity

Session state lives in `.claude/session-summary.md`. At the start of work
read it, `.claude/memory/` and recent `git log`. Only the session that lands
work on `main` rewrites the summary (see the end-of-session rule at the top
of that file); a session that opens a PR to be merged later puts its notes
(what was done, what is in flight, next steps) in the PR body instead, so
concurrent PRs do not conflict. Record durable lessons in `.claude/memory/`,
not in chat. Any agent (not only Claude) should treat these as the shared
handoff point.

## Pull requests

Use the PR template. List the exact checks you ran with results, say what
you did not verify, and note that the PR was prepared by an AI agent. Changes
to the update path (download, checksum, `dnf install`, `sudo`) are
high-risk: see `docs/risk-tiers.md` and run the e2e tests.

## Owner's standing decisions

The owner has already decided the cases below. Do not park them on
`stage/045-needs-decision` and do not ask the owner again. Decide, write
`Decision taken by hive: per AGENTS.md "Owner's standing decisions" (<case>)`
in the issue or PR body, and do the work. Risk tiers, review and merge rules
still apply to the pull request; this section only removes the question.

- **Adding or widening a check.** A gate proposal, or a gap in an existing
  check, where the change only adds a check or makes an existing one catch
  more (a policy pattern, a test, a lint rule, a read-only CI step). It must
  need no new permission, secret or token scope. Take your own
  recommendation. Between options, pick the stricter one that still passes
  the current tree, and fix any existing hits in the same PR.
  This holds even when the narrower behavior is written down or pinned by a
  test (a README sentence, a code comment, a "passes by design" test row, a
  note such as "a human edits this file"): turning a documented pass into a
  hit is widening, not overturning an owner decision. Only adding an
  allow-list entry or exception, removing a rule, or narrowing a match is
  loosening (but see "Narrowing a check so a fix can land" below).
- **Repeating an earlier decision.** A change the owner already approved in
  another `Danathar/*` repository: the same check, the same workflow fix, the
  same signature or record-line rollout. It is approved here too. Link the
  earlier issue or PR.
- **Routine updates.** Patch and minor updates of GitHub Actions and
  dependencies, digest and SHA pin updates included, with green CI.
  A major update counts too when another `Danathar/*` repository already
  runs the same version (the same release, or the same pinned SHA) on its
  default branch with green CI and this repository's CI is green on it.
  Name that repository and file in the pull request.
- **Fixing a red scheduled run.** When a scheduled or nightly run fails and
  the cause is in this repository (a script, a test, a pin, a timeout), fix
  it. File for the owner only when the fix needs something in the list below.
- **Narrowing a check so a fix can land.** A bug fix that cannot land without
  narrowing an existing check (a test, a policy pattern, a lint rule): changing
  the check's own condition (a pattern or match) so it stops refusing
  what the fix needs, without naming that input. The narrowed check must still
  refuse everything else it refused before, a test must show it still refuses
  the rest, and the hive's review must approve. A change that names one file,
  path, ID, string or test case to skip is an exception, not narrowing. Say in
  the pull request what was narrowed and why. This does not cover a check that
  guards secrets, signing keys, permissions, the agents' own safety rules (the
  command-refusal list, hooks, `.claude/settings.json`), or anything this file
  or the security docs say must not be loosened or weakened (a hard rule, a
  fail-safe, the install path's checksum guard), or lowering a numeric
  threshold such as the coverage floor. Nor does it cover turning a check off
  or adding an exception or allow-list entry: those still go to the owner.
- **Waiting for the next scheduled run.** When the fix for a failing
  scheduled or nightly run has merged and only the next scheduled run can
  show it works, leave the issue open for that run. Do not ask the owner to
  run the workflow by hand or to approve the wait. When the run passes,
  close the issue with a link to the green run, unless the workflow already
  closed it. If the run fails again, keep working the same issue.
- **Version bump for a scheduled release.** In a repository whose release
  runs on a schedule, when user-facing fixes have merged since the last
  release and CI on the default branch is green, open the version-bump
  pull request before the release run and let it merge like any other pull
  request, so the release publishes on its own. A major version, a breaking
  change, or anything about licensing still goes to the owner.

Always ask the owner first for:

- signing keys, and anything that reads, moves or rotates a secret;
- a new permission, token scope, secret or repository setting;
- turning a check off, loosening it (except "Narrowing a check so a fix can
  land" above), or adding an exception or allow-list entry to one;
- upstream syncs or updates that are a major release or marked breaking
  (`!`), except a major update another repository already runs (see
  "Routine updates");
- publishing a release outside the schedule (see "Version bump for a
  scheduled release" above), and anything about licensing.
