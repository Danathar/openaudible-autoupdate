---
name: run-checks
description: Run the project's static analysis and tests (shellcheck, bats, optionally e2e) before committing or opening a PR in openaudible-autoupdate.
---

# run-checks

From the repo root (use absolute paths, not `cd`; run a relative `git -C <dir>` as a call of its own):

```bash
shellcheck openaudible-autoupdate.sh tests/e2e/*.sh tests/unit/*.bash tests/unit/*.bats
bats tests/unit
```

If the change touches download, checksum, or `dnf install`, also run the
container tests: `bash tests/e2e/run.sh` (needs podman or docker). After editing
agent docs/policies/workflows also run `node scripts/check-policies.mjs`.
Any `gh` command: pass `--repo Danathar/openaudible-autoupdate`.

Name the files for shellcheck as above: the Bash guard refuses shellcheck run
through `xargs`, since it cannot see the files xargs hands it. CI lints every
tracked shell file (`git ls-files ... | xargs -0 shellcheck`), so add a new
shell file to the list.

Report the exact commands and observed results. These are the same checks as
the jobs in `.github/workflows/ci.yml`. If `shellcheck` or `bats` is missing,
say so; do not substitute running the real script (it executes `sudo dnf
install`).
