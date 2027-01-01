#!/usr/bin/env node
// PreToolUse hook for Claude Code's Bash tool (wired up in .claude/settings.json).
//
// Threat model: this hook prevents an agent that is following instructions
// from carelessly or accidentally (a) writing to the wrong GitHub repository,
// (b) running destructive git commands, or (c) running the real updater,
// `sudo`, or a package-manager install/upgrade on the developer's machine. It
// is NOT a sandbox against deliberate obfuscation (eval of built strings,
// shell variables, scripts written to disk and executed, aliases, ...). The
// real boundaries are token scope / the Hive GitHub App's repository access
// and review of the changes; findings that need deliberate obfuscation are out
// of scope here.
//
// Why: openaudible-autoupdate.sh runs `sudo dnf install -y` on whatever
// machine it runs on, and the developer's machine is an immutable
// Fedora-based host with the real OpenAudible rpm installed. Running the
// script "to see what happens" would install a package for real. And a bare
// `gh` write in a clone resolves its target from git remotes or gh's default,
// which is how an agent files issues or PRs on the wrong repository.
//
// Protocol (https://docs.anthropic.com/en/docs/claude-code/hooks): the hook
// receives JSON on stdin ({ tool_name, tool_input: { command } }). Exit 0 lets
// the call proceed; exit 2 blocks it and feeds stderr back to the model.
//
// What is blocked (fail closed when unsure):
//   GitHub / git
//   - gh pr|issue|discussion|release|workflow|run|label|repo|secret|variable|
//     ruleset|cache subcommands that are not read-only and do not target
//     Danathar/openaudible-autoupdate via --repo/-R or a GH_REPO= prefix; a
//     write whose arguments name a github.com URL of another repository.
//   - gh api with a mutating method (or -f/-F/--input body) against anything
//     outside repos/Danathar/openaudible-autoupdate; GraphQL mutations.
//   - git push with force, --mirror, a remote other than `origin`, a URL
//     remote, or no explicit remote; git push that deletes remote refs
//     (--delete, -d, --prune, an `origin :ref` refspec). A long push option is
//     also refused when abbreviated, as git accepts it (`--force-w`, `--mirr`,
//     `--del`, `--rep=URL`).
//   - git commands that throw away work no commit holds: `git reset --hard`;
//     `git clean` with -f (a dry run, -n, is fine); `git checkout -f`,
//     `git switch -f` or `--discard-changes`; and `git checkout` or
//     `git restore` of the whole tree (`.`, `..`, `../..`, `:/`, `*`). `git restore
//     FILE`, `git restore --staged .` and a plain branch switch still run.
//   - git config / git remote changes that re-point `origin` or push URLs.
//   - git options that write a file, read outside the repository or run a
//     program on the pre-approved read commands: --output[=FILE], --no-index,
//     --ext-diff, git grep -O/--open-files-in-pager, --exec-path=DIR,
//     --git-dir, --bare and --work-tree before the subcommand, and
//     `-c` keys such as diff.external, core.pager, alias.*, protocol.*
//     (protocol.ext.allow=always) and safe.* (it overrides the
//     safe.bareRepository=explicit setting in .claude/settings.json); GIT_* / PAGER / EDITOR variables (inline or
//     exported) other than identity and no-op pagers (GIT_EXTERNAL_DIFF=,
//     GIT_TRACE=FILE, GIT_DIR=, ...).
//   - removing or overwriting that setting's GIT_CONFIG_* variables, wherever
//     it stands: `unset`, `export -n`, `declare`/`typeset +x`, `env -u` /
//     `--unset` naming one, a `GIT_CONFIG_*=...` statement or such an operand
//     of export/declare/typeset/local/readonly; and git run behind `env -i`,
//     `--ignore-environment`, a lone `-`, or `exec -c`, which empty its
//     environment.
//   - HOME or XDG_CONFIG_HOME set in front of git, as a statement of its own,
//     or with export/declare/typeset/local/readonly: they pick the folder git
//     reads its global config from, which the settings env does not replace.
//   - those same names (and GIT_CONFIG_*) assigned by a builtin other than a
//     plain statement: `read`, `mapfile`/`readarray`, `getopts`, `printf -v`,
//     `wait -p` (which unsets the name first), `let` and a `for`/`select` loop variable; and any of them named in an
//     arithmetic command or expansion (`(( PATH = 1 ))`, `: $(( HOME = 1 ))`),
//     which assigns with no NAME=value word.
//   - git run after PATH was changed (an inline `PATH=dir:$PATH git`, `env
//     PATH=...`, or an earlier `PATH=...;`, `export PATH=...`, `declare PATH=...`,
//     `mapfile PATH`): bash looks git up in the first PATH entry first, so a
//     file named git that a branch committed there runs instead of git. The
//     stubs PATH that exempts the updater run (below) never qualifies for git.
//   - git run after a `cd`, `pushd` or `popd` that may leave the checkout (a bare
//     `cd`, `cd -`, a `~`, `$`, backtick or glob target, `popd`, or any path that
//     is not the project root or a literal relative path with no `..` that stays
//     inside it): every operand check here resolves paths against the checkout,
//     so `cd /tmp && git diff -- x .env` passed as two in-tree operands while git
//     ran outside any repository, fell back to --no-index on its own and printed
//     the file. It is the shell's spelling of `git -C DIR`. `cd tests && git log`
//     and `cd "$CLAUDE_PROJECT_DIR" && git log` still run. With CDPATH set or
//     assigned, a relative name that does not start with `./` leaves too, and so
//     does one after any earlier command that is no cd or plain git status, diff,
//     log or show: `ln -s / t && cd t && git diff -- x .env` follows a link the
//     disk read could not see yet.
//   - git -C DIR (each one, chained) and env -C / --chdir DIR before git, read
//     the same way: `git -C /tmp diff -- x .env` is refused, `git -C .` and
//     `git -C tests` run. After any earlier command in the same call that is no
//     cd, pushd, popd or git status, diff, log or show, a relative `git -C` is
//     refused (`echo hi; git -C . log`); run that git as a call of its own. git -C into a sibling worktree (`git -C ../wt`) is
//     refused too; run git from that worktree instead.
//     So are `unshare -w|--wd|-R|--root DIR`, `nsenter` (whose --wd and
//     namespace options move git) and `find -execdir|-okdir` before git, which
//     start it in another directory too.
//   - git run behind `systemd-run`, `flatpak-spawn` or `bwrap`, whatever their
//     arguments: each starts git in a folder its options pick or in the home
//     folder, and can hand it an environment other than this session's.
//     `systemd-run` runs it as a service, in the home folder unless
//     `--working-directory=` or `-p WorkingDirectory=` names another, and
//     without this session's environment, so
//     `systemd-run --user -P git diff -- .bashrc .ssh/id_ed25519` printed both
//     files; `flatpak-spawn --directory=DIR` and `bwrap --chdir DIR` move git
//     the same way.
//   - any git when the session already sits outside the checkout: the Bash tool
//     keeps a `cd` from an earlier call and sends that directory as the
//     payload's `cwd`. Commands that run no git (`cd "$CLAUDE_PROJECT_DIR"`,
//     `ls`) still run from there.
//   - git diff with a path outside the checkout among its operands, written
//     absolute, relative (`../x`, read from the project root), with `~` or
//     starting with `$HOME`, `$PWD`, `$OLDPWD` or `$TMPDIR`, braced or not
//     (`git diff /dev/null .env`, `git diff ../x .env`,
//     `git diff -- $HOME/x .env`): git falls back to
//     --no-index on its own and prints the files. A path inside the checkout
//     is not refused.
//   - git --shallow-file before the subcommand: it reads a chosen file (.env)
//     and quotes it in its error.
//   - shellcheck, bats, a shell without a leading -c (the pre-approved
//     `bash -n`) and git with a `<` stdin file, reading a file that can hold
//     secrets (.env, .netrc, keys, a saved gh/docker/podman login) as an
//     operand, an option's value or stdin, or a word bash expands first: they
//     print lines of the files they read (#297).
//   - shellcheck, bats and `bash -n` (`sh -n`, ...) reading any file outside
//     the checkout, symlinks resolved (bats runs the files it is given, so
//     `bats /tmp/x.bats` would run code from outside with no prompt, #319;
//     its -f/-j values are text, not files, and are not read; the folder of
//     -o/--output/--gather-test-outputs-in is not text, bats writes report
//     files into it, so it must stay inside the checkout, #333): an operand,
//     an option's value or a `<` target that is absolute, climbs out with
//     `..`, starts with `~` or a `$VAR` folder other than
//     `$CLAUDE_PROJECT_DIR`, or is relative after a `cd` out of the checkout
//     (`shellcheck ~/.pypirc`, `bash -n <../x`). No list of secret file names
//     covers every file outside (#309).
//   - shellcheck with --check-sourced in any spelling it accepts (`-a`, `-xa`,
//     `--check-sourced`, a prefix such as `--check-sou`): it quotes every line
//     of each file a script sources, and the script needs no file on disk
//     (`shellcheck -x -a - <<<'source ./.env'` prints .env). `-x` alone stays
//     allowed. SHELLCHECK_OPTS, whose words shellcheck adds to its own
//     arguments, is read as shellcheck words wherever it is assigned (in front
//     of a command, through env, as a statement, with export/declare/...):
//     `-a`, a secret file, a file outside the checkout or a word bash expands
//     is refused, and an assignment by read, printf -v and the like is refused
//     outright (#313).
//   - a redirection that writes a path on git (`git diff HEAD >.env`
//     truncates the file before git runs), and an input redirection on git
//     from a file outside the checkout, a word bash rewrites or a file that
//     can hold secrets (`git log --stdin <~/.git-credentials`); the same
//     redirections written after a group that holds git (`{ }`, `( )`,
//     `if`, `for`, `while`, `case`, also behind `coproc`), which bash
//     applies to every command inside it; and an `exec` that opens such an
//     input for the whole shell (`exec <.env; git log --stdin`), also from
//     the text of an eval or a trap action (#301).
//   - the same redirections written on a call of a shell function whose body
//     runs git (`f() { git diff HEAD; }; f >.env`, also through a function
//     that calls it, defined before or after it, or one defined in an eval's
//     text) and on an `eval` whose text runs git (`eval git diff HEAD >.env`,
//     `eval 'git log --stdin' <.env`, `f() { ...; }; eval 'f >.env'`): bash
//     applies them to every command the body or the text runs (#313).
//   - a write redirection on shellcheck, bats, `bash -n` or `node --test`
//     (`shellcheck --version >.claude/hooks/guard-bash.mjs` truncates the hook
//     before the checker starts), whatever the file. The reader counts a
//     read-write open (`1<>FILE`, `2<>FILE`) as a write, so git is refused
//     that too.
//   - a redirection written after a group (`{ }`, `( )`, `if`, `for`,
//     `while`, `case`), on a shell function call or on an eval, checked on
//     each command inside as though written on it, so a pre-approved checker
//     there is refused what its plain form is: `{ shellcheck --version; }
//     >.claude/hooks/guard-bash.mjs`, `f() { shellcheck -; }; f <.env` (#329).
//   - a BATS_* variable set for bats, on its own command or exported earlier
//     (`BATS_FORMATTER=/tmp/x bats tests/unit` runs the program it names,
//     `BATS_REPORT_FILENAME=FILE` writes the report there).
//   - git, shellcheck, bats, `bash -n` or `node --test` with LD_*, BASH_ENV,
//     SHELLOPTS, PS4 or BASH_FUNC_* set inline, through env, exported or
//     assigned earlier in the command: each makes the command run other code.
//   - the same variables, and the ones git reads, reaching a command that is
//     written elsewhere than it runs: in a `$(...)` after the export, in the
//     body of a function called after it (or with the variable in front of the
//     call), in the text of a shell or `eval` started with the variable, in a
//     `trap` action, which runs with what the whole line exports and with a
//     variable in front of `exit`, and on the next pass of a loop whose body
//     exports it. A directory change that leaves the checkout reaches a
//     function body, a `trap` action and the next pass of a loop the same way.
//   - shellcheck, `bash -n` or `node --test` after PATH was changed, and bats
//     too unless the first PATH entry is a stubs directory (see below).
//   - `set -a` / `set -o allexport` (also inside an option cluster such as
//     `set -ea`): every later plain assignment is exported like `export NAME=`
//     is, so `set -a; GIT_EXTERNAL_DIFF=/tmp/evil; git diff` is refused. The
//     variables set while it was on stay exported after `set +a`.
//   - a gh write that relies on an exported GH_REPO after a later assignment
//     gave it another repository or a value this hook cannot read
//     (`export GH_REPO=...; read GH_REPO`), or after `unset GH_REPO`.
//   - --upload-pack (and its abbreviations such as --upl), --exec and
//     clone/ls-remote -u on git fetch|pull|clone|ls-remote|archive, which run
//     the program they name.
//   - a refused command that git is asked to run: `git rebase -x CMD` (--exec),
//     `git bisect run CMD`, `git submodule foreach CMD`, `git difftool -x CMD`
//     (--extcmd) and the `git filter-branch --*-filter CMD` options. CMD is
//     checked as `sh -c CMD` is, so `git rebase -x "bats tests/unit" main` still
//     runs. The forms are listed in GIT_COMMAND_RUNNERS (#358).
//   - git, node, a shell, shellcheck or bats run through xargs: xargs appends
//     words read at run time (`printf '%s\n' --output=FILE | xargs git log`,
//     `echo ~/.pypirc | xargs shellcheck`), so none of the argument checks here
//     could see them. Lint with the files named on the line instead.
//   - `bash -n` (pre-approved syntax check) with a word beginning with +
//     (`+n`, `+o noexec` turn -n off and run the script) or one bash could
//     expand into such a word ({, }, *, ?, [, $, backtick).
//   node
//   - `node --test` with any option outside the test-runner allowlist
//     (--import, --require/-r, --loader, module reporters,
//     --test-reporter-destination=FILE, ...), and node with NODE_OPTIONS or
//     another NODE_* variable set inline or exported.
//   Updater and host-modifying commands
//   - Executing openaudible-autoupdate.sh (or the installed
//     `openaudible-autoupdate` name): directly, via bash/sh/zsh/dash/ksh/fish/...,
//     source, `source /dev/stdin <openaudible-autoupdate.sh`,
//     `.`, env/timeout/xargs/other wrappers, systemd-run, flatpak-spawn, bwrap
//     (any word naming the updater behind these three counts, so
//     `bwrap --ro-bind / / shellcheck openaudible-autoupdate.sh` is refused), or
//     via
//     `distrobox enter` / `toolbox run`. The only exemptions are:
//       1. the e2e harness: `podman run ...` / `docker run ...` with a
//          `tests/e2e` path (the script then runs against the container's own
//          throwaway rpm database), and
//       2. an inline `PATH=<dir>[:...]` (or `export PATH=...`) whose FIRST
//          entry is an absolute path (or `$CLAUDE_PROJECT_DIR/...`) inside
//          the project under a `tests/<dir>` component, contains no `..`,
//          and holds executable stubs for `sudo`, `dnf` and `rpm` (checked on
//          disk). Relative entries never qualify: the shell resolves them
//          against its own cwd. Stubs shadow the real commands, so nothing
//          is installed.
//     `distrobox enter` / `toolbox run|enter` / `distrobox-enter` are refused
//     outright: they enter the developer's real long-lived container.
//     `podman exec` / `docker exec` are refused for the same reason (distrobox
//     containers are podman containers). A `podman|docker run` whose arguments
//     mention the updater is allowed only when they also contain a
//     `tests/e2e` path. `sh -n` / `bash -n` (syntax check) and tools that merely
//     read the file (shellcheck, cat, grep, ...) are fine. bats is not one of
//     them: it sources every file it is given (and a --setup-suite-file, and
//     runs a -F formatter path) to collect tests, so the file's top-level code
//     runs. `bats openaudible-autoupdate.sh` therefore needs the same stubs on
//     PATH as running the script directly; `bats tests/unit` is unaffected.
//     A word the shell could expand into the updater's path counts as naming
//     it: a pattern matching its name (`openaudible-*.sh`), a `{...}` brace
//     expansion, or a `$X` / `$(...)` in the file name.
//   - sudo / doas / pkexec / run0 / su / runuser in any position of a wrapper
//     chain, including behind systemd-run, flatpak-spawn, bwrap and `find -exec`.
//   - dnf/dnf5/yum/microdnf subcommands other than read-only queries (list,
//     info, search, repoquery, provides, check-update, repolist, ...).
//   - rpm install/upgrade/freshen/erase modes (-i -U -F -e and long forms),
//     refused even when a query flag is also present; plain query (-q, -qi),
//     verify (-V) and checksig (-K) are fine.
//   - rpm-ostree / bootc / pkcon subcommands other than read-only ones
//     (rpm-ostree: status, db; bootc: status; pkcon: search, get-*, ...). On
//     an Aurora/Bluefin host `rpm-ostree install` layers packages.
//   - systemctl enable/start/restart/link/... of anything named
//     openaudible-autoupdate*, with or without --user.
//
// Parsing notes: redirections (`>log`, `2>&1`, `&>f`, `<file`) end the word
// and are not arguments, so `./openaudible-autoupdate.sh>log` is still the
// script. A shell with no script operand that reads the updater on stdin
// (`cat openaudible-autoupdate.sh | bash`, `bash -s < openaudible-autoupdate.sh`,
// `bash -c "$(cat openaudible-autoupdate.sh)"`) counts as running it. Text the
// line itself feeds such a shell (what `echo` or `printf` pipes into it, a
// here-string, a here-document) is checked as if typed
// (Danathar/atomic-image-builder#1128); any other quoted heredoc body is data.
// Wrappers (env, timeout, xargs, time, flock, watch, taskset, chrt, unshare,
// nsenter, setpriv, chroot, busybox, exec -a, ...) are looked through to the
// command they run, not to a later argument; so are
// `find -exec|-execdir|-ok|-okdir CMD ... ;`, the body after `function NAME`
// and the command after `coproc`. Behind any other program (`setarch x86_64`,
// `prlimit`, `strace -o log`, `script -qc '...'`), each later word naming a
// command this hook checks, and each command string a word carries, is checked
// as though it stood alone; the updater named there is not, since `less FILE`
// and a program that runs FILE look alike. A command name is read as the shell
// reads it before looking it up, so `{git,}`, `$'\x67it'`, `$"git"` and
// `/usr/bin/g?t` are checked as git, here or behind any program; a command
// name whose brace groups can build a checked command in any of their forms
// (`{x,git}`), or make too many forms to read, is refused. Wrapper
// options are read as getopt reads them, so a packed (`env -iu X`) or
// abbreviated (`env --uns X`) option's value is not taken for the command.
// Deliberate obfuscation (variables, built strings, scripts written then run)
// stays out of scope.
//
// Read-only gh commands (view, list, status, diff, checks, api GET, ...) are
// always allowed. The command is split into segments on && || ; | & newlines,
// subshells and command substitutions; shell -c, eval, watch and
// `flock FILE -c` strings are analysed recursively. Quoted text is data, so a quoted "sudo" or script name inside
// an `echo` or a read-only command is fine.
//
// Layout: the reading described in these notes (words, quotes, `$'...'`,
// substitutions and heredocs, brace and wildcard names, wrappers and the
// commands they run, shell and fish command strings, the git option, config
// and environment rules, the time budget) lives in shell-reader.mjs. That file
// names no repository and is kept byte-identical in every repository that
// carries this guard (its sha256 is pinned by
// .claude/hooks/tests/shell-reader.test.mjs); a reading fix is made in
// Danathar/akmods first and then copied. This file holds this repository's
// rules (the list above), its messages, a stricter command-name reading kept on
// top of the shared one (see CHECKED_NAMES below) and the hook's entry point,
// and imports the reader.

import { basename, join, isAbsolute, resolve } from 'node:path';
import { readFileSync, readdirSync, accessSync, realpathSync, constants as fsConstants } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Reading the command line as the shell would is shared with the other
// repositories that carry this guard; see shell-reader.mjs.
import {
    ANSI_C_ESCAPES,
    ARGUMENT_ONLY_PROGRAMS, BUDGET_MS, closeParen, COMMAND_STRING_SEPARATORS, commandNameReader, commandStrings, EXEC_GIT_CONFIG,
    expandWrapperOptions, extractSubstitutions, FIND_EXEC, fishScripts, firstWord, GIT_EXEC_OPTION, GIT_SHORT_UPLOAD_PACK,
    GIT_UPLOAD_PACK_OPTION, GIT_UPLOAD_PACK_SUBCOMMANDS, isAssignment, KEYWORDS, MAX_BRACE_FORMS, MAX_UNLISTED_INNER,
    OverBudget, REFUSED_GIT_OPTION, RISKY_GIT_CONFIG, riskyEnv, SAFE_ENV, SHELLS,
    spend, startBudget, tokenize, unquoted, walkExpanded,
    WATCHED_ENV, WRAPPERS, wrapperTarget,
} from './shell-reader.mjs';

// Kept importable from here, where they were defined before the split.
export { BUDGET_MS, extractSubstitutions, tokenize } from './shell-reader.mjs';

export const REPO = 'danathar/openaudible-autoupdate';
export const SCRIPT = 'openaudible-autoupdate';

const GUIDANCE =
    'Hard rules for this repository: never run openaudible-autoupdate.sh, sudo or a package install on the host ' +
    '(it runs `sudo dnf install -y`); test it only with stubs on PATH (tests/) or the tests/e2e container harness. ' +
    'GitHub writes go to Danathar/openaudible-autoupdate (add `--repo Danathar/openaudible-autoupdate`), ' +
    'and git pushes only to `origin`.';

// gh command groups whose non-read actions mutate a repository.
// Value = actions that are read-only (or purely local) and need no --repo.
const GH_GROUPS = {
    pr: ['view', 'list', 'status', 'diff', 'checks', 'checkout'],
    issue: ['view', 'list', 'status'],
    release: ['view', 'list', 'download', 'verify', 'verify-asset'],
    workflow: ['view', 'list'],
    run: ['view', 'list', 'watch', 'download'],
    label: ['list'],
    repo: ['view', 'list', 'clone', 'gitignore', 'license'],
    secret: ['list'],
    variable: ['list', 'get'],
    ruleset: ['list', 'view', 'check'],
    cache: ['list'],
    discussion: ['view', 'list'],
    codespace: ['list', 'view', 'logs', 'ports'],
};

// gh groups outside GH_GROUPS that may run without a repo target.
// true = every action is read-only or local; array = only those actions.
const GH_OTHER_READONLY = {
    auth: ['status'],
    browse: true,
    search: true,
    status: true,
    config: ['get', 'list'],
    alias: ['list'],
    extension: ['list', 'search', 'browse'],
    'ssh-key': ['list'],
    'gpg-key': ['list'],
    org: ['list'],
    project: ['list', 'view', 'field-list', 'item-list'],
    attestation: ['verify', 'inspect', 'trusted-root'],
    completion: true,
    help: true,
    version: true,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Normalise OWNER/REPO, HOST/OWNER/REPO, or a github URL to "owner/repo". */
export function normalizeRepo(value) {
    return String(value)
        .trim()
        .toLowerCase()
        .replace(/^(?:https?:\/\/|git@|ssh:\/\/git@)?github\.com[/:]/, '')
        .replace(/\.git$/, '')
        .replace(/\/+$/, '');
}

/** True if a word is a github.com URL (or git@/ssh form) for a repository other than REPO. */
export function namesOtherRepo(word) {
    const m = /^(?:https?:\/\/|git@|ssh:\/\/git@)github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?(?:\/.*)?$/i.exec(
        String(word)
    );
    return m !== null && m[1].toLowerCase() !== REPO;
}

function isTarget(value) {
    return normalizeRepo(value) === REPO;
}

/**
 * Extract the effective --repo/-R value from gh args, or null. gh honours the
 * LAST repeated flag, so a fork flag followed by another repo must not pass:
 * if any value is not the fork, that one is returned; otherwise the last.
 */
function repoFlag(args) {
    const values = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--repo' || a === '-R') values.push(args[++i] ?? '');
        else if (a.startsWith('--repo=')) values.push(a.slice(7));
        else if (a.startsWith('-R') && a.length > 2 && !a.startsWith('--')) values.push(a.slice(2));
    }
    if (!values.length) return null;
    return values.find((v) => !isTarget(v)) ?? values[values.length - 1];
}

const block = (reason) => ({ blocked: true, reason: `${reason}\n${GUIDANCE}` });

// ---------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------

function checkGhApi(args) {
    let method = null;
    let hasBody = false;
    const positionals = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-X' || a === '--method') method = (args[++i] ?? '').toUpperCase();
        else if (a.startsWith('--method=')) method = a.slice(9).toUpperCase();
        else if (/^-X./.test(a)) method = a.slice(2).toUpperCase();
        else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(a)) {
            hasBody = true;
            i++;
        } else if (/^--(field|raw-field|input)=/.test(a) || /^-[fF]./.test(a)) hasBody = true;
        else if (['-H', '--header', '--hostname', '-q', '--jq', '-t', '--template', '--cache'].includes(a)) i++;
        else if (!a.startsWith('-')) positionals.push(a);
    }
    const endpoint = (positionals[0] ?? '').replace(/^\/+/, '');
    const mutating = method ? !['GET', 'HEAD'].includes(method) : hasBody;
    const isGraphql = endpoint.toLowerCase() === 'graphql';

    if (isGraphql) {
        // GraphQL is always POST; allow queries, refuse mutations (target unknowable).
        if (args.some((a) => /\bmutation\b/i.test(a))) {
            return block('Blocked: `gh api graphql` mutation. The target repository cannot be verified.');
        }
        // The query must be a visible literal: a body from a file/stdin (--input,
        // query=@file) or a shell variable could hide a mutation.
        const query = args.map((a) => /^query=([\s\S]*)$/.exec(a)).find(Boolean);
        const opaque =
            args.some((a) => a === '--input' || a.startsWith('--input=')) ||
            !query ||
            /^[@$]/.test(query[1]);
        if (opaque) {
            return block('Blocked: `gh api graphql` without an inline literal `-f query=...`; the request cannot be inspected for mutations.');
        }
        return null;
    }
    if (!mutating) return null;

    // `{owner}/{repo}` placeholders resolve to gh's default repo, which may be a different repository.
    const m = /^repos\/([^/]+\/[^/?#]+)(?:[/?#]|$)/i.exec(endpoint);
    if (m && m[1].toLowerCase() === REPO) return null;

    return block(
        `Blocked: mutating \`gh api\` call (${method ?? 'implicit POST'}) to "${endpoint || '?'}"; ` +
            'only paths under repos/Danathar/openaudible-autoupdate are allowed.'
    );
}

function checkGh(args, envRepo) {
    // Locate group and action (first two non-flag words).
    // The value of --repo/-R is not a command word, wherever the flag sits
    // (`gh -R chrisvel/tududi pr create` must still resolve to group "pr").
    const plain = args.filter((a, n) => !a.startsWith('-') && !['--repo', '-R'].includes(args[n - 1]));
    const group = plain[0];
    if (!group) return null;

    if (group === 'api') return checkGhApi(args.slice(args.indexOf('api') + 1));
    if (!Object.hasOwn(GH_GROUPS, group)) {
        // Fail closed: groups outside GH_GROUPS pass only via the explicit
        // read-only allowlist (GH_OTHER_READONLY). This also covers `gh alias set`,
        // which could define an alias that hides a write.
        const allowed = GH_OTHER_READONLY[group];
        if (allowed === true || (Array.isArray(allowed) && allowed.includes(plain[1] ?? ''))) return null;
        return block(
            `Blocked: \`gh ${group} ${plain[1] ?? ''}\` is not on the read-only allowlist ` +
                '(unknown or mutating gh command; the target repository cannot be verified).'
        );
    }

    const action = plain[1] ?? '';
    const flagRepo = repoFlag(args);
    const target = flagRepo ?? envRepo;

    if (group === 'repo' && action === 'set-default') {
        const rest = plain.slice(2);
        if (args.includes('--view') || args.includes('-v')) return null;
        if (rest.length === 1 && isTarget(rest[0])) return null;
        return block('Blocked: `gh repo set-default` must be `gh repo set-default Danathar/openaudible-autoupdate` (or --view).');
    }

    if (GH_GROUPS[group].includes(action)) return null; // read-only

    // A write whose arguments name another repository's github.com URL
    // (`gh pr merge https://github.com/other/x/pull/1`): gh uses the URL, not
    // --repo, so it is refused even when --repo points at this repository.
    const other = args.find(namesOtherRepo);
    if (other !== undefined) {
        return block(`Blocked: \`gh ${group} ${action}\` names another repository ("${other}").`);
    }

    if (group === 'repo') {
        // Repo-scoped writes take the repo as a positional argument.
        const positional = plain.slice(2);
        if (isTarget(flagRepo ?? '') || (positional.length && isTarget(positional[0])) || isTarget(envRepo ?? '')) return null;
        return block(`Blocked: \`gh repo ${action}\` without an explicit Danathar/openaudible-autoupdate target.`);
    }

    if (target === null) {
        return block(`Blocked: \`gh ${group} ${action}\` has no --repo/-R/GH_REPO; gh would resolve the repository from git remotes or its default.`);
    }
    if (!isTarget(target)) {
        return block(`Blocked: \`gh ${group} ${action}\` targets "${target}", not Danathar/openaudible-autoupdate.`);
    }
    if (group === 'pr' && action === 'create') return checkPrCreate(args);
    return null;
}

/** Convention: PRs are created with an explicit `--base main` and `--head <branch>`. */
function checkPrCreate(args) {
    // Flags whose value must be skipped so e.g. `--body "-Bump deps"` is not read as `-B`.
    const takesValue = new Set([
        '--title', '-t', '--body', '-b', '--body-file', '-F', '--label', '-l', '--assignee', '-a',
        '--reviewer', '-r', '--milestone', '-m', '--project', '-p', '--template', '-T',
    ]);
    const flagValue = (long, short) => {
        let found = null;
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (a === long || a === short) found = args[i + 1] ?? '';
            else if (a.startsWith(`${long}=`)) found = a.slice(long.length + 1);
            else if (a.startsWith(short) && a.length > 2 && !a.startsWith('--')) found = a.slice(2); // -Bdevelop
            if (a === long || a === short || takesValue.has(a)) i++; // skip this flag's value
        }
        return found; // gh honours the last occurrence of a repeated flag
    };
    const base = flagValue('--base', '-B');
    const head = flagValue('--head', '-H');
    if (base !== 'main') {
        return block('Blocked: `gh pr create` needs an explicit `--base main`.');
    }
    if (!head) {
        return block('Blocked: `gh pr create` needs an explicit `--head <branch>`.');
    }
    return null;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

// .claude/settings.json sets safe.bareRepository=explicit through
// GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0 / GIT_CONFIG_VALUE_0. Removing any of
// them (`unset`, `env -u`) puts git back on its default, and a committed bare
// repository's diff.*.textconv runs again. A name is refused when it contains
// GIT_CONFIG, and so is any word bash rewrites before unset or env sees it
// (`${!GIT_CONFIG@}`, `$v`, `GIT_{CONFIG_COUNT,X}`, a glob): only a plain word
// of letters, digits, `_` and `-` (a name or an option) passes.
function removesSettingsEnv(name) {
    return name.includes('GIT_CONFIG') || /[^\w-]/.test(name);
}

function blockSettingsEnvRemoval(what) {
    return block(
        `Blocked: \`${what}\` can remove the GIT_CONFIG_* settings env in .claude/settings.json that stops a ` +
            'committed repository folder from running a program. Leave it set.'
    );
}

// A bare `GIT_CONFIG_COUNT=0` statement, or `declare GIT_CONFIG_VALUE_0=all`,
// changes the value and keeps the variable exported, so git reads the new
// value: the same effect as removing it.
function blockSettingsEnvOverwrite(what) {
    return block(
        `Blocked: \`${what}\` overwrites the GIT_CONFIG_* settings env in .claude/settings.json that stops a ` +
            'committed repository folder from running a program; the variable stays exported, so git reads the ' +
            'new value. Leave it set.'
    );
}

// HOME and XDG_CONFIG_HOME pick the folder git reads its global config from
// (`$HOME/.gitconfig`, `$XDG_CONFIG_HOME/git/config`). The GIT_CONFIG_* settings
// env in .claude/settings.json does not replace that file, so
// `HOME=planted git diff` runs a diff.external that a branch committed in
// planted/.gitconfig. HOME is always exported, so a statement of its own
// (`HOME=planted; git log -p`) reaches every later git too. A key `NAME+` is a
// `NAME+=value` assignment.
const CONFIG_HOME_ENV = /^(HOME|XDG_CONFIG_HOME)\+?$/;

function blockConfigHome(what) {
    return block(
        `Blocked: \`${what}\` moves the folder git reads its global config from, and a config there can name a ` +
            'program for git to run. Run git with the HOME you already have.'
    );
}

// PATH is always exported. `PATH=planted:$PATH git log` (or the same as a
// statement of its own, `export PATH=...`, `read PATH`) makes bash look git up
// in planted/ first, and a file named git that a branch committed there runs
// instead of git, under the pre-approved git rules. The stubs PATH that lets the
// updater run is a directory under tests/ in the same checkout, so a branch can
// plant a git there too: no PATH change qualifies for git. A key `PATH+` is a
// `PATH+=value` assignment.
const PATH_ENV = /^PATH\+?$/;

function blockGitPath(what) {
    return block(
        `Blocked: \`${what}\` changes PATH before git, so bash may look git up in a directory a branch committed ` +
            'and run that file instead. Run git with the PATH you already have.'
    );
}

// Variables that make a pre-approved command run other code before or inside
// itself: the dynamic linker loads what LD_PRELOAD and LD_AUDIT name and
// searches LD_LIBRARY_PATH; bats is a bash script, and bash runs the file
// BASH_ENV names, takes its options from SHELLOPTS, expands PS4 while tracing and
// imports each BASH_FUNC_name%% function. A key `NAME+` is a `NAME+=value`
// assignment.
const LOADER_ENV = /^(LD_\w*|BASH_ENV|SHELLOPTS|PS4|BASH_FUNC_[^=]*)\+?$/;
// env accepts `BASH_FUNC_name%%=...`, which is no shell assignment word.
const BASH_FUNC_WORD = /^BASH_FUNC_[^=]*=/;

function blockLoaderEnv(cmd, name) {
    return block(
        `Blocked: \`${cmd}\` run with ${name.replace(/\+$/, '')} set: LD_*, BASH_ENV, SHELLOPTS, PS4 and BASH_FUNC_* ` +
            'make a pre-approved command run other code. Run it without the variable.'
    );
}

function blockCheckerPath(cmd) {
    return block(
        `Blocked: PATH was changed before \`${cmd}\`, so bash may look it up in a directory a branch committed ` +
            'and run that file instead. Run it with the PATH you already have.'
    );
}

// Stands for a GH_REPO value this hook cannot read; it names no repository, so gh writes are refused.
const UNREADABLE_REPO = 'a value this hook cannot read';

// An exported variable stays exported when it is assigned again, so
// `export GH_REPO=this/repo; GH_REPO=other/repo; gh issue create` writes to
// other/repo. Once GH_REPO is exported, each later assignment to it is noted
// here, whichever command makes it. One naming this repository is not: it may
// sit in a subshell or a branch that never runs, so only an export (or `set -a`)
// makes gh trusted again. A name `GH_REPO+` is a `GH_REPO+=value` assignment.
function noteGhRepo(name, value, state) {
    if (!/^GH_REPO\+?$/.test(name) || state.exportedGhRepo === undefined) return;
    const held = name.endsWith('+') ? UNREADABLE_REPO : value;
    if (!isTarget(held)) state.exportedGhRepo = held;
}

// What a builtin assigns to when it is not a plain `NAME=value` statement:
// the name's effect is that of the statement. Returns a refusal for HOME,
// XDG_CONFIG_HOME, GIT_CONFIG_* and SHELLCHECK_OPTS, notes a PATH change (refused when
// git runs) and a GH_REPO change on `state`, and is null for any other name.
function noteAssigned(name, what, state) {
    const base = name.replace(/\[.*$/, '').replace(/\+$/, '');
    if (CONFIG_HOME_ENV.test(base)) return blockConfigHome(what);
    if (base.includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(what);
    if (PATH_ENV.test(base)) state.pathChanged = true;
    // The name may be exported already (LD_LIBRARY_PATH often is).
    if (LOADER_ENV.test(base)) (state.exportedEnv ??= {})[base] = null;
    noteGhRepo(base, UNREADABLE_REPO, state);
    // `read SHELLCHECK_OPTS`, `printf -v SHELLCHECK_OPTS`: a value this hook cannot read; see shellcheckOptsRefusal().
    if (base === 'SHELLCHECK_OPTS') {
        return block(
            `Blocked: \`${what}\` assigns SHELLCHECK_OPTS a value this hook cannot read, and shellcheck adds its ` +
                'words to its own arguments (`-a` there quotes every file a script sources). Leave SHELLCHECK_OPTS unset.'
        );
    }
    // `read 'a[HOME=7]'`: the subscript of the name assigned is arithmetic.
    const subscript = /^[A-Za-z_][A-Za-z0-9_]*\[([\s\S]*)\]/.exec(name);
    return subscript === null ? null : noteEach(arithmeticTextNames(subscript[1]), what, state);
}

// noteAssigned() for each name: the first refusal, or null.
function noteEach(names, what, state) {
    for (const name of names) {
        spend();
        const r = noteAssigned(name, what, state);
        if (r) return r;
    }
    return null;
}

// Variables bash itself treats as integers (SECONDS once it has been read), so a
// value assigned to one is arithmetic: `RANDOM=HOME=7` sets HOME.
const INTEGER_VARIABLE = /^(?:RANDOM|SRANDOM|SECONDS|OPTIND|HISTCMD)(?:\+|\[[\s\S]*)?$/;

// The names assigned by giving `name` the value held in `values`.
function noteIntegerValue(name, values, what, state) {
    return INTEGER_VARIABLE.test(name) ? noteEach(values.flatMap(arithmeticTextNames), what, state) : null;
}

// The words a builtin takes as the names it assigns. `read`, `mapfile` and
// `readarray` take their names as operands (an option's value, such as `-n 3`,
// is never a name worth reading, so every non-option word is looked at);
// `printf -v NAME`, `wait -p NAME`, `getopts OPTS NAME` and `let NAME=expr` name it
// in their own way.
export function assignedNames(cmd, args) {
    if (cmd === 'read' || cmd === 'mapfile' || cmd === 'readarray' || cmd === 'getopts') {
        return args.filter((a) => !a.startsWith('-'));
    }
    if (cmd === 'printf') {
        const names = [];
        for (let k = 0; k < args.length; k++) {
            if (args[k] === '--') break;
            if (args[k] === '-v') names.push(args[++k] ?? '');
            else if (args[k].startsWith('-v')) names.push(args[k].slice(2));
        }
        return names;
    }
    // `wait -p NAME` unsets NAME, then stores a job's id in it when there is one.
    // -p may end a cluster (`-fnp NAME`) or hold the name itself (`-pNAME`).
    if (cmd === 'wait') {
        const names = [];
        for (let k = 0; k < args.length && args[k].startsWith('-') && args[k] !== '--'; k++) {
            const p = args[k].indexOf('p');
            if (p !== -1) names.push(args[k].slice(p + 1) || (args[++k] ?? ''));
        }
        return names;
    }
    // Each `let` operand is arithmetic, and one with no space in it is one word:
    // `let x=HOME=1` and `let n=1 m=HOME=1` assign HOME though the first name is
    // x or n, so every name in every operand is taken as assigned.
    if (cmd === 'let') return args.flatMap(arithmeticTextNames);
    // `test -v 'a[HOME=7]'` evaluates the subscript. Without one, -v only reads.
    if (cmd === 'test' || cmd === '[') return args.filter((a, k) => args[k - 1] === '-v' && a.includes('['));
    return [];
}

// Arithmetic assigns a name with no NAME=value word once its operator has
// spaces round it: `(( PATH = 1 ))` and `: $(( HOME = 1 ))` set the variable as
// `let PATH=1` does, and the exported value reaches the next git. The reader
// splits the parens off and leaves the plain words `PATH = 1`, so the
// expression is read here from the command line: every whole name between `((`
// and the paren that closes them is taken as assigned. A name that is only read
// (`(( PATH ))`) is taken too, which only refuses more. Single-quoted text and
// quoted heredoc bodies are data, and inside double quotes only `$((` is
// arithmetic. A single `(` opens a subshell and is not read here, so
// `( echo PATH )` names nothing.
const ARITHMETIC_NAME = /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*/g;

// bash reads more text as arithmetic than the `((` forms: the body of the legacy
// `$[ ... ]` spelling of `$(( ... ))`, the offset and the length of a substring
// expansion (`${x:HOME=1}`, `${x:0:HOME=1}`), each operand of `let`, and both
// sides of a number comparison in `[[ ]]`, and an array subscript
// (`${a[HOME=7]}`, `a[HOME=7]=1`). Each assigns as `(( ))` does.

// Every whole name in `text`.
function wholeNames(text) {
    return Array.from(text.matchAll(ARITHMETIC_NAME), (m) => m[0]);
}

// Every whole name in a piece of arithmetic text, less the ones a `$` expands:
// bash puts their value in place before the arithmetic runs, so `$HOME` or
// `${#PATH}` there is read and never assigned. `#` and `!` belong to the
// expansion only after `{`: `$!HOME` is `$!` followed by the name HOME, and
// `$1HOME` is `$1` followed by it.
function arithmeticTextNames(text) {
    return wholeNames(text.replace(/\$[0-9]|\$(?:\{[#!]?)?[A-Za-z_][A-Za-z0-9_]*/g, ' '));
}

// The index of the `close` mark that matches the `open` at `start`, or the
// length of `text` when none does.
function closeDelimiter(text, start, open, close) {
    let depth = 0;
    for (let k = start; k < text.length; k++) {
        spend();
        if (text[k] === '\\') k++;
        else if (text[k] === open) depth++;
        else if (text[k] === close && --depth === 0) return k;
    }
    return text.length;
}

// The arithmetic text of a `${name:offset:length}` substring expansion that
// opens at text[i], or null. `${x:-y}`, `${x:=y}`, `${x:+y}` and `${x:?y}` are
// other expansions.
function substringArithmetic(text, i) {
    const end = closeDelimiter(text, i + 1, '{', '}');
    const inner = text.slice(i + 2, end);
    const parameter = inner.match(/^[#!]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/);
    if (parameter === null) return null;
    let after = parameter[0].length;
    // A subscript may hold subscripts of its own (`${a[a[0]]:1}`).
    if (inner[after] === '[') after = closeDelimiter(inner, after, '[', ']') + 1;
    const rest = inner.slice(after);
    // The leading `:` stays in the text returned: it is no part of a name.
    return rest.startsWith(':') && !'-=+?'.includes(rest.charAt(1)) ? rest : null;
}

// The `${name[` that opens a subscripted expansion.
const SUBSCRIPT_EXPANSION = /\$\{[#!]?[A-Za-z_][A-Za-z0-9_]*\[/y;

// A set, because unclosed openers each yield the rest of the line, and a list of
// them all can exhaust memory, which ends the hook and lets the command run.
function arithmeticNames(input) {
    const names = new Set();
    const add = (found) => {
        for (const name of found) names.add(name);
    };
    walkExpanded(input, (text, i, inDouble) => {
        if (text[i] === '$' && text[i + 1] === '[') {
            const end = closeDelimiter(text, i + 1, '[', ']');
            add(arithmeticTextNames(text.slice(i + 2, end)));
            return undefined;
        }
        if (text[i] === '$' && text[i + 1] === '{') {
            SUBSCRIPT_EXPANSION.lastIndex = i;
            if (SUBSCRIPT_EXPANSION.test(text)) {
                const open = SUBSCRIPT_EXPANSION.lastIndex - 1;
                // The `[` stays in the text read: it is no part of a name.
                add(arithmeticTextNames(text.slice(open, closeDelimiter(text, open, '[', ']'))));
            }
            const arithmetic = substringArithmetic(text, i);
            if (arithmetic !== null) add(arithmeticTextNames(arithmetic));
            return undefined;
        }
        // `a[HOME=7]=1`, and `[HOME=7]=1` in `a=( ... )`: an assigned subscript.
        if (text[i] === '[' && !inDouble && /^[A-Za-z0-9_(\s]?$/.test(text[i - 1] ?? '')) {
            const end = closeDelimiter(text, i, '[', ']');
            if (/^\+?=/.test(text.slice(end + 1, end + 3))) add(arithmeticTextNames(text.slice(i + 1, end)));
            return undefined;
        }
        if (text[i] !== '(' || text[i + 1] !== '(' || (inDouble && text[i - 1] !== '$')) return undefined;
        const end = closeParen(text, i + 1);
        add(wholeNames(text.slice(i + 2, end)));
        return end;
    });
    return [...names];
}

// The index of the `]]` that closes a `[[` whose text starts at `from`, or the
// length of `text` when none does. A `]]` in quotes, in a substitution (`$( )`,
// backticks, `<( )`) or inside `${ }` is text.
function closeTest(text, from) {
    const open = []; // the quotes and `${` that are open, innermost last
    for (let k = from; k < text.length; k++) {
        spend();
        const c = text[k];
        const top = open.at(-1);
        if (top === "'") {
            if (c === "'") open.pop();
        } else if (c === '\\') k++;
        else if (top === "$'") {
            if (c === "'") open.pop();
        } else if (c === '`') {
            for (k++; k < text.length && text[k] !== '`'; k++) if (text[k] === '\\') k++;
        } else if (text[k + 1] === '(' && (c === '$' || ((c === '<' || c === '>') && top !== '"'))) {
            k = closeParen(text, k + 2) - 1;
        } else if (c === '$' && text[k + 1] === '{') {
            open.push('{');
            k++;
        } else if (c === '$' && text[k + 1] === "'" && top !== '"') {
            open.push("$'");
            k++;
        } else if (c === '"') {
            if (top === '"') open.pop();
            else open.push('"');
        } else if (c === "'" && top !== '"') open.push("'");
        else if (c === '}' && top === '{') open.pop();
        else if (
            top === undefined && c === ']' && text[k + 1] === ']' &&
            /[\s)]/.test(text[k - 1]) && /^[\s;&|()<>]?$/.test(text[k + 2] ?? '')
        ) return k;
    }
    return text.length;
}

// `exec {fd}>file` and `: {PATH}<<<x` open a descriptor and store its number in
// the variable named between the braces, so `{HOME}>x` assigns HOME, and
// `{a[HOME=7]}>x` evaluates the subscript as arithmetic too.
const DESCRIPTOR_REDIRECTION = /\{([A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?)\}[<>]/y;

// The shared reader drops the redirection and keeps the `{NAME}` word, which
// bash never runs as a command. A word of that shape without a redirection is a
// command name with literal braces, and no command this hook checks has one, so
// checkSegment() steps over it.
const DESCRIPTOR_WORD = /^\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\}$/;

// `PATH[0]=10` assigns element 0 of PATH, which is PATH itself. The reader takes
// only `NAME=value` as an assignment, so the subscripted form is matched here.
const ELEMENT_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*\[[^\]]*\])\+?=/;

// A leading word that runs nothing, as a NAME=value word runs nothing. Behind
// xargs it is a program instead (`xargs -I{c} {c} push`): xargs starts it with no
// shell in between, so it is not stepped over there.
const steppedOver = (word) => ELEMENT_ASSIGNMENT.test(word) || DESCRIPTOR_WORD.test(word);

// The variable named by each descriptor redirection in the command line.
function descriptorVariableNames(input) {
    const names = new Set();
    walkExpanded(input, (text, i, inDouble) => {
        if (inDouble || text[i] !== '{' || !/^[\s;&|()]?$/.test(text[i - 1] ?? '')) return undefined;
        DESCRIPTOR_REDIRECTION.lastIndex = i;
        const m = DESCRIPTOR_REDIRECTION.exec(text);
        if (m !== null) names.add(m[1]);
        return undefined;
    });
    return [...names];
}

// The names in each `[[ ]]` that compares numbers. Both sides of such a
// comparison are arithmetic, so `[[ x=HOME=1 -eq 1 ]]` assigns HOME. The whole
// span is read from the command line, because the reader splits it at `&&`,
// `||` and parens, which leaves `x=HOME=1 -eq 1` in a segment with no `[[`.
// Every name in a span with a number comparison is taken, whichever side of
// `&&` or `||` it is on, which only refuses more.
function numberTestNames(input) {
    const names = new Set();
    walkExpanded(input.replace(/\\\n/g, ''), (text, i, inDouble) => {
        if (inDouble || !text.startsWith('[[', i) || !/^[\s;&|()]?$/.test(text[i - 1] ?? '') || !/[\s(]/.test(text[i + 2] ?? '')) {
            return undefined;
        }
        const words = tokenize(text.slice(i + 2, closeTest(text, i + 2))).flat();
        // `-v a[HOME=7]` evaluates the subscript, with or without a comparison.
        const read = words.some((w) => NUMBER_COMPARISONS.has(w))
            ? words
            : words.filter((w, k) => words[k - 1] === '-v' && w.includes('[')).map((w) => w.slice(w.indexOf('[')));
        for (const word of read) {
            for (const name of arithmeticTextNames(word)) names.add(name);
        }
        return undefined;
    });
    return [...names];
}

const NUMBER_COMPARISONS = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge']);

// A `declare`, `typeset` or `local` that gives a variable the integer (-i) or
// reference (-n) attribute. After `declare -i n`, `n=HOME=1` is arithmetic and
// assigns HOME; after `declare -n r=HOME`, `r=/tmp` assigns HOME itself. The
// attribute outlives the command that declares it, within the string, so every
// name in a string that declares one is read as assigned (see
// attributeNamedEnvironment()).
const ATTRIBUTE_DECLARATION = /(?<![\w./-])(?:declare|typeset|local)(?:\s+[-+][A-Za-z]+)*?\s+-[A-Za-z]*[in]/;

// True when a command in the string declares such a variable. The declaration
// has to be a command the string runs, so a commit message or a search pattern
// that mentions one is not. `eval`, `source`, `.`, `trap` and a command name
// that is expanded at run time can run text from elsewhere in the string, so
// behind one of those the text of the whole string is searched instead.
function declaresAttribute(command, readings) {
    // Searched at most once, however many commands ask for it.
    let found;
    const anywhere = () => (found ??= readings.some((text) => ATTRIBUTE_DECLARATION.test(text)));
    return tokenize(command).some((words) => {
        const [first, ...args] = commandWords(words);
        if (first === undefined) return false;
        if (['eval', 'source', '.', 'trap'].includes(first) || /[$`{*?]/.test(first)) {
            return anywhere();
        }
        if (!['declare', 'typeset', 'local'].includes(first)) return false;
        for (const a of args) {
            if (a === '--' || !/^[-+]/.test(a)) return false;
            if (/^-[A-Za-z]*[in]/.test(a)) return true;
        }
        return false;
    });
}

// The name HOME, XDG_CONFIG_HOME, PATH or GIT_CONFIG_* in a command string that
// also declares an integer or reference variable, or undefined. A name that is
// only read counts too, which only refuses more. The string is read both as
// typed and as its words with the quotes removed, since bash joins `HOM""E`
// into HOME before the builtin sees it.
function attributeNamedEnvironment(command) {
    const readings = [command, tokenize(command).map((words) => words.join(' ')).join(' ; ')];
    if (!declaresAttribute(command, readings)) return undefined;
    return readings
        .flatMap(arithmeticTextNames)
        .find((name) => CONFIG_HOME_ENV.test(name) || PATH_ENV.test(name) || name.includes('GIT_CONFIG'));
}

// The words that name the project root to a `cd` without spelling its path.
const PROJECT_DIRECTORY_WORDS = new Set(['$CLAUDE_PROJECT_DIR', '${CLAUDE_PROJECT_DIR}']);

function checkoutRoot() {
    const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    try {
        return realpathSync(dir);
    } catch {
        return resolve(dir);
    }
}

// The real path of `target` as far as it exists; a name that does not exist
// resolves as written, so a `cd` that fails to find its directory is not
// taken for one that leaves.
function realPathOf(target) {
    try {
        return realpathSync(target);
    } catch {
        return resolve(target);
    }
}

// The directory change `cmd args` makes, as typed, when it may move the shell
// out of the checkout; null when it is no directory change or one that stays
// inside. It is the shell's spelling of `git -C DIR`, and every operand check
// here resolves paths against the checkout, so `cd /some/dir && git diff -- a.env b`
// passed as two in-tree operands while git ran outside any repository and
// printed both files. A change stays inside only when its one operand is the
// project root (a literal path to it, or `$CLAUDE_PROJECT_DIR`) or a literal
// relative path with no `..` component whose real path is inside the checkout,
// symlinks resolved. Anything not readable as a literal path leaves: no
// operand (HOME), `-` (OLDPWD), an option, a `~`, a `$`, a backtick, a glob,
// and every `popd`, which returns to a directory the string does not name. With
// CDPATH set, bash searches it for a relative name that does not start with
// `./`, so such names leave too.
//
// `changed` is set once an earlier command of the same string has run that is
// neither a directory change nor a plain git read (see treeReader()). The real
// path is read from the disk as it is before the string runs, so
// `ln -s / t && cd t` resolved `t` as a missing name inside the checkout while
// bash followed the link the string had just made. Any earlier command may
// make, rename or replace a directory (`ln -s`, `mv`, `cp -s`, a checkout), so
// after one a relative operand leaves too; the project root, spelled literally
// or as `$CLAUDE_PROJECT_DIR`, still stays.
function directoryChangeLeaves(cmd, args, cdpath, changed = false) {
    if (cmd !== 'cd' && cmd !== 'pushd' && cmd !== 'popd') return null;
    const shown = [cmd, ...args].join(' ');
    if (cmd === 'popd' || args.length !== 1) return shown;
    const target = args[0];
    if (PROJECT_DIRECTORY_WORDS.has(target)) return null;
    if (!target || /^[-+~]/.test(target) || /[$`*?[\\{}!'"]/.test(target)) return shown;
    const root = checkoutRoot();
    if (target.startsWith('/')) return realPathOf(target) === root ? null : shown;
    if (changed || target.split('/').includes('..') || (cdpath && !target.startsWith('./'))) return shown;
    const resolved = realPathOf(join(root, target));
    return resolved === root || resolved.startsWith(`${root}/`) ? null : shown;
}

// The git subcommands settings.json allows that make, rename and remove no
// directory entry. Only the subcommand as git's first word, or behind `-C DIR`
// pairs, counts: any other global option ahead of it, or any other subcommand (`git checkout` writes a
// committed symlink into the tree), is read as one that may.
const TREE_READING_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show']);

function treeReader(cmd, args) {
    let i = 0;
    while (args[i] === '-C') i += 2;
    return cmd === 'git' && TREE_READING_GIT_SUBCOMMANDS.has(args[i]);
}

// The first `-C DIR` among git's global options that may leave the checkout,
// as `git -C DIR` (null when every one stays inside). Each DIR is relative to
// the one before it (`git -C tests -C unit`), and each is read as `cd DIR` is
// (see directoryChangeLeaves()), except that git does not search CDPATH.
// `git -C /tmp diff -- x .env` ran git outside any repository, where it fell
// back to --no-index on its own and printed both files, the same move as
// `cd /tmp && git diff -- x .env`.
function gitDirectoryLeaves(args, changed = false) {
    let base = '';
    for (let i = 0; i < args.length && args[i].startsWith('-'); i += GIT_OPTIONS_WITH_VALUE.includes(args[i]) ? 2 : 1) {
        if (args[i] !== '-C') continue;
        const dir = args[i + 1] ?? '';
        const target = base && !dir.startsWith('/') && !/^[-+~$]/.test(dir) ? `${base}/${dir}` : dir;
        if (directoryChangeLeaves('cd', [target], false, changed) !== null) return `git -C ${dir}`;
        base = target.startsWith('/') || PROJECT_DIRECTORY_WORDS.has(target) ? '' : target;
    }
    return null;
}

// The first operand of `git diff` that names a path outside the checkout
// (symlinks resolved), or undefined. Words before `--` that start with `-` are
// options; everything after `--` is an operand. A word starting with `~` is one
// bash expands to a home folder (`git diff -- ~/.bashrc README.md`). Any other
// word is read as a path from the project root, so `../x` and `a/../../x` count
// as well as `/x`: from a folder below the root a `..` climbs out no sooner, so
// `cd tests && git diff ../README.md` is refused (run it from the root), never
// read as inside. A revision (`HEAD~1`, `main..feature`) resolves inside.
function diffOperandOutside(rest) {
    const root = checkoutRoot();
    let options = true;
    for (const a of rest) {
        if (options && a === '--') {
            options = false;
            continue;
        }
        if (options && a.startsWith('-')) continue;
        // `$HOME/x` and `${HOME}/x` are `~/x` once bash has expanded them. `$PWD`,
        // `$OLDPWD` and `$TMPDIR` expand to a path that read literally looks
        // inside: `$PWD/../x` climbs out, and an unset one leaves `/x`.
        if (a.startsWith('~') || /^\$\{?(?:HOME|PWD|OLDPWD|TMPDIR)\b/.test(a)) return a;
        const real = realPathOf(resolve(root, a));
        if (real !== root && !real.startsWith(`${root}/`)) return a;
    }
    return undefined;
}

// git's global options whose value is the next word.
const GIT_OPTIONS_WITH_VALUE = ['-C', '-c', '--namespace', '--config-env', '--attr-source'];

// The git subcommands that run a command they are given, and where it stands.
// `options` are the long options whose value is the command, and `letter` is the
// short form of the first. `valueLetters` are the short options that take the
// rest of their word as a value, so the `x` in `git rebase -sfix` is no -x. With
// `verb`, every word after that verb is the command. filter-branch's
// --subdirectory-filter is not listed: its value is a directory.
export const GIT_COMMAND_RUNNERS = {
    rebase: { options: ['--exec'], letter: 'x', valueLetters: 'sXCSr' },
    difftool: { options: ['--extcmd'], letter: 'x', valueLetters: 'tSGOUlMCBX' },
    'filter-branch': {
        options: [
            '--setup', '--env-filter', '--tree-filter', '--index-filter', '--parent-filter', '--msg-filter',
            '--commit-filter', '--tag-name-filter',
        ],
    },
    bisect: { verb: 'run' },
    submodule: { verb: 'foreach' },
};

/**
 * The shell text of each command these git arguments ask git to run (see
 * GIT_COMMAND_RUNNERS), or an empty list. A long option counts in any
 * abbreviation, since git accepts those, and a short one also inside a cluster
 * (`-ix CMD`) or with its value attached (`-xCMD`). After a verb the first word
 * is read as shell text and the later ones as its arguments, as
 * `git submodule foreach` runs them, so a `;` inside an argument starts no command.
 */
function commandsGitRuns(args) {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += GIT_OPTIONS_WITH_VALUE.includes(args[i]) ? 2 : 1;
    const sub = args[i];
    if (sub === undefined || !Object.hasOwn(GIT_COMMAND_RUNNERS, sub)) return [];
    const { verb, options, letter, valueLetters } = GIT_COMMAND_RUNNERS[sub];
    const rest = args.slice(i + 1);
    if (verb !== undefined) {
        const at = rest.findIndex((a) => !a.startsWith('-'));
        if (rest[at] !== verb) return [];
        // The verb's own options, such as --recursive, come before the command.
        const from = rest.findIndex((a, k) => k > at && !a.startsWith('-'));
        if (from === -1) return [];
        const quoted = rest.slice(from + 1).map((a) => `'${a.replaceAll("'", "'\\''")}'`);
        return [[rest[from], ...quoted].join(' ')];
    }
    const commands = [];
    for (let k = 0; k < rest.length && rest[k] !== '--'; k++) {
        spend();
        const a = rest[k];
        let attached;
        if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            const name = eq === -1 ? a : a.slice(0, eq);
            if (!options.some((option) => option.startsWith(name))) continue;
            attached = eq === -1 ? '' : a.slice(eq + 1);
        } else {
            const at = letter !== undefined && a.startsWith('-') ? a.indexOf(letter) : -1;
            if (at === -1 || [...a.slice(1, at)].some((c) => valueLetters.includes(c))) continue;
            attached = a.slice(at + 1);
        }
        commands.push(attached || (rest[++k] ?? ''));
    }
    return commands;
}

function checkGit(args, inlineEnv = {}, exported = {}) {
    // Walk global options to find the subcommand, vetting `-c key=value`.
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
        const a = args[i];
        let configKey = null;
        if (a === '-c' || a === '--config-env') configKey = (args[i + 1] ?? '').split('=')[0];
        else if (a.startsWith('--config-env=')) configKey = a.slice(13).split('=')[0];
        if (configKey !== null && RISKY_GIT_CONFIG.test(configKey)) {
            return block(`Blocked: \`git ${a} ${configKey}=...\` could redirect pushes or credentials.`);
        }
        if (configKey !== null && EXEC_GIT_CONFIG.test(configKey)) {
            return block(`Blocked: \`git ${a} ${configKey}=...\` makes git run a program or read other config.`);
        }
        // `-c` is read at the same scope as the GIT_CONFIG_* env in
        // .claude/settings.json and wins over it, so `-c safe.bareRepository=all`
        // would switch that protection off: git would load a bare repository a
        // branch committed and run its diff.*.textconv program. git reads the
        // section name in any case.
        if (configKey !== null && /^safe\./i.test(configKey)) {
            return block(
                `Blocked: \`git ${a} ${configKey}=...\` overrides the safe.* setting in .claude/settings.json ` +
                    'that stops a committed repository folder from running a program. Run git without it.'
            );
        }
        // `--shallow-file PATH` reads PATH as the shallow list, and git's error
        // quotes the first line it cannot parse, so `--shallow-file .env`
        // prints it. Ordinary work never needs it.
        if (a === '--shallow-file' || a.startsWith('--shallow-file=')) {
            return block('Blocked: `git --shallow-file` reads a chosen file (e.g. .env) and quotes it in its error.');
        }
        if (a.startsWith('--exec-path=')) {
            return block('Blocked: `git --exec-path=DIR` runs git commands from another directory.');
        }
        // safe.bareRepository=explicit (.claude/settings.json) refuses a bare
        // repository git discovers, but allows one that is named, and naming
        // one is what --git-dir and --bare (--git-dir=.) do: a bare repository
        // committed into a branch then runs the diff.x.textconv program its
        // config names on `git --git-dir=evil log -p`. --work-tree compares
        // tracked paths against another directory, a read outside the checkout.
        if (/^--(git-dir|work-tree)(=|$)|^--bare$/.test(a)) {
            return block(
                `Blocked: \`git ${a}\` points git at another repository or working tree, ` +
                    'whose config can name a program to run; run git from the checkout without it.'
            );
        }
        // Options whose value is the next word. Without --attr-source here,
        // `git --attr-source HEAD -c safe.bareRepository=all log -p` stopped at
        // HEAD and never checked the -c after it.
        i += GIT_OPTIONS_WITH_VALUE.includes(a) ? 2 : 1;
    }
    const sub = args[i];
    const rest = args.slice(i + 1);

    // `NAME+=` appends nothing but keeps NAME's earlier value (`PAGER='sh -c x'; PAGER+= git log`
    // runs `sh -c x`), and that value is not known here: riskyEnv() reads a value of null as unknown.
    const env = Object.fromEntries(
        Object.entries({ ...exported, ...inlineEnv }).map(([k, v]) => [k, k.endsWith('+') && v === '' ? null : v])
    );
    const homeKey = Object.keys(inlineEnv).find((k) => CONFIG_HOME_ENV.test(k));
    if (homeKey !== undefined) return blockConfigHome(`${homeKey}=${inlineEnv[homeKey]} git`);
    if (sub === 'push') {
        const pushKey = Object.keys(env).find((k) => /^(GIT_CONFIG_|GIT_SSH)/i.test(k));
        if (pushKey) return block(`Blocked: \`git push\` with ${pushKey}= could redirect the push.`);
    }
    const envKey = riskyEnv(env);
    if (envKey) {
        return block(
            `Blocked: \`git\` with ${envKey} set; it can make git run a program, write a file or read another repository/config. ` +
                'Only GIT_AUTHOR_*/GIT_COMMITTER_* identity and PAGER/GIT_PAGER/GIT_EDITOR=cat|true are allowed.'
        );
    }
    const refused = args.find((a) => REFUSED_GIT_OPTION.test(a)) ?? (sub === 'grep' ? rest.find((a) => /^-[a-zA-Z]*O/.test(a)) : undefined);
    if (refused !== undefined) {
        return block(
            `Blocked: \`git ${sub ?? ''} ${refused}\` writes a file, reads outside the repository or runs a program. ` +
                'Read the output on stdout instead (pipe it, or use the Write tool to save it).'
        );
    }
    // `git diff /dev/null .env` (or `-- /dev/null .env`): with a path outside the
    // repository among its operands git falls back to --no-index on its own and
    // prints the files, with no flag for the --no-index check above to see.
    if (sub === 'diff') {
        const outside = diffOperandOutside(rest);
        if (outside !== undefined) {
            return block(
                `Blocked: \`git diff ${outside}\` names a path outside this checkout; git then falls back to --no-index on its own ` +
                    'and prints the files it is given (`git diff /dev/null .env`). Name paths inside the checkout.'
            );
        }
    }
    if (GIT_UPLOAD_PACK_SUBCOMMANDS.has(sub)) {
        const program = rest.find(
            (a) =>
                GIT_UPLOAD_PACK_OPTION.test(a) ||
                ((sub === 'ls-remote' || sub === 'archive') && GIT_EXEC_OPTION.test(a)) ||
                ((sub === 'clone' || sub === 'ls-remote') && GIT_SHORT_UPLOAD_PACK.test(a))
        );
        if (program !== undefined) {
            return block(
                `Blocked: \`git ${sub} ${program}\` runs the program it names (--upload-pack, --exec, clone/ls-remote -u). ` +
                    'Use plain `git fetch [remote]`.'
            );
        }
    }
    if (sub === 'push') return checkGitPush(rest);
    if (Object.hasOwn(DISCARD_VALUE_LETTERS, sub)) return checkGitDiscard(sub, rest);
    if (sub === 'remote') return checkGitRemote(rest);
    if (sub === 'config') return checkGitConfig(rest);
    return null;
}

// The subcommands checkGitDiscard() reads, each with its short options that take
// the rest of their word as a value (the `f` in `git checkout -bfix` is no -f).
const DISCARD_VALUE_LETTERS = { reset: /(?!)/, clean: /e/, checkout: /[bB]/, switch: /[cC]/, restore: /s/ };

// Pathspecs that name a whole folder tree rather than a chosen file.
const WHOLE_TREE = new Set(['.', './', ':/', ':/.', '*', './*', ':/*']);
// The same for any number of levels up: `..`, `../`, `../..`.
const PARENT_TREE = /^(\.\.\/)*\.\.\/?$/;

/**
 * Commands that throw away uncommitted or untracked files, which git cannot
 * bring back. Long options are read by prefix, as git accepts them.
 */
function checkGitDiscard(sub, rest) {
    const end = rest.indexOf('--');
    const options = end === -1 ? rest : rest.slice(0, end);
    const long = (name, shortest) => options.some((a) => a.length >= shortest.length && name.startsWith(a));
    const short = (letter) =>
        options.some((a) => /^-[a-zA-Z]/.test(a) && a.slice(1).split(DISCARD_VALUE_LETTERS[sub])[0].includes(letter));
    const advice = 'Commit or `git stash -u` first, or name the one file you mean (`git restore FILE`).';
    const discards = (what) => block(`Blocked: \`git ${what}\` throws away uncommitted work. ${advice}`);
    if (sub === 'reset') return long('--hard', '--h') ? discards('reset --hard') : null;
    if (sub === 'clean') {
        const forced = (short('f') || long('--force', '--f')) && !short('n') && !long('--dry-run', '--d');
        return forced ? block(`Blocked: \`git clean -f\` deletes untracked files for good; \`git clean -n\` lists them. ${advice}`) : null;
    }
    if (sub === 'switch') {
        const forced = short('f') || long('--force', '--f') || long('--discard-changes', '--di');
        return forced ? discards('switch --force') : null;
    }
    if (sub === 'checkout' && (short('f') || long('--force', '--f'))) return discards('checkout --force');
    if (!rest.some((a) => WHOLE_TREE.has(a) || PARENT_TREE.test(a))) return null;
    const indexOnly = sub === 'restore' && (short('S') || long('--staged', '--st')) && !short('W') && !long('--worktree', '--w');
    return indexOnly ? null : block(`Blocked: \`git ${sub}\` of the whole tree throws away uncommitted work. ${advice}`);
}

/** Writes to push-redirecting config keys (`git config remote.origin.url ...`). */
function checkGitConfig(rest) {
    // Only flags that pick a read mode. --show-origin/--show-scope are display
    // modifiers: `git config --show-scope remote.origin.url URL` still writes.
    const readOnly = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'];
    if (rest.some((a) => readOnly.includes(a))) return null;

    // Collect positionals, skipping the values of options that take one
    // (`git config -f .git/config remote.origin.url <url>`).
    const valueFlags = ['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url'];
    const positionals = [];
    for (let k = 0; k < rest.length; k++) {
        const a = rest[k];
        if (valueFlags.includes(a)) k++;
        else if (!a.startsWith('-')) positionals.push(a);
    }

    // Modern syntax: `git config set|unset|replace-all|... <key> [value]`.
    const verbs = ['set', 'unset', 'replace-all', 'add', 'rename-section', 'remove-section', 'edit'];
    const readVerbs = ['get', 'list'];
    let modifies = false;
    const verbRenames = positionals[0] === 'rename-section';
    if (positionals.length && readVerbs.includes(positionals[0])) return null;
    if (positionals.length && verbs.includes(positionals[0])) {
        if (positionals[0] === 'edit') {
            return block('Blocked: `git config edit` could redirect pushes or credentials.');
        }
        positionals.shift();
        modifies = true;
    }
    const key = positionals[0];
    // Legacy syntax: a write is `key value`, or --unset/--add/--replace-all/section edits.
    modifies =
        modifies ||
        positionals.length > 1 ||
        rest.some((a) => /^--(unset|unset-all|add|replace-all|remove-section|rename-section)$/.test(a));
    if (key !== undefined && RISKY_GIT_CONFIG.test(key) && modifies) {
        return block(`Blocked: \`git config ${key}\` write could redirect pushes or credentials.`);
    }
    // Section renames move settings between names: check both the old and the new
    // section (`git config rename-section foo remote.origin` adopts foo.pushurl).
    const renames = verbRenames || rest.includes('--rename-section');
    if (renames && positionals.some((p) => RISKY_GIT_CONFIG.test(`${p}.x`))) {
        return block('Blocked: `git config rename-section` involving a remote/url/credential section could redirect pushes.');
    }
    if (rest.includes('--edit') || rest.includes('-e')) {
        return block('Blocked: `git config --edit` could redirect pushes or credentials.');
    }
    return null;
}

// Long `git push` options that force, mirror, delete or redirect. git accepts any
// unambiguous abbreviation of a long option (`--force-w`, `--del`, `--mirr`), so a
// word that is a prefix of one of these is refused, not just the full spelling.
const PUSH_DANGER = [
    ['--force', 'force push'], ['--force-with-lease', 'force push'], ['--force-if-includes', 'force push'],
    ['--mirror', '`git push --mirror` overwrites the remote'], ['--delete', 'deleting remote refs'],
    ['--prune', 'deleting remote refs (--prune)'], ['--repo', '`git push --repo` redirects the push; name the remote `origin` instead'],
];

function checkGitPush(rest) {
    const positionals = [];
    for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (['-o', '--push-option', '--receive-pack', '--exec'].includes(a)) {
            i++;
            continue;
        }
        if (a.startsWith('--') && a.length > 2) {
            const name = a.split('=')[0];
            const hit = name.length >= 3 ? PUSH_DANGER.find(([full]) => full.startsWith(name)) : undefined;
            if (hit) return block(`Blocked: \`git push ${a}\`: ${hit[1]}.`);
        } else if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
            return block('Blocked: force push (-f).');
        } else if (/^-[a-zA-Z]*d[a-zA-Z]*$/.test(a)) {
            return block('Blocked: `git push -d` deletes remote refs.');
        } else if (!a.startsWith('-')) positionals.push(a);
    }
    const [remote, ...refspecs] = positionals;
    if (remote === undefined) {
        return block('Blocked: `git push` without an explicit remote; use `git push origin <branch>`.');
    }
    if (remote !== 'origin') {
        return block(`Blocked: \`git push ${remote}\`; only the \`origin\` remote may be pushed to.`);
    }
    if (refspecs.some((r) => r.startsWith('+'))) {
        return block('Blocked: force push via "+" refspec.');
    }
    if (refspecs.some((r) => r.startsWith(':'))) {
        return block('Blocked: `git push origin :ref` deletes a remote ref.');
    }
    return null;
}

function checkGitRemote(rest) {
    const sub = rest[0];
    const flags = [];
    const plain = [];
    for (let k = 1; k < rest.length; k++) {
        const a = rest[k];
        if (a.startsWith('-')) {
            flags.push(a);
            if (['-t', '-m', '--track', '--master'].includes(a)) k++; // option takes a value
        } else plain.push(a);
    }
    const [name, url] = plain;
    const originHint =
        '`origin` is https://github.com/Danathar/openaudible-autoupdate; it must not be removed, renamed or re-pointed.';

    // Anything that could remove, replace or re-point `origin` would defeat the
    // "push only to origin" rule (`git push origin` would then reach another repo).
    if (['remove', 'rm', 'rename'].includes(sub) && plain.includes('origin')) {
        return block(`Blocked: \`git remote ${sub}\` involving origin. ${originHint}`);
    }
    if (sub === 'add' && name === 'origin' && !isTarget(url ?? '')) {
        return block(`Blocked: \`git remote add origin\` with a URL that is not this repository. ${originHint}`);
    }
    if (sub !== 'set-url') return null;
    if (url === undefined) return null;
    const push = flags.includes('--push');
    if (push && url !== 'DISABLE' && !(name === 'origin' && isTarget(url))) {
        return block(
            `Blocked: \`git remote set-url --push ${name}\` to a real URL. ` +
                'Use `DISABLE`, or the Danathar/openaudible-autoupdate URL for origin.'
        );
    }
    if (name === 'origin' && !isTarget(url)) {
        return block(`Blocked: \`origin\` may only point at https://github.com/Danathar/openaudible-autoupdate.`);
    }
    return null;
}

// ---------------------------------------------------------------------------
// node --test
// ---------------------------------------------------------------------------

// `node --test` is pre-approved in .claude/settings.json, but node options load
// and run any code (`--import`, `--require`/`-r`, `--loader`, a module
// `--test-reporter`, `--test-global-setup`, `--experimental-config-file`) or
// write files (`--test-reporter-destination=FILE`, `--cpu-prof-dir`,
// `--redirect-warnings`). In test mode only the test-runner options below are
// allowed; everything else, and any NODE_* variable such as NODE_OPTIONS, is
// refused. Value: null = any value, RegExp = the value must match.
const NODE_TEST_OPTIONS = {
    '--test': false,
    '--test-only': false,
    '--watch': false,
    '--test-force-exit': false,
    '--experimental-test-coverage': false,
    '--no-warnings': false,
    '--enable-source-maps': false,
    '--test-name-pattern': null,
    '--test-skip-pattern': null,
    '--test-coverage-include': null,
    '--test-coverage-exclude': null,
    '--test-concurrency': /^\d+$/,
    '--test-timeout': /^\d+$/,
    '--test-shard': /^\d+\/\d+$/,
    '--test-isolation': /^(process|none)$/,
    '--experimental-test-isolation': /^(process|none)$/,
    '--test-coverage-lines': /^\d+(\.\d+)?$/,
    '--test-coverage-branches': /^\d+(\.\d+)?$/,
    '--test-coverage-functions': /^\d+(\.\d+)?$/,
    '--test-reporter': /^(spec|tap|dot|junit|lcov)$/,
    '--test-reporter-destination': /^(stdout|stderr)$/,
};

function checkNode(cmd, args, env) {
    const envKey = Object.keys(env).find((k) => /^NODE_/.test(k) && !SAFE_ENV.has(k));
    if (envKey) {
        return block(`Blocked: \`${cmd}\` with ${envKey} set; NODE_OPTIONS and other NODE_* variables can load code or write files.`);
    }
    if (!args.includes('--test')) return null; // not the pre-approved test runner; Claude Code asks
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith('-') || a === '-' || a === '--') continue; // test files / patterns
        const eq = a.indexOf('=');
        const name = eq === -1 ? a : a.slice(0, eq);
        const rule = Object.hasOwn(NODE_TEST_OPTIONS, name) ? NODE_TEST_OPTIONS[name] : undefined;
        let ok = rule !== undefined;
        if (ok && rule === false) ok = eq === -1;
        else if (ok) {
            const value = eq === -1 ? args[++i] : a.slice(eq + 1);
            ok = value !== undefined && (rule === null || rule.test(value));
        }
        if (!ok) {
            return block(
                `Blocked: \`${cmd} --test ... ${a}\`; only test-runner options (name/skip pattern, concurrency, timeout, shard, ` +
                    'isolation, coverage, --watch, --test-only, reporters spec|tap|dot|junit|lcov to stdout|stderr) are allowed. ' +
                    'Other node options can run code (--import, --require, --loader, module reporters) or write files.'
            );
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Updater / host-modifying commands
// ---------------------------------------------------------------------------

const PRIVILEGE = new Set(['sudo', 'doas', 'pkexec', 'run0', 'su', 'runuser']);
const DNF = new Set(['dnf', 'dnf5', 'dnf-3', 'yum', 'microdnf']);
const CONTAINER_ENTER = new Set(['distrobox', 'distrobox-enter', 'distrobox-host-exec', 'toolbox']);
const CONTAINER_ENGINES = new Set(['podman', 'docker', 'nerdctl']);
// Words a wrapper (env, timeout, xargs, ...) can hide; we look through the wrapper to them.
const LOOKTHROUGH = new Set([
    'gh', 'git', 'node', 'nodejs', ...SHELLS, 'eval', 'source', 'bats', 'rpm', 'rpm-ostree', 'bootc', 'pkcon', 'systemctl', 'systemd-run',
    ...PRIVILEGE, 'flatpak-spawn', ...DNF, ...CONTAINER_ENTER, ...CONTAINER_ENGINES,
]);

/** True if a tokenized segment names the updater as an argument or reads it with `<`. */
function segmentReadsUpdater(seg) {
    return seg.some(mayNameScript) || (seg.stdinFrom !== undefined && mayNameScript(seg.stdinFrom));
}

/** True if a command line (a substitution body) reads or names the updater. */
function readsUpdater(commandLine) {
    return tokenize(commandLine).some(segmentReadsUpdater);
}

/**
 * The updater named in a bats argument, in any spelling bats accepts: an
 * operand, `--opt=FILE` (--setup-suite-file=, --formatter=, ...) or a short
 * option with its value attached (`-F./openaudible-autoupdate.sh`).
 */
function batsUpdaterArg(args) {
    return args.find((a) => {
        const eq = a.indexOf('=');
        return mayNameScript(a) || (a.startsWith('--') && eq !== -1 && mayNameScript(a.slice(eq + 1))) ||
            (/^-[^-]/.test(a) && mayNameScript(a.slice(2)));
    });
}

// The file shapes that hold secrets, matched on the last part of the path:
// .env files, .netrc, keys, SSH private keys, git's plain-text credential
// store (`.git-credentials`, and `git/credentials` under the XDG config
// folder), the saved logins of gh, docker and podman (`gh/hosts.yml`,
// `.docker/config.json`, `containers/auth.json`), and the home-folder
// credential stores of npm (`.npmrc`), AWS (`.aws/credentials`), kubectl
// (`.kube/config`) and Google Cloud
// (`gcloud/application_default_credentials.json`).
const SECRET_FILE = /^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|.*\.(?:pem|key|priv)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)$/i;
const SECRET_PATH =
    /(?:^|\/)(?:gh\/hosts\.ya?ml|\.docker\/config\.json|containers\/auth\.json|git\/credentials|\.aws\/credentials|\.kube\/config|gcloud\/application_default_credentials\.json)$/i;

// A stdin target that is a number: `<&3` or the fd move `<&3-` (or a file named 3); fd 0 is stdin itself.
const DUP_FD = /^(?!0+-?$)\d+-?$/;
const VARIABLE_LOGIN = /^(?:hosts\.ya?ml|config\.json|auth\.json)$/i;

/** Whether a word names a secret file, also with a trailing `*`. */
function namesSecretFile(word) {
    const path = String(word).replace(/\*+$/, '');
    // `$GH_CONFIG_DIR/hosts.yml`, `${DOCKER_CONFIG}/config.json`: the variable may be the
    // gh, docker or podman folder, so those login names are refused behind a `$VAR/` folder.
    const afterVar = VARIABLE_FOLDER.test(path) ? path.replace(VARIABLE_FOLDER, '') : null;
    return SECRET_FILE.test(basename(path)) || SECRET_PATH.test(path) ||
        (afterVar !== null && VARIABLE_LOGIN.test(afterVar));
}

// A leading `$VAR/` or `${VAR}/` folder (`$CLAUDE_PROJECT_DIR/tests/unit`):
// the rest of the word is still read as typed, so `$HOME/.ssh/id_rsa` names a key.
const VARIABLE_FOLDER = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})\//;

/**
 * Whether bash may expand this word into a name it does not show: it holds
 * `$` or a backtick (past a leading `$VAR/` folder), or a glob character in
 * its last part that a literal ending in `endings` (on a name that is not a
 * dotfile) does not bound.
 */
function expandsUnseen(word, endings) {
    if (/[$`]/.test(word.replace(VARIABLE_FOLDER, ''))) return true;
    const name = basename(word);
    if (!/[*?[]/.test(name)) return false;
    return name.startsWith('.') || !endings.test(name);
}

/**
 * shellcheck, bats, `bash -n` and `git log --stdin` are pre-approved in
 * .claude/settings.json or by prefix, and each prints lines of the files it
 * reads: shellcheck quotes each line it flags, bats and `bash -n` the line
 * they cannot parse, `git log --stdin` each line it cannot read as a revision.
 * So none of them may read a secret file: not as an operand, an option's
 * `=VALUE`, a short option's attached value (`-F./x`), nor on stdin (`< .env`).
 * A word bash expands first (`$F`, `$(...)`, `.e*`) names no file this hook
 * can see, so it is refused too: always on stdin, and for the arguments when
 * `endings` is given (the literal file endings a glob may stop at). `skip`
 * names the arguments that are not files (a bats `-f REGEX`).
 */
function checkSecretFileRead(what, args, stdinFrom, endings, skip = new Set()) {
    // The reader keeps only the last input redirection, so `3<.env <&3` leaves stdinFrom '3' and
    // the file opened on fd 3 is not seen: any duplication of another fd onto stdin is refused.
    if (stdinFrom !== undefined && DUP_FD.test(stdinFrom)) {
        return block(
            `Blocked: \`${what}\` reading its input from \`<&${stdinFrom}\`, a file descriptor opened on a file this hook ` +
                `cannot see (\`${stdinFrom}<.env <&${stdinFrom}\`); ${what} prints lines of its input. Redirect the file itself.`
        );
    }
    const words = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (skip.has(i)) continue;
        let value = a;
        if (/^--[^=]+=/.test(a)) value = a.slice(a.indexOf('=') + 1);
        else if (/^-[^-]./.test(a)) words.push([a.slice(2), undefined]);
        words.push([value, endings]);
    }
    if (stdinFrom !== undefined) words.push([stdinFrom, endings ?? /\.(?:sh|bash)$/]);
    for (const [word, ends] of words) {
        spend();
        // expandBraces() stops at MAX_BRACE_FORMS words, so a word that reaches it
        // may have forms past the cut that this check never sees.
        const forms = expandBraces(word);
        if (forms === null || forms.length >= MAX_BRACE_FORMS) {
            return block(`Blocked: \`${what} ${word}\` has more brace forms than this hook reads.`);
        }
        // The reader turns a process substitution `<(cmd)` into this word and checks its body alone,
        // so what the checker reads through it (`shellcheck <(<.env)`) is not seen here.
        if (word === '/dev/fd/N') {
            return block(
                `Blocked: \`${what}\` reading a process substitution, whose output bash feeds to ${what}; it may ` +
                    `come from a file that can hold secrets, and ${what} prints lines of its input. Name each file.`
            );
        }
        if (ends !== undefined && (expandsUnseen(word, ends) || forms.some((f) => expandsUnseen(f, ends)))) {
            return block(
                `Blocked: \`${what}\` reading \`${word}\`, a word bash expands before ${what} reads it ($VAR, $(...), ` +
                    'backticks, or a glob not ending in a literal file ending); it may name a file that can hold secrets, ' +
                    `and ${what} prints lines of the files it reads. Name each file.`
            );
        }
        if (namesSecretFile(word) || forms.some(namesSecretFile)) {
            return block(
                `Blocked: \`${what}\` reading \`${word}\`, a file that can hold secrets (.env, .netrc, keys, a saved ` +
                    `login); ${what} prints lines of the files it reads. Leave that file out.`
            );
        }
    }
    return null;
}

// A leading `$CLAUDE_PROJECT_DIR` or `${CLAUDE_PROJECT_DIR}`: the checkout root, spelled as a variable.
const PROJECT_FOLDER = /^\$(?:CLAUDE_PROJECT_DIR|\{CLAUDE_PROJECT_DIR\})(?=\/|$)/;

/**
 * Whether a file word handed to a pre-approved checker may name a file outside
 * the checkout, symlinks resolved. A name list of secret files can never be
 * complete (`~/.pypirc` holds the PyPI upload token and is on none of them),
 * so where the file sits is checked as well as what it is called. A word is
 * read from the project root, so `../x` and `/tmp/x` leave. A leading `~`, or a
 * leading `$` other than `$CLAUDE_PROJECT_DIR` (`$HOME/x`), names a folder this
 * hook cannot place, so it leaves too. Each brace form is read. A wildcard in
 * a folder part leaves (it may match a symlink to a folder outside); one in the
 * last part is matched against the folder's entries, and each match is read.
 * `relative` false says the shell may not be in the checkout (an earlier `cd`
 * or the session's own folder), so only an absolute or `$CLAUDE_PROJECT_DIR`
 * word can stay inside.
 */
function checkerPathLeaves(word, relative = true) {
    const root = checkoutRoot();
    const inside = (path) => {
        const real = realPathOf(path);
        return real === root || real.startsWith(`${root}/`);
    };
    // expandBraces() stops at MAX_BRACE_FORMS words, so forms past the cut are not seen.
    const forms = expandBraces(word);
    if (forms === null || forms.length >= MAX_BRACE_FORMS) return true;
    for (const form of forms) {
        spend();
        let path = form;
        const project = PROJECT_FOLDER.exec(form);
        if (project !== null) path = `.${form.slice(project[0].length)}`;
        else if (/^[~$]/.test(form) || (!relative && !form.startsWith('/'))) return true;
        const slash = path.lastIndexOf('/');
        const folder = slash === -1 ? '.' : path.slice(0, slash) || '/';
        const name = path.slice(slash + 1);
        if (/[*?[]/.test(folder)) return true;
        const dir = resolve(root, folder);
        if (!inside(dir)) return true;
        if (!/[*?[]/.test(name)) {
            if (!inside(join(dir, name))) return true;
            continue;
        }
        let entries = [];
        try {
            entries = readdirSync(dir);
        } catch {
            // No folder to list: bash passes the pattern on as typed, a name inside.
        }
        for (const entry of entries) {
            spend();
            if (globMatch(name, entry) && !inside(join(dir, entry))) return true;
        }
    }
    return false;
}

/**
 * shellcheck and `bash -n` are pre-approved by prefix and print lines of the
 * files they read (shellcheck quotes each line it flags, `bash -n` the line it
 * cannot parse), so every file word they get must stay inside the checkout:
 * each operand, each option's `=VALUE` and each word after an option (a value
 * such as `-s bash` reads as a name inside), every word after `--`, and every
 * input redirection target (`bash -n <../x` reads its program from stdin).
 * `-`, /dev/null and a descriptor number name no file. Runs after the
 * secret-file checks, so those keep their own reasons.
 */
function checkerOutsideRefusal(what, args, stdinFrom, inputs, state) {
    const relative = state.leftCheckout === undefined && state.sessionOutside === undefined;
    const words = [];
    let options = true;
    for (const a of args) {
        if (options && a === '--') options = false;
        else if (options && /^--[^=]+=/.test(a)) words.push(a.slice(a.indexOf('=') + 1));
        else if (!options || !a.startsWith('-')) words.push(a);
    }
    for (const target of [stdinFrom, ...(inputs ?? [])]) {
        if (target !== undefined && target !== '-' && target !== '/dev/null' && !/^\d+-?$/.test(target)) words.push(target);
    }
    const outside = words.find((word) => checkerPathLeaves(word, relative));
    if (outside === undefined) return null;
    return block(
        `Blocked: \`${what}\` reading \`${outside}\`, a file that may sit outside this checkout (an absolute path, ` +
            'a `..` step, `~`, a `$VAR` folder, or a relative name after a `cd` out of the checkout); ' +
            `${what} prints lines of the files it reads, and no list of secret file names covers every file outside ` +
            '(`~/.pypirc` holds an upload token). Name files inside the checkout, relative to its root or under ' +
            '`$CLAUDE_PROJECT_DIR`.'
    );
}

// shellcheck's short options that take a value. In a cluster the value is the
// rest of the word, so `-xa` is `-x -a` but `-sa` is `-s a` and `-Ca` is `-C a`.
const SHELLCHECK_VALUE_LETTERS = 'iefoPsSWC';
// The long spelling of `-a`. shellcheck accepts any unambiguous prefix of a
// long option, and `--ch` is already one (the only other `--c` option is
// `--color`), so every prefix from `--ch` to the whole name is the same option.
const SHELLCHECK_CHECK_SOURCED = '--check-sourced';

/** Whether one shellcheck word turns on --check-sourced (`-a`), in any spelling shellcheck accepts. */
function turnsOnCheckSourced(word) {
    if (word.startsWith('--')) {
        const name = word.split('=', 1)[0];
        return name.length >= 4 && SHELLCHECK_CHECK_SOURCED.startsWith(name);
    }
    if (!word.startsWith('-') || word === '-') return false;
    for (const letter of word.slice(1)) {
        if (letter === 'a') return true;
        if (SHELLCHECK_VALUE_LETTERS.includes(letter)) return false;
    }
    return false;
}

/**
 * `shellcheck --check-sourced` (`-a`, `-xa`, `--check-sou`) reports every
 * finding in each file a script sources and quotes the line, and the script
 * needs no file on disk: `shellcheck -x -a - <<<'source ./.env'` prints .env
 * back, and so does a script inside the checkout that sources a file the hook
 * cannot see before shellcheck opens it. No operand names that file, so the
 * option itself is refused. `-x` alone only follows a source to resolve names
 * and prints nothing from it, so it stays allowed. Options after `--` are
 * file names.
 */
function checkSourcedRefusal(args) {
    for (const a of args) {
        if (a === '--') break;
        if (!turnsOnCheckSourced(a)) continue;
        return block(
            `Blocked: \`shellcheck ${a}\` turns on --check-sourced, which reports on every file a script sources and ` +
                'quotes its lines, and the sourced file is named only inside the script text ' +
                "(`shellcheck -x -a - <<<'source ./.env'` prints .env). Lint without -a; `-x` on its own is not refused."
        );
    }
    return null;
}

/**
 * shellcheck splits SHELLCHECK_OPTS and puts its words in front of its own
 * arguments, operands included, so `SHELLCHECK_OPTS=-a shellcheck x` turns on
 * --check-sourced and `SHELLCHECK_OPTS=./.env shellcheck x` lints .env, while
 * the argument list this hook reads names neither. The Bash tool's shell also
 * keeps an assignment for the calls after it. So wherever the name is
 * assigned (in front of any command, through `env`, as a statement of its
 * own or with export/declare/...), its value is read as shellcheck words: a
 * word bash expands first, --check-sourced, a secret file or a file outside
 * the checkout is refused. `SHELLCHECK_OPTS=-x` stays allowed.
 */
function shellcheckOptsRefusal(value, state) {
    if (/[$`]/.test(value)) {
        return block(
            `Blocked: \`SHELLCHECK_OPTS=${value}\` holds a word bash expands first; shellcheck adds the words of ` +
                'SHELLCHECK_OPTS to its own arguments, so this hook cannot see what it would read. Spell the value out.'
        );
    }
    const words = value.split(/\s+/).filter((w) => w !== '');
    const r = checkSourcedRefusal(words) ??
        checkSecretFileRead('shellcheck', words, undefined, /\.(?:sh|bash|bats)$/) ??
        checkerOutsideRefusal('shellcheck', words, undefined, [], state);
    if (!r) return null;
    return { ...r, reason: `SHELLCHECK_OPTS adds its words to every later shellcheck's arguments. ${r.reason}` };
}

const SHELLCHECK_OPTS_ENV = /^SHELLCHECK_OPTS\+?$/;

/** shellcheckOptsRefusal() for a SHELLCHECK_OPTS (or `SHELLCHECK_OPTS+`) among a segment's NAME=value words, or null. */
function shellcheckOptsInline(inlineEnv, state) {
    for (const [name, value] of Object.entries(inlineEnv)) {
        if (!SHELLCHECK_OPTS_ENV.test(name)) continue;
        const r = shellcheckOptsRefusal(value, state);
        if (r) return r;
    }
    return null;
}

// A named fd word (`{fd}`, `{a[1]}`) right before a redirection, starting a word.
const NAMED_FD_BEFORE = /(?:^|[ \t\n;&|()])\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\}$/;

/**
 * The target of every input redirection (`<`, `<&`, `<>`) in a command line
 * that holds one with an fd number or a named fd (`4<x.sh`, `0<.env`, `3<>f`,
 * `4<&3`, `{fd}<x.sh`), or null when it holds none. The reader keeps only the
 * last input redirection of a segment and drops its fd, so in `bash -n <.env 4<x.sh` it reports
 * `x.sh` as stdin while bash reads `.env` there, and in `3<.env <&3 4</dev/null`
 * the `<&3` is not seen. With an fd number in the line, every target is checked
 * as a stdin word. Substitution bodies are left out: each is checked on its own.
 * A quote mark is dropped from a target, which only refuses more.
 */
function numberedInputTargets(command) {
    const targets = [];
    let numbered = false;
    walkExpanded(command, (text, i, inDouble) => {
        const c = text[i];
        if ((c === '$' || (!inDouble && (c === '<' || c === '>'))) && text[i + 1] === '(') return closeParen(text, i + 2);
        if (c === '`') {
            const end = text.indexOf('`', i + 1);
            return end === -1 ? text.length : end + 1;
        }
        if (inDouble || c !== '<') return undefined;
        let d = i;
        while (d > 0 && /\d/.test(text[d - 1])) d--;
        if (d < i && (d === 0 || ' \t\n;&|()'.includes(text[d - 1]))) numbered = true;
        // A named fd (`{fd}<x.sh`, `{fd}<>f`, `{fd}<&3`) opens a new fd as a numbered one does, so stdin stays the earlier `<`.
        if (NAMED_FD_BEFORE.test(text.slice(Math.max(0, i - 256), i))) numbered = true;
        let j = i + (text[i + 1] === '&' || text[i + 1] === '>' ? 2 : 1);
        while (text[j] === ' ' || text[j] === '\t') j++;
        let word = '';
        let quote = null;
        for (; j < text.length; j++) {
            const ch = text[j];
            if (quote !== null) {
                if (ch === quote) quote = null;
                else word += ch;
            } else if (ch === '"' || ch === "'") quote = ch;
            else if (' \t\n;&|()<>'.includes(ch)) break;
            else word += ch;
        }
        if (word !== '') targets.push(word);
        return j;
    });
    return numbered ? targets : null;
}

/** checkSecretFileRead() on each input target numberedInputTargets() found for the segment, as a stdin word. */
function checkSecretInputs(what, inputs, endings) {
    for (const target of inputs ?? []) {
        const secret = checkSecretFileRead(what, [], target, endings);
        if (secret) return secret;
    }
    return null;
}

/**
 * A here-string or here-document body is the checker's stdin, and bash expands
 * it first: `shellcheck - <<< "$(<.env)"` feeds the secret file to the checker,
 * which quotes its lines. Checks each substitution in that text the way the
 * `<` word is checked: a secret file or a word bash expands as its `<` file,
 * and a secret file or a word bash expands as any word of the substitution
 * (`$(cat .env)`, `$(cat .e*)`, `$(cat $F)`), also in nested substitutions.
 */
function checkSecretStdinText(what, ...texts) {
    for (const text of texts) {
        if (text === undefined || text === '') continue;
        // The reader keeps no text for an unquoted substitution (`<<< $(<.env)` reads as `$()`),
        // so what it expands to cannot be checked; a quoted one keeps its text.
        if (text.includes('$()')) {
            return block(
                `Blocked: \`${what}\` reading a here-string with an unquoted substitution, a word bash expands before ` +
                    `${what} reads it; it may name a file that can hold secrets, and ${what} prints lines of its input. ` +
                    'Quote the here-string or name each file.'
            );
        }
        for (const sub of extractSubstitutions(text)) {
            spend();
            for (const seg of tokenize(sub)) {
                // Endings are given so a `$VAR` or glob among the arguments (`$(cat .e*)`) is refused too.
                const secret = checkSecretFileRead(what, [...seg], seg.stdinFrom, /\.(?:sh|bash|bats)$/);
                if (secret) return secret;
            }
            // extractSubstitutions leaves nested substitutions to the caller.
            const nested = checkSecretStdinText(what, sub);
            if (nested) return nested;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Redirections that reach git: written on it, after a group that holds it,
// or opened for the whole shell by an exec
// ---------------------------------------------------------------------------

/**
 * Whether a write redirection's target is a path the shell opens for writing.
 * The shared reader keeps only the word after the operator, so `2>&1`, `>&2`
 * and `>&-` (which duplicate or close a descriptor) leave a number or `-`
 * here; those and /dev/null write no file.
 */
function writesPath(target) {
    return !/^\d+-?$/.test(target) && target !== '-' && target !== '/dev/null';
}

/**
 * Whether an input redirection from `target` could hand a command a file it
 * must not print: anything but /dev/null (or a descriptor number) that
 * leaves the checkout (`~`, an absolute path, a `..` step, a process
 * substitution), that bash rewrites first (`$`, a backtick, a wildcard, a
 * brace group), or that has the shape of a file holding secrets.
 */
function unsafeInputTarget(target) {
    if (target === '/dev/null' || target === '-' || /^\d+-?$/.test(target)) return false;
    if (/^[~/]/.test(target) || /[$`*?[]/.test(target) || /(?:^|\/)\.\.(?:\/|$)/.test(target)) return true;
    const forms = expandBraces(target);
    if (forms === null || forms.length > 1) return true;
    return namesSecretFile(target);
}

const WRITE_ADVICE =
    'Read the output on stdout, or pipe it (2>&1, >&2 and >/dev/null are not refused).';
const READ_ADVICE =
    'Redirect from a file inside the checkout, spelled out in full (</dev/null is not refused).';

/**
 * The redirections written on a git command itself. `git diff HEAD >.env`
 * (and `>.env git diff HEAD`, `coproc git diff HEAD >.env`) has the shell
 * open the file for writing before git starts, so it is truncated whatever
 * git prints. An input redirection from a file outside the checkout, a word
 * bash rewrites, or a file holding secrets reaches git on stdin, and
 * `git log --stdin <~/.git-credentials` prints each line it cannot read as a
 * revision. The narrower --stdin rules in checkSegment() run first.
 */
function gitRedirectRefusal(outs, stdinFrom, inputs) {
    const written = (outs ?? []).find(writesPath);
    if (written !== undefined) {
        return block(
            `Blocked: \`>${written}\` on git: the shell opens that file for writing before git starts, so it is ` +
                `truncated whatever git then prints (\`git diff HEAD >.env\` empties .env). ${WRITE_ADVICE}`
        );
    }
    for (const target of [stdinFrom, ...(inputs ?? [])]) {
        if (target === undefined || !unsafeInputTarget(target)) continue;
        return block(
            `Blocked: git reading its input from \`<${target}\`, a file outside the checkout, a word bash rewrites ` +
                'first, or a file that can hold secrets; git log --stdin prints each line it cannot read as a ' +
                `revision, so the file's lines reach the output. ${READ_ADVICE}`
        );
    }
    return null;
}

/**
 * A write redirection on a pre-approved command that is no git (shellcheck,
 * bats, `bash -n`, `node --test`). The shell opens the file for writing before
 * the command starts, so `shellcheck --version >.claude/hooks/guard-bash.mjs`
 * replaces the hook whatever the checker prints. No file name is exempt. The
 * shared reader reports a read-write open (`1<>FILE`, `2<>FILE`) as a write
 * too, since the command's output lands over the start of the file.
 */
function approvedWriteRefusal(what, outs) {
    const written = (outs ?? []).find(writesPath);
    if (written === undefined) return null;
    return block(
        `Blocked: \`>${written}\` on \`${what}\`: the shell opens that file for writing before the command starts, ` +
            `so a pre-approved command must not write any file, the hook that gates Bash included. ${WRITE_ADVICE}`
    );
}

// Environment variables bats reads. BATS_FORMATTER names a program bats runs as its formatter,
// BATS_REPORT_FILENAME a file its report is written to, BATS_LIB_PATH a folder it loads libraries from.
const BATS_ENV = /^BATS_/;

/** A refusal for a BATS_* variable set for bats, on its own command or exported earlier, or null. */
function batsEnvRefusal(inlineEnv, exportedEnv) {
    const name = Object.keys({ ...(exportedEnv ?? {}), ...inlineEnv }).find((k) => BATS_ENV.test(k));
    if (name === undefined) return null;
    return block(
        `Blocked: \`bats\` run with ${name.replace(/\+$/, '')} set: bats reads its settings from BATS_* variables, and ` +
            'BATS_FORMATTER runs the program it names, BATS_REPORT_FILENAME writes the report to the file it names ' +
            'and BATS_LIB_PATH loads code from the folders it names, the same as -F, --output and --lib-path. ' +
            'Leave the BATS_* variables unset and pass any option on the command line, where it is checked.'
    );
}

/**
 * Whether a segment runs git, read through reserved words, assignments and
 * wrappers: git itself, a call of a shell function in `functions` (whose body
 * runs git), or an `eval` whose text runs git.
 */
function runsGit(words, functions = new Set()) {
    const rest = commandWords(words);
    if (!rest.length) return false;
    if (basename(rest[0]) === 'git' || functions.has(rest[0])) return true;
    return rest[0] === 'eval' && holdsGit(rest.slice(1).join(' '), functions);
}

/** Whether a command text runs git in any of its segments or substitutions; see runsGit(). */
function holdsGit(text, functions = new Set()) {
    spend();
    return tokenize(text).some((words) => runsGit(words, functions)) ||
        extractSubstitutions(text).some((sub) => holdsGit(sub, functions));
}

// ---------------------------------------------------------------------------
// Shell functions and eval: a redirection on a call reaches the git inside
// ---------------------------------------------------------------------------

// The head of a function definition at the start of a word: `function NAME`
// (with or without `()`) or `NAME ()`. Whitespace and newlines before the body
// are taken too. A name stops at the shell's punctuation, quotes, `$`, `=`
// (so `x=()` is an array) and the extended glob openers.
const FUNCTION_KEYWORD_HEAD = /function[ \t]+([^\s;&|()<>'"`$\\]+)(?:[ \t]*\([ \t]*\))?\s*/y;
const FUNCTION_PARENS_HEAD = /([^\s;&|()<>'"`$\\=!@*?+]+)[ \t]*\([ \t]*\)\s*/y;
// Characters after which a word starts, so a definition head may begin.
const DEFINITION_BREAK = ' \t\n;&|(){}';
// How deep evals inside eval text are read for definitions.
const EVAL_DEPTH_LIMIT = 16;

/**
 * The segments of a function body that a reserved word opens (`{ ... }`,
 * `if ... fi`, `while|until|for|select ... done`, `case ... esac`), read from
 * the segments of the text that starts with it, up to the segment holding the
 * closer that ends it. Empty when the text opens no such group (`[[ ... ]]`
 * runs no command). A body no closer ends runs to the end of the text, which
 * can only refuse more.
 */
function bodySegments(segments) {
    const stack = [];
    const body = [];
    for (const seg of segments) {
        spend();
        if (!body.length && !GROUP_OPENERS.has(seg[0])) return [];
        body.push(seg);
        for (let i = 0; i < seg.length; i++) {
            const word = seg[i];
            if (GROUP_LEADING_WORDS.has(word) || isAssignment(word)) continue;
            if (word === 'function') {
                i++;
                continue;
            }
            if (GROUP_OPENERS.has(word)) {
                stack.push(word);
                // The words after `for`, `select` and `case` are a name, values or a subject, not a command.
                if (word === 'for' || word === 'select' || word === 'case') break;
                continue;
            }
            if (Object.hasOwn(GROUP_CLOSERS, word)) {
                const at = stack.findLastIndex((kind) => GROUP_CLOSERS[word].includes(kind));
                if (at !== -1) stack.length = at;
                // `{ { git diff; } }`: another closer may follow in the same segment.
                continue;
            }
            break;
        }
        if (!stack.length) return body;
    }
    return body;
}

/**
 * `text` with every unquoted substitution put in double quotes. tokenize()
 * keeps no text for an unquoted one (`x=$(git diff)` reads as `x=$()`), and
 * does keep it for a quoted one, so a body read again later still has it.
 */
function quoteSubstitutions(text) {
    let out = '';
    let copied = 0;
    walkExpanded(text, (t, i, inDouble) => {
        if (inDouble || t !== text) return undefined;
        let end;
        if ('$<>'.includes(t[i]) && t[i + 1] === '(') end = closeParen(t, i + 2);
        else if (t[i] === '`') end = (t.indexOf('`', i + 1) + 1) || t.length;
        else return undefined;
        out += `${t.slice(copied, i)}"${t.slice(i, end)}"`;
        copied = end;
        return end;
    });
    return out + text.slice(copied);
}

/**
 * The substitutions written in the words and redirections of `segments`, as
 * tokenize(quoteSubstitutions(...)) reads them. Each word is read alone too: an
 * apostrophe in one would otherwise hide the next. A word has lost its double
 * quotes and a here-document body is not a word, so those `source`, the text
 * the segments come from, expands are also looked for in them: `"it's $(x)"`,
 * and a body whose delimiter is unquoted. They are matched with their
 * delimiters, so the same words written as plain text are not a substitution,
 * and without quotes and backslashes, which a word has lost and `source` has not.
 */
function segmentSubstitutions(segments, source = '') {
    const texts = segments.flatMap((words) =>
        [words.join(' '), ...words, ...(words.outs ?? []), words.stdinFrom, words.hereString].filter(Boolean));
    const found = new Set(texts.flatMap(extractSubstitutions));
    const all = [...texts, ...segments.map((words) => words.heredocBody).filter(Boolean)];
    const unquoted = (text) => text.replace(/["'\\]/g, '');
    const bare = all.map(unquoted);
    for (const sub of extractSubstitutions(source)) {
        const inner = unquoted(sub);
        const written = [`$(${inner})`, `\`${inner}\``, `<(${inner})`, `>(${inner})`];
        if (bare.some((text) => written.some((form) => text.includes(form)))) found.add(sub);
    }
    return found;
}

/**
 * Every shell function defined in `text`, as { name, text } for a body in
 * parentheses or { name, segments } for one a reserved word opens. Quoted
 * text is data, so a definition inside quotes is not one, except in the text
 * an `eval` runs: eval runs it in this shell, so `eval 'f() { git diff HEAD;
 * }'` defines f for the commands after it, and that text is read too.
 */
function functionDefinitions(text, depth = 0) {
    const found = [];
    // Every head holds `(` or the word `function`, and an eval's text is read only behind `eval`.
    if (!/\(|function|eval/.test(text)) return found;
    walkExpanded(text, (t, i, inDouble) => {
        if (inDouble || t !== text || (i > 0 && !DEFINITION_BREAK.includes(t[i - 1]))) return undefined;
        let head = null;
        for (const pattern of [FUNCTION_KEYWORD_HEAD, FUNCTION_PARENS_HEAD]) {
            pattern.lastIndex = i;
            head = pattern.exec(t);
            if (head !== null) break;
        }
        if (head === null) return undefined;
        spend();
        const start = i + head[0].length;
        if (t[start] === '(' && t[start + 1] !== '(') {
            // `f() ( git diff HEAD )`: a subshell body.
            const end = closeParen(t, start + 1);
            found.push({ name: head[1], text: t.slice(start + 1, Math.max(start + 1, end - 1)) });
        } else if (t[start] !== '(') {
            const body = t.slice(start);
            found.push({
                name: head[1],
                segments: bodySegments(tokenize(body)),
                source: body,
                kept: bodySegments(tokenize(quoteSubstitutions(body))),
            });
        }
        // Carry on inside the body, so a definition nested in it is found too.
        return start;
    });
    if (depth < EVAL_DEPTH_LIMIT && text.includes('eval')) {
        for (const words of tokenize(text)) {
            const rest = commandWords(words);
            if (rest[0] === 'eval') found.push(...functionDefinitions(rest.slice(1).join(' '), depth + 1));
        }
    }
    return found;
}

/**
 * The names of the shell functions whose body runs git, among those `text`
 * defines and those already known (`inherited`). A body runs git when it
 * holds git, a call of such a function (defined before or after it: bash
 * looks the name up when the call runs) or an eval whose text does. A
 * substitution in a body counts when one in `text` holds git, as for groups
 * in keywordGroupRefusal(). Each pass can only add names, so the loop ends.
 */
function gitFunctions(text, inherited) {
    const functions = new Set(inherited ?? []);
    const definitions = functionDefinitions(text);
    if (!definitions.length) return functions;
    let substitutionsRunGit;
    const substitutionRunsGit = () =>
        (substitutionsRunGit ??= extractSubstitutions(text).some((sub) => holdsGit(sub, functions)));
    for (let added = true; added; ) {
        added = false;
        for (const { name, text: body, segments } of definitions) {
            spend();
            if (functions.has(name)) continue;
            const runs = body !== undefined
                ? holdsGit(body, functions)
                : segments.some((words) => runsGit(words, functions)) ||
                  (segments.some((words) => words.some((w) => /\$\(|`|\/dev\/fd\/N/.test(w))) && substitutionRunsGit());
            if (runs) {
                functions.add(name);
                added = true;
            }
        }
    }
    return functions;
}

/**
 * A redirection written on a call of a shell function whose body runs git, or
 * on an `eval` whose text runs git. bash applies a redirection on a function
 * call to every command the body runs, and opens one written on eval before
 * eval runs its text, so `f() { git diff HEAD; }; f >.env` and `eval git diff
 * HEAD >.env` truncate the file and `eval 'git log --stdin' <.env` prints its
 * first line, exactly as the plain forms do. Held to the rules groupRunRefusal()
 * applies to a group holding git.
 */
function callRunRefusal(words, functions) {
    const rest = commandWords(words);
    if (!rest.length) return null;
    let what;
    if (functions.has(rest[0])) what = `a call of the shell function \`${rest[0]}\``;
    else if (rest[0] === 'eval' && holdsGit(rest.slice(1).join(' '), functions)) what = '`eval`';
    else return null;
    const written = (words.outs ?? []).find(writesPath);
    if (written !== undefined) {
        return block(
            `Blocked: \`>${written}\` is written on ${what}, which runs git, and bash applies a redirection written ` +
                'there to every command that runs, so the file is opened for writing and truncated before git runs ' +
                `(\`f() { git diff HEAD; }; f >.env\`, \`eval git diff HEAD >.env\`). ${WRITE_ADVICE}`
        );
    }
    for (const target of [words.stdinFrom, ...(words.inputs ?? [])]) {
        if (target === undefined || !(unsafeInputTarget(target) || DUP_FD.test(target))) continue;
        return block(
            `Blocked: \`<${target}\` is written on ${what}, which runs git, and bash hands that input to every ` +
                'command that runs, so git log --stdin prints its lines as it would with the redirection written on ' +
                `git itself (\`eval 'git log --stdin' <.env\`). ${READ_ADVICE}`
        );
    }
    return checkSecretStdinText('git', words.hereString, words.heredocBody);
}

/**
 * The redirections written after the end of a group that holds git, read
 * from `seg`, the segment the shared reader leaves for them. bash applies a
 * redirection written after `}`, the `)` of a subshell, `fi`, `done` or
 * `esac` to every command inside the group, so `{ git diff HEAD; } >.env`
 * truncates the file and `( git log --stdin ) <.env` prints its first line,
 * exactly as the plain forms do.
 */
function groupRunRefusal(seg, closer) {
    const written = (seg.outs ?? []).find(writesPath);
    if (written !== undefined) {
        return block(
            `Blocked: \`>${written}\` is written after the \`${closer}\` that ends a group holding git, and bash ` +
                'applies a redirection written there to every command inside the group, so the file is opened for ' +
                `writing and truncated before git runs (\`{ git diff HEAD; } >.env\`). ${WRITE_ADVICE}`
        );
    }
    for (const target of [seg.stdinFrom, ...(seg.inputs ?? [])]) {
        if (target === undefined || !(unsafeInputTarget(target) || DUP_FD.test(target))) continue;
        return block(
            `Blocked: \`<${target}\` is written after the \`${closer}\` that ends a group holding git, and bash hands ` +
                'that input to every command inside the group, so git log --stdin prints its lines as it would with ' +
                `the redirection written on git itself (\`( git log --stdin ) <.env\`). ${READ_ADVICE}`
        );
    }
    return checkSecretStdinText('git', seg.hereString, seg.heredocBody);
}

// The reserved words that open a compound command bash can redirect as a
// whole, the words that close each, and the words after which the next word
// still stands where a command name does.
const GROUP_OPENERS = new Set(['{', 'if', 'for', 'while', 'until', 'select', 'case']);
const GROUP_CLOSERS = { '}': ['{'], fi: ['if'], done: ['for', 'while', 'until', 'select'], esac: ['case'] };
const GROUP_LEADING_WORDS = new Set(['!', 'then', 'else', 'elif', 'do']);
const COPROC_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * groupRunRefusal() for the groups opened and closed by reserved words
 * (`{ }`, `if ... fi`, `for`/`while`/`until`/`select ... done`,
 * `case ... esac`), also behind `coproc` and `coproc NAME`. The shared
 * reader splits the line into segments at every operator, so the groups are
 * followed segment by segment: an opener at the start of a segment opens
 * one, a git command (or a substitution, when one in the line runs git)
 * marks every open group, and a closer reads its segment's redirections
 * against the group it ends.
 */
function keywordGroupRefusal(segments, substitutionsRunGit, functions = new Set(), recheck = undefined) {
    const stack = [];
    for (const seg of segments) {
        spend();
        let i = 0;
        let closed = null;
        let closer = '';
        for (; i < seg.length; i++) {
            const word = seg[i];
            if (GROUP_LEADING_WORDS.has(word) || isAssignment(word)) continue;
            if (word === 'coproc') {
                // `coproc NAME { ...; }`: the name is not the command.
                if (COPROC_NAME.test(seg[i + 1] ?? '') && GROUP_OPENERS.has(seg[i + 2])) i++;
                continue;
            }
            if (word === 'function') {
                i++;
                continue;
            }
            if (word === 'time') {
                // `time -p { ...; }` times the group; before a plain command, commandWords() reads it as a wrapper.
                let j = i + 1;
                while (seg[j] === '-p' || seg[j] === '--') j++;
                if (!GROUP_OPENERS.has(seg[j])) break;
                i = j - 1;
                continue;
            }
            if (GROUP_OPENERS.has(word)) {
                stack.push({ kind: word, git: false, inner: [] });
                // The words after `for`, `select` and `case` are a name, values or a subject, not a command.
                if (word === 'for' || word === 'select' || word === 'case') i = seg.length;
                continue;
            }
            if (Object.hasOwn(GROUP_CLOSERS, word)) {
                const at = stack.findLastIndex((g) => GROUP_CLOSERS[word].includes(g.kind));
                if (at !== -1) {
                    closed = stack[at];
                    stack.length = at;
                    closer = word;
                }
                i++;
            }
            break;
        }
        const rest = seg.slice(i);
        if (rest.length) for (const group of stack) group.inner.push(rest);
        // A substitution anywhere in the segment runs inside the group too (`{ x=$(git log --stdin); } <.env`).
        const substitution = seg.some((w) => /\$\(|`|\/dev\/fd\/N/.test(w));
        if (stack.length && ((rest.length > 0 && runsGit(rest, functions)) || (substitution && substitutionsRunGit()))) {
            for (const group of stack) group.git = true;
        }
        if (closed?.git) {
            const r = groupRunRefusal(seg, closer);
            if (r) return r;
        }
        if (closed && recheck) {
            const r = recheck(closed.inner, seg, `after the \`${closer}\` that ends a group`);
            if (r) return r;
        }
    }
    return null;
}

/** Whether a segment carries a redirection: an output, an input file, a here-string or a here-document. */
function carriesRedirect(seg) {
    return (seg.outs ?? []).length > 0 || seg.stdinFrom !== undefined || seg.hereString !== undefined ||
        seg.heredocBody !== undefined;
}

/**
 * The redirections of `from`, written after a group, on a function call or on
 * an eval, checked on each command `inner` holds as though they were written on
 * that command. bash applies them to every command inside, so a pre-approved
 * checker there writes or reads the file as it would with the redirection on
 * itself: `{ shellcheck --version; } >.claude/hooks/guard-bash.mjs` empties the
 * hook, and `f() { shellcheck -; }; f <.env` prints lines of .env. Every rule
 * checkSegment() applies to the plain form applies here, so a command that may
 * take the redirection on its own (`{ echo hi; } >out.txt`) still may. A call of
 * a function in `definitions` is read through its body, and an eval through its
 * text, up to EVAL_DEPTH_LIMIT levels, and a call nested deeper than that is
 * refused, since its commands cannot be read. A function body is read once per
 * redirection (`seen` holds the names already read): the same redirection on
 * the same body gives the same answer, and a body that calls itself, or twice,
 * would otherwise be read (calls per body)^EVAL_DEPTH_LIMIT times.
 */
function carriedRedirectRefusal(inner, from, where, state, definitions, depth = 0, seen = new Set()) {
    if (!carriesRedirect(from)) return null;
    for (const words of inner) {
        spend();
        const rest = commandWords(words);
        if (!rest.length) continue;
        let r = null;
        if (rest[0] === 'eval' || definitions.some((d) => d.name === rest[0])) {
            if (rest[0] !== 'eval') {
                if (seen.has(rest[0])) continue;
                seen.add(rest[0]);
            }
            if (depth >= EVAL_DEPTH_LIMIT) {
                return block(
                    `Blocked: a redirection written ${where} reaches every command inside it, but \`${rest[0]}\` is ` +
                        `nested more than ${EVAL_DEPTH_LIMIT} calls or evals deep, too far to check each command it runs.`,
                );
            }
            const segs = rest[0] === 'eval'
                ? tokenize(rest.slice(1).join(' '))
                : definitions.filter((d) => d.name === rest[0])
                    .flatMap((d) => (d.text !== undefined ? tokenize(d.text) : d.segments));
            r = carriedRedirectRefusal(segs, from, where, state, definitions, depth + 1, seen);
        } else {
            const copy = Object.assign(words.slice(), {
                outs: from.outs ?? [],
                stdinFrom: from.stdinFrom,
                hereString: from.hereString,
                heredocBody: from.heredocBody,
                inputs: from.inputs ?? words.inputs,
            });
            r = checkSegment(copy, Object.create(state));
            if (r) {
                r = {
                    ...r,
                    reason: `Blocked: a redirection written ${where} reaches every command inside it, so each is ` +
                        `checked as though the redirection were written on it. ${r.reason.replace(/^Blocked: /, '')}`,
                };
            }
        }
        if (r) return r;
    }
    return null;
}

/**
 * groupRunRefusal() for subshells, `( ... )`, which the shared reader drops
 * from its segments: each `(` that opens no substitution is matched with
 * closeParen(), and when the text inside holds git, the redirections written
 * after its `)` are read. Subshells inside are read the same way.
 */
function subshellGroupRefusal(text, functions = new Set(), recheck = undefined) {
    let found = null;
    walkExpanded(text, (t, i, inDouble) => {
        if (found) return t.length;
        const c = t[i];
        // Substitution bodies are checked on their own by checkCommand().
        if (c === '`') {
            const end = t.indexOf('`', i + 1);
            return end === -1 ? t.length : end + 1;
        }
        if ((c === '$' || (!inDouble && (c === '<' || c === '>'))) && t[i + 1] === '(') return closeParen(t, i + 2);
        if (inDouble || c !== '(') return undefined;
        const end = closeParen(t, i + 1);
        const body = t.slice(i + 1, Math.max(i + 1, end - 1));
        const rest = t.slice(end);
        const run = tokenize(`: ${rest}`)[0];
        if (run) {
            const inputs = numberedInputTargets(`: ${rest}`);
            if (inputs !== null) run.inputs = inputs;
            if (holdsGit(body, functions)) found = groupRunRefusal(run, ')');
            if (!found && recheck) found = recheck(tokenize(body), run, 'after the `)` that ends a subshell');
        }
        found ??= subshellGroupRefusal(body, functions, recheck);
        return end;
    });
    return found;
}

/**
 * An `exec` with an input redirection that could hand a later command a file
 * it must not print. `exec <.env` (or `exec 0<.env`, `exec 3<.env`) opens the
 * file for the shell itself, so every later command inherits it:
 * `exec <.env; git log --stdin` prints its first line as `git log --stdin
 * <.env` does, and so does a `bash -c 'git log --stdin'` started after it. An
 * exec read from the text of an eval or a trap action runs in this shell
 * too; checkSegment() reads those texts with checkCommand(). Where the exec
 * stands, and whether a command follows it at all, is not weighed: that can
 * only refuse more.
 */
function execInputRefusal(seg) {
    if (!seg.some((w) => basename(w) === 'exec')) return null;
    const opened = [seg.stdinFrom, ...(seg.inputs ?? [])].find((t) => t !== undefined && unsafeInputTarget(t));
    const here = seg.hereString !== undefined && /[$`]/.test(seg.hereString) ? `<<<${seg.hereString}` : undefined;
    if (opened === undefined && here === undefined) return null;
    return block(
        `Blocked: \`exec ${here ?? `<${opened}`}\` opens that input for the shell itself, so every later command ` +
            'inherits it: `exec <.env; git log --stdin` prints the first line of the file exactly as ' +
            '`git log --stdin <.env` does, and so does a child shell started after it. Redirect the command itself. ' +
            READ_ADVICE
    );
}

/** The action a `trap` builtin runs: the first word after its options, or undefined. */
function trapAction(args) {
    let k = 0;
    while (k < args.length && args[k].startsWith('-') && args[k] !== '-') {
        k++;
        if (args[k - 1] === '--') break;
    }
    return args[k];
}

// bats options whose next word is a pattern, a number or a name, not a file.
// -o/--output and --gather-test-outputs-in are not here: bats writes report
// files into the folder they name, so it must stay inside the checkout (#333).
const BATS_TEXT_OPTIONS = new Set([
    '-f', '--filter', '--negative-filter', '--filter-status', '--filter-tags', '-j', '--jobs',
    '--line-reference-format', '--code-quote-style',
]);

/** The indexes of the bats arguments that are option values given as text (`-f 'install.*'`). */
function batsTextValues(args) {
    const skip = new Set();
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--') break;
        if (BATS_TEXT_OPTIONS.has(args[i])) skip.add(++i);
        else if (/^--[^=]+=/.test(args[i]) && BATS_TEXT_OPTIONS.has(args[i].slice(0, args[i].indexOf('=')))) skip.add(i);
    }
    return skip;
}

/**
 * Index of the shell's `-c` option, or -1. A shell stops reading options at its
 * first operand or `--`; a later `-c` is only a positional parameter, and the
 * operand is the script file (`bash -n .env -c x` parses .env). `-o`/`-O`
 * (also `+o`, `+O`, or ending a cluster), `--rcfile` and `--init-file` take the
 * next word as their value. Only the secret-file check relies on this scan; the
 * -c script check looks at every -c anywhere, so it fails closed.
 */
function leadingCIndex(args) {
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--' || !/^[-+]/.test(a) || a.length === 1) return -1;
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)) return i;
        if (a === '--rcfile' || a === '--init-file' || (/[oO]$/.test(a) && !a.startsWith('--'))) i++;
    }
    return -1;
}

/** True for `openaudible-autoupdate.sh` / `openaudible-autoupdate` in any path form. */
function isScriptName(word) {
    return basename(String(word)).replace(/\.sh$/, '') === SCRIPT;
}

/**
 * True if the shell could turn this word into the updater's path: it names
 * the updater, or its file name (the part after the last `/`) is a pattern
 * that matches the updater's name (`openaudible-*.sh`, `openaudible-autoupdat?`,
 * `openaudible-autoupdate.s[h]`), or holds an expansion whose value we cannot
 * see (`$X`, `$(...)`). Brace expansion can build any name, so any `{...}`
 * counts. The tokenizer has already dropped quotes, so a quoted `*` counts too.
 */
function mayNameScript(word) {
    const w = String(word);
    if (isScriptName(w)) return true;
    if (/[{}]/.test(w)) return true;
    const name = w.slice(w.lastIndexOf('/') + 1);
    if (name.includes('$')) return true;
    if (!/[*?[]/.test(name)) return false;
    return globMatch(name, `${SCRIPT}.sh`) || globMatch(name, SCRIPT);
}

/**
 * A pathname pattern as a regular expression that matches at least every
 * name the shell would match: `*` and `?` as in the shell, and a bracket
 * expression (with `[:class:]` parts and a leading `]` handled) as any one
 * character. An unclosed `[` is a literal, as in the shell.
 */
function globMatch(pattern, text) {
    // Match a pathname pattern against one name in linear time, so an input
    // cannot blow the hook's time budget (a pattern of many `*` compiled to a
    // regexp — `.*.*.*…` — backtracks exponentially against a non-matching
    // name, and that regexp runs inside a single `.test()` call that the
    // per-step budget check can never interrupt, so the hook runs past its
    // timeout and Claude Code then runs the command unchecked). This is the
    // classic single-star-pointer algorithm: `*` matches any run, `?` and a
    // bracket expression match one character, every other character is literal,
    // and an unclosed `[` is literal — the same semantics the old regexp gave.
    let p = 0;
    let t = 0;
    let star = -1;
    let afterStar = 0;
    const consumesOne = (i) =>
        pattern[i] === '?' || (pattern[i] === '[' && bracketEnd(pattern, i) !== -1);
    while (t < text.length) {
        if (p < pattern.length && consumesOne(p)) {
            p = pattern[p] === '[' ? bracketEnd(pattern, p) + 1 : p + 1;
            t++;
        } else if (p < pattern.length && pattern[p] === '*') {
            star = p;
            afterStar = t;
            p++;
        } else if (p < pattern.length && pattern[p] === text[t]) {
            p++;
            t++;
        } else if (star !== -1) {
            p = star + 1;
            afterStar++;
            t = afterStar;
        } else {
            return false;
        }
    }
    while (pattern[p] === '*') p++;
    return p === pattern.length;
}

/** Index of the `]` closing the bracket expression opened at `start`, or -1. */
function bracketEnd(pattern, start) {
    let j = start + 1;
    if (pattern[j] === '!' || pattern[j] === '^') j++;
    if (pattern[j] === ']') j++;
    while (j < pattern.length) {
        if (pattern[j] === '[' && ':=.'.includes(pattern[j + 1] ?? 'x')) {
            // An unclosed `[:` / `[=` / `[.` is no class: the shell takes the
            // `[` as one more member of the set (`[[:a]` matches `[`, `:` or `a`).
            const close = pattern.indexOf(`${pattern[j + 1]}]`, j + 2);
            j = close === -1 ? j + 1 : close + 2;
        } else if (pattern[j] === ']') {
            return j;
        } else {
            j++;
        }
    }
    return -1;
}

const STUB_COMMANDS = ['sudo', 'dnf', 'rpm'];

/**
 * True if the FIRST entry of a PATH value is a stubs directory: an absolute
 * path (or one anchored at $CLAUDE_PROJECT_DIR) inside the project, under a
 * `tests/<dir>` path, no `..`, no other expansions, and holding executable
 * stubs for sudo, dnf and rpm (so the script's `sudo dnf install` cannot reach
 * the real ones). Relative entries are refused: they resolve against the
 * shell's cwd, not the project root.
 */
export function stubsDirOk(pathValue) {
    if (!pathValue) return false;
    let dir = pathValue.split(':')[0];
    const root = (process.env.CLAUDE_PROJECT_DIR || process.cwd()).replace(/\/+$/, '');
    dir = dir.replace(/^\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)(?=\/|$)/, root);
    if (!isAbsolute(dir) || dir.includes('..') || /[$`~]/.test(dir)) return false;
    // Resolve symlinks: a `tests/stubs` link (or stub file) pointing outside the
    // project must not make the real sudo/dnf/rpm satisfy the exemption.
    let realRoot;
    let abs;
    try {
        realRoot = realpathSync(root);
        abs = realpathSync(dir);
    } catch {
        return false;
    }
    const within = (path) => path.startsWith(`${realRoot}/`);
    if (!within(abs) || !/(^|\/)tests\/[^/]/.test(abs.slice(realRoot.length + 1))) return false;
    return STUB_COMMANDS.every((name) => {
        try {
            const file = realpathSync(join(abs, name));
            accessSync(file, fsConstants.X_OK);
            return within(file);
        } catch {
            return false;
        }
    });
}

function checkUpdaterRun(envPath, state, what) {
    if (!state.noStubs && stubsDirOk(envPath)) return null;
    return block(
        `Blocked: ${what} would execute openaudible-autoupdate.sh, which runs \`sudo dnf install -y\` on this machine. ` +
            'Run it only through the tests/e2e container harness, or with PATH=<dir>:$PATH where <dir> is under tests/ ' +
            `inside this project and holds executable ${STUB_COMMANDS.join(', ')} stubs. ` +
            '`distrobox enter` / `toolbox run` reach the real container and never qualify.'
    );
}

/** `distrobox enter`, `toolbox run|enter`: the real container, always refused; `distrobox-host-exec cmd`: cmd is analysed as running for real. */
function checkContainerEnter(cmd, args, state, words) {
    const sub = args.find((a) => !a.startsWith('-'));
    if (cmd === 'distrobox-enter' || (cmd === 'distrobox' && sub === 'enter') || (cmd === 'toolbox' && (sub === 'run' || sub === 'enter'))) {
        return block(`Blocked: \`${cmd}${sub ? ` ${sub}` : ''}\` enters the developer's real long-lived container (real rpm database, working sudo); use \`podman run\` of tests/e2e instead.`);
    }
    if (cmd !== 'distrobox-host-exec') return null; // other distrobox/toolbox subcommands (create, list, ephemeral, ...) run nothing of ours
    const at = args.findIndex((a) => !a.startsWith('-'));
    const inner = at === -1 ? [] : args.slice(at);
    if (!inner.length) {
        return block('Blocked: `distrobox-host-exec` with no command starts a shell on the host, which runs whatever reaches its stdin; name the command to run.');
    }
    const real = Object.assign(Object.create(state), { noStubs: true, exportedPath: undefined });
    return checkSegment(carryInput(words, inner), real);
}

const DNF_READ = ['list', 'info', 'search', 'repoquery', 'provides', 'whatprovides', 'check-update', 'check-upgrade', 'repolist', 'repoinfo', 'help'];

function checkDnf(cmd, args) {
    const { sub, rest } = firstWord(args, [
        '-c', '--config', '--installroot', '--releasever', '-x', '--exclude', '--repo', '--enablerepo',
        '--disablerepo', '--forcearch', '--destdir', '--downloaddir',
    ]);
    if (sub === undefined || DNF_READ.includes(sub)) return null;
    if ((sub === 'history' || sub === 'repo') && ['list', 'info'].includes(rest[0])) return null;
    return block(`Blocked: \`${cmd} ${sub}\` changes packages on this machine; only read-only queries (${DNF_READ.join(', ')}) are allowed.`);
}

function checkRpm(args) {
    const longs = args.filter((a) => a.startsWith('--'));
    const shorts = args.filter((a) => /^-[a-zA-Z]+$/.test(a));
    const writesLong = ['--install', '--upgrade', '--freshen', '--erase', '--reinstall', '--import', '--rebuilddb'];
    const queryLong = longs.some((l) => ['--query', '--verify', '--checksig'].includes(l));
    // -U/-F/-e change packages wherever they appear, even next to -q; -i is
    // "info" only when a query/verify/checksig flag is also present
    // (`rpm -qi`, `rpm -q -i`).
    const queryMode = queryLong || shorts.some((s) => /[qVK]/.test(s));
    const writes = shorts.some((s) => /[UFe]/.test(s) || (/i/.test(s) && !queryMode));
    if (longs.some((l) => writesLong.includes(l)) || writes) {
        return block('Blocked: `rpm` install/upgrade/erase modes change packages on this machine; query (-q), verify (-V) and checksig (-K) are fine.');
    }
    return null;
}


function checkImageTool(cmd, args) {
    const { sub } = firstWord(args, []);
    const readOnly = {
        'rpm-ostree': ['status', 'db', 'help'],
        bootc: ['status', 'help'],
        pkcon: ['search', 'resolve', 'what-provides', 'get-details', 'get-files', 'get-packages', 'get-updates', 'get-update-detail', 'repo-list', 'help'],
    }[cmd];
    if (sub === undefined || readOnly.includes(sub)) return null;
    return block(`Blocked: \`${cmd} ${sub}\` changes the booted image or installed packages; only ${readOnly.join('/')} are allowed.`);
}

const SYSTEMCTL_CHANGING = [
    'enable', 'reenable', 'start', 'restart', 'try-restart', 'reload-or-restart', 'try-reload-or-restart',
    'link', 'edit', 'add-wants', 'add-requires', 'preset', 'unmask', 'isolate', 'revert',
];

function checkSystemctl(args) {
    const { sub } = firstWord(args, ['-H', '--host', '-M', '--machine', '-p', '--property', '-t', '--type', '-s', '--signal', '-n', '--lines', '-o', '--output', '--state']);
    if (sub !== undefined && SYSTEMCTL_CHANGING.includes(sub) && args.some((a) => a.includes(SCRIPT))) {
        return block(`Blocked: \`systemctl ${sub}\` of an ${SCRIPT}* unit would schedule the real updater on this machine (user or system scope).`);
    }
    return null;
}

// ---------------------------------------------------------------------------
// Segment / command analysis
// ---------------------------------------------------------------------------

/**
 * `find ... -exec|-execdir|-ok|-okdir CMD ARGS ;` (or `{} +`) runs CMD for each
 * file: analyse each such command like a segment of its own. -execdir and
 * -okdir run it in the folder that holds each match, which may be outside the
 * checkout, so a git run by them is read as one started by `env -C DIR`.
 */
function checkFindExec(args, state) {
    for (let i = 0; i < args.length; i++) {
        if (!FIND_EXEC.includes(args[i])) continue;
        let end = i + 1;
        while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++;
        const inner = Object.create(state);
        if ((args[i] === '-execdir' || args[i] === '-okdir') && inner.envMoved === undefined) inner.envMoved = `find ${args[i]}`;
        const r = checkSegment(args.slice(i + 1, end), inner);
        if (r) return r;
        i = end;
    }
    return null;
}

// Bash reads a command word before it looks the program up: it decodes
// `$'...'` escapes (`$'\x67it'` is `git`; the shared tokenizer does that),
// drops quotes and backslashes, expands brace groups (`{git,}` is `git`, the
// empty word dropped; `{git,diff}` is `git diff`) and matches a word holding a
// wildcard against the filesystem (`/usr/bin/g?t` is `/usr/bin/git`). A name
// read as typed is then not the program that runs, so each reading that names
// a command this hook checks is checked as that command (#135). A bare
// wildcard (`g?t`) matches files in the working directory, but the word it
// expands to is then looked up on the PATH like any other: after `touch git`,
// `g?t push --force` runs /usr/bin/git. So a bare wildcard is read too. A name
// built from a variable is still not followed.
//
// The shared reader (commandNameReader() in shell-reader.mjs) reads brace and
// wildcard names too, and a word is checked when either reading finds a
// checked command in it. The reading kept here is stricter in three ways the
// shared one does not cover: it expands `{X..Y}` sequences and nested groups,
// it re-checks the words an expansion makes as the command line they start
// (`{git,diff} --no-index` is `git diff --no-index`), and it matches a bracket
// expression with a class (`[[:alpha:]]it`) as any one character.
const CHECKED_NAMES = new Set([...LOOKTHROUGH, 'find', 'watch', 'flock', ...WRAPPERS]);
const { builtCommandName, namesCheckedCommand } = commandNameReader(CHECKED_NAMES);
// Brace groups multiply. Only the first words of an expansion name the
// command, so at most MAX_BRACE_FORMS are kept; a word whose groups make more
// than MAX_BRACE_LEAVES forms, empty ones included, is refused unread.
const MAX_BRACE_LEAVES = 1024;

/** Whether this word, as typed, names a command checkSegment() checks, looks through or refuses. */
function isCheckedName(a) {
    return CHECKED_NAMES.has(basename(a));
}

/** The words of a `{X..Y[..STEP]}` sequence body, at most MAX_BRACE_FORMS + 1 of them, or null if it is none. */
function braceSequence(body) {
    const m = /^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
    if (!m || /\d/.test(m[1]) !== /\d/.test(m[2])) return null;
    const numeric = /\d/.test(m[1]);
    const from = numeric ? Number(m[1]) : m[1].charCodeAt(0);
    const to = numeric ? Number(m[2]) : m[2].charCodeAt(0);
    const step = (from <= to ? 1 : -1) * (Math.abs(Number(m[3] ?? 1)) || 1);
    const words = [];
    for (let v = from; (from <= to ? v <= to : v >= to) && words.length <= MAX_BRACE_FORMS; v += step) {
        words.push(numeric ? String(v) : String.fromCharCode(v));
    }
    return words;
}

/**
 * The words bash's brace expansion makes of this word, in order and with empty
 * ones dropped: at most MAX_BRACE_FORMS of them, or null when the groups make
 * more than MAX_BRACE_LEAVES forms. A `{` with no matching `}`, or whose group
 * holds neither a top-level `,` nor a sequence, is a literal, as in bash.
 */
function expandBraces(word) {
    const words = [];
    let leaves = 0;
    // false once the expansion is cut short: enough words, or too many forms.
    const walk = (w) => {
        spend();
        for (let open = w.indexOf('{'); open !== -1; open = w.indexOf('{', open + 1)) {
            let depth = 0;
            let close = -1;
            const cuts = [];
            for (let j = open; j < w.length && close === -1; j++) {
                if (w[j] === '{') depth++;
                else if (w[j] === '}' && --depth === 0) close = j;
                else if (w[j] === ',' && depth === 1) cuts.push(j);
            }
            if (close === -1) continue;
            let alternatives = null;
            if (cuts.length) {
                alternatives = [];
                let from = open + 1;
                for (const cut of [...cuts, close]) {
                    alternatives.push(w.slice(from, cut));
                    from = cut + 1;
                }
            } else {
                alternatives = braceSequence(w.slice(open + 1, close));
            }
            if (!alternatives) continue;
            for (const alternative of alternatives) {
                if (!walk(w.slice(0, open) + alternative + w.slice(close + 1))) return false;
            }
            return true;
        }
        if (++leaves > MAX_BRACE_LEAVES) return false;
        if (w !== '') words.push(w);
        return words.length < MAX_BRACE_FORMS;
    };
    walk(word);
    return leaves > MAX_BRACE_LEAVES ? null : words;
}

/**
 * The checked commands a word holding a wildcard in its last part could match
 * (`/usr/bin/g?t` and, after `touch git`, `g?t` match git): every one that
 * globMatch() or the shared reader's builtCommandName() matches. With
 * `anyPattern` false, a last part of `*`s alone matches none: `cat docs/*`
 * lists a directory, it names no one program.
 */
function globNames(word, anyPattern = true) {
    const name = word.slice(word.lastIndexOf('/') + 1);
    if (!/[*?[]/.test(name) || (!anyPattern && /^\*+$/.test(name))) return [];
    const shared = new Set(builtCommandName(word, true)?.globs ?? []);
    return [...CHECKED_NAMES].filter((checked) => globMatch(name, checked) || shared.has(checked));
}

/**
 * The command lines the shell could start from this command word, each as the
 * words that start it, when the word as typed names no checked command and a
 * reading of it does: `{git,}` reads as `git`, `{git,diff}` as `git diff`,
 * `/usr/bin/g?t` as `git`. (`$'\x67it'` is already `git` once the shared
 * tokenizer has read it.) Empty when no reading names one; null when the word's
 * braces make too many forms to read. `anyPattern` is passed to globNames().
 */
function shellReadings(word, anyPattern = true) {
    if (!/[$"'\\{}*?[]/.test(word) || isCheckedName(word)) return [];
    const words = expandBraces(unquoted(word));
    if (words === null) return null;
    if (!words.length || /\s/.test(words[0])) return [];
    if (isCheckedName(words[0])) return [words];
    return globNames(words[0], anyPattern).map((name) => [name, ...words.slice(1)]);
}

/** Whether the shell could read this word, typed later on a line, as a checked command (see shellReadings()). */
function readsAsCheckedCommand(word) {
    const readings = shellReadings(word, false);
    return readings === null || readings.length > 0;
}

/**
 * For a segment whose command is a program this hook neither checks nor steps
 * over (`setarch x86_64 git push ...`, `prlimit ...`, `script -qc '...'`), the
 * refusal for the checked command it would run, or null. Each later word that
 * names a checked command is checked from there to the end, with the
 * assignments in front of the program, and each command string a later word
 * carries is checked as a command line of its own. A command that passes alone
 * still passes behind any program. Only over-refusing is guessed at: an option
 * value that reads as a checked command (`man sudo`) is refused too. The
 * updater named behind such a program is not read: the hook cannot tell
 * `less openaudible-autoupdate.sh` from a program that runs it. `input` is the
 * segment whose stdin the command behind the program reads, left out for a
 * program that reads it itself (`rg bash`).
 */
function checkUnlistedProgram(w, inlineEnv, state, input = {}) {
    const cmd = w[0];
    if (ARGUMENT_ONLY_PROGRAMS.has(cmd)) return null;
    const env = Object.entries(inlineEnv).map(([name, value]) => `${name}=${value}`);
    let checked = 0;
    for (let n = 1; n < w.length; n++) {
        spend();
        let refusal = null;
        if (namesCheckedCommand(w[n]) || namesCheckedCommand(unquoted(w[n])) || readsAsCheckedCommand(w[n])) {
            if (++checked > MAX_UNLISTED_INNER) {
                return block(
                    `Blocked: more than ${MAX_UNLISTED_INNER} commands this hook checks behind \`${basename(cmd)}\`, ` +
                        'too many to read. Run them as commands of their own.'
                );
            }
            let start = n;
            while (start > 1 && isAssignment(w[start - 1])) start--;
            refusal = checkSegment(carryInput(input, [...env, ...w.slice(start)]), Object.create(state));
        }
        if (!refusal) {
            for (const text of commandStrings(w[n])) {
                spend();
                const named = (piece) => namesCheckedCommand(piece) || readsAsCheckedCommand(piece);
                const names = (t) => t.split(COMMAND_STRING_SEPARATORS).some((piece) => piece && named(piece));
                // Tokenized too, so `$'\x67it'` is read as the `git` it decodes to,
                // and the first word of each command in it as one the shell runs (`* push`).
                const segments = tokenize(text);
                if (
                    !names(text) &&
                    !names(unquoted(text)) &&
                    !segments.flat().some(named) &&
                    !segments.some((seg) => seg.length && builtCommandName(seg[0], true) !== null)
                )
                    continue;
                refusal = checkCommand(text, startedWith(inlineEnv, state));
                if (refusal) break;
            }
        }
        if (refusal) {
            return {
                ...refusal,
                reason:
                    `\`${basename(cmd)}\` runs a command that is refused on its own, and bypass and auto modes ` +
                    `prompt for neither, so it is checked as though it stood alone. ${refusal.reason}`,
            };
        }
    }
    return null;
}

// Whether `set ARGS` leaves the allexport option on, given whether it was on
// before. `set -a`, `set -o allexport` and a cluster holding `a` (`set -ea`)
// turn it on; `+a` and `+o allexport` turn it off. An `o` in a cluster takes the
// next word as the option name. Options end at `--` or the first plain word.
function allexportAfter(args, before) {
    let on = before;
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '--' || !/^[-+]/.test(a)) break;
        // A long option (`bash --norc`) holds no option letters.
        if (a.startsWith('--')) continue;
        const turnsOn = a[0] === '-';
        const flags = a.slice(1);
        if (flags.includes('a')) on = turnsOn;
        if (flags.includes('o')) {
            if (args[i + 1] === 'allexport') on = turnsOn;
            i++;
        }
    }
    return on;
}

// Whether `shopt ARGS` leaves allexport on. `shopt -o` works on the `set -o`
// options: with -s it turns the options named on, with -u off (`shopt -os
// allexport`, `shopt -o -s allexport`, `shopt -so allexport`). The last of -s and
// -u wins; without either, shopt only reports.
function shoptAllexportAfter(args, before) {
    const flags = args.filter((a) => /^-[a-zA-Z]+$/.test(a)).join('').replace(/-/g, '');
    if (!flags.includes('o')) return before;
    const mode = [...flags].reverse().find((f) => f === 's' || f === 'u');
    if (mode === undefined || !args.includes('allexport')) return before;
    return mode === 's';
}

/** True for a variable this hook records when it is exported, to check the commands after it against. */
function isRecordedEnv(name) {
    return /^(GIT_CONFIG_|GIT_SSH)/i.test(name) || WATCHED_ENV.test(name.replace(/\+$/, '')) || BATS_ENV.test(name) || LOADER_ENV.test(name);
}

/**
 * The state for a command text that starts with `inlineEnv` set
 * (`GIT_EXTERNAL_DIFF=x bash -c 'git diff'`): what this shell has exported,
 * and the variables in front of the command. exportedEnv is copied only when
 * one of those is recorded, so they stay out of this shell's own state.
 */
function startedWith(inlineEnv, state) {
    const recorded = Object.entries(inlineEnv).filter(([name]) => isRecordedEnv(name));
    const home = Object.keys(inlineEnv).find((name) => CONFIG_HOME_ENV.test(name));
    return Object.assign(
        Object.create(state),
        {
            exportedPath: inlineEnv.PATH ?? state.exportedPath,
            pathChanged: state.pathChanged || Object.keys(inlineEnv).some((k) => PATH_ENV.test(k)),
        },
        recorded.length ? { exportedEnv: { ...state.exportedEnv, ...Object.fromEntries(recorded) } } : {},
        home !== undefined ? { homeSet: `${home}=${inlineEnv[home]}` } : {}
    );
}

/** True when a command run now would start with a recorded variable, a changed PATH or another HOME. */
function hasExports(state) {
    return state.pathChanged === true || state.homeSet !== undefined || Object.keys(state.exportedEnv ?? {}).length > 0;
}

/** True when a command run now could be refused for what the line did before it: an export, or a move out of the checkout. */
function reachesLater(state) {
    return hasExports(state) || state.moves !== undefined;
}

// Words that stand where a command does and make, rename or remove no directory.
const TREE_KEEPING_WORDS = new Set(['for', 'select', 'case', 'trap', 'exit', 'echo', 'printf', ':', 'true', 'false']);

/**
 * Record in `state` where the directory change `cmd args` leaves the checkout,
 * for the commands that run after it though they are written before it.
 * `state.changed` is too coarse for them: a loop or a trap sets it itself, and
 * `trap 'git status' EXIT; cd scripts` would be refused. `treeChanged` is set
 * only by a command that may have made the directory a later `cd` names.
 */
function noteMove(cmd, args, state) {
    const moved = directoryChangeLeaves(cmd, args, state.cdpath || 'CDPATH' in process.env, state.treeChanged === true);
    if (moved !== null) state.moves = [...(state.moves ?? []), moved];
    const keeps = ['cd', 'pushd', 'popd'].includes(cmd) || TREE_KEEPING_WORDS.has(cmd) || treeReader(cmd, args) ||
        (state.functionDefinitions ?? []).some((d) => d.name === cmd);
    if (!keeps) state.treeChanged = true;
}

/** The directory changes written in a function body, as directoryChangeLeaves() shows them. */
function bodyMoves(segments) {
    return segments
        .map(commandWords)
        .filter(([head = '']) => ['cd', 'pushd', 'popd'].includes(basename(head)))
        .map(([head, ...args]) => [basename(head), ...args].join(' '));
}

/**
 * The first directory change recorded in `state` that is not one of `own`, the
 * body's, or undefined. A body is read where it is written, so its own `cd` is
 * recorded before any call: `f() { git log; cd /tmp; }; f` runs git in the
 * checkout, and `f() { git log; }; cd /tmp; f` does not.
 */
function movedOutsideBody(state, own) {
    const left = [...own];
    return (state.moves ?? []).find((moved) => {
        const at = left.indexOf(moved);
        if (at !== -1) left.splice(at, 1);
        return at === -1;
    });
}

/** A copy of `state`, inherited values included: a later `cd` or export must not show in it. */
function copyState(state) {
    const copy = { exportedEnv: { ...state.exportedEnv } };
    for (const key in state) if (key !== 'exportedEnv') copy[key] = state[key];
    return copy;
}

/**
 * The state for reading again a command that runs after `final` was reached: the
 * state it was first read with, plus what is exported by then and a directory
 * change that left the checkout.
 */
function withLaterChanges(at, final) {
    return Object.assign(copyState(at), {
        exportedEnv: { ...at.exportedEnv, ...final.exportedEnv },
        pathChanged: at.pathChanged || final.pathChanged,
        exportedPath: final.exportedPath ?? at.exportedPath,
        exportedGhRepo: final.exportedGhRepo,
        homeSet: at.homeSet ?? final.homeSet,
        leftCheckout: at.leftCheckout ?? final.moves?.[0],
        moves: final.moves,
        // Bash looks a function up when it is called, so one defined later counts.
        functionDefinitions: final.functionDefinitions,
        gitFunctions: final.gitFunctions,
    });
}

/**
 * A refusal for the commands of a text read again in `state` (a function body,
 * a loop pass), or null. `kept` is the same text with its substitutions kept.
 */
function rerunRefusal(segments, kept, source, state, calls) {
    for (const segment of segments) {
        spend();
        const r = checkSegment(segment, state) ?? calledBodyRefusal(segment, state, calls);
        if (r) return r;
    }
    for (const sub of segmentSubstitutions(kept, source)) {
        const inSub = checkCommand(sub, Object.create(state));
        if (inSub) return inSub;
    }
    return null;
}

/** The index of the reserved word that opens the segment's loop, or -1. */
function loopWordIndex(words) {
    let k = 0;
    // `time` and its `-p` may stand before a loop: `time -p for i in 1 2; do ...; done`.
    while (k < words.length) {
        if (words[k] === 'time') {
            k++;
            while (words[k] === '-p' || words[k] === '--') k++;
        } else if (KEYWORDS.has(words[k]) && words[k] !== 'while' && words[k] !== 'until') k++;
        else break;
    }
    return ['for', 'select', 'while', 'until'].includes(words[k]) ? k : -1;
}

/** True when the segment opens a loop, which `done` closes. */
function opensLoop(words) {
    return loopWordIndex(words) !== -1;
}

/** True when the segment is `for NAME in ...` or `select NAME in ...`, whose words are all the list. */
function hasWordList(words) {
    const k = loopWordIndex(words);
    return (words[k] === 'for' || words[k] === 'select') && words[k + 2] === 'in';
}

/**
 * The index of the segment that closes the loop opened at `from` when its body
 * is in braces (`for i in 1 2; { ...; }`), or undefined when `done` closes it.
 * Only `for` and `select` take such a body; after `while` a brace group is the condition.
 */
function braceLoopEnd(segments, from) {
    // Only the opening word counts: `for` among the arguments of a `while` condition is plain text.
    const opener = segments[from][loopWordIndex(segments[from])];
    if (opener !== 'for' && opener !== 'select') return undefined;
    const body = segments.findIndex((words, i) => i > from && (words[0] === 'do' || words[0] === '{'));
    if (body === -1 || segments[body][0] === 'do') return undefined;
    return body + bodySegments(segments.slice(body)).length - 1;
}

/**
 * A refusal for a call of a shell function whose body runs a checked command
 * with what is exported at the call, or where a `cd` before it left the shell, or null. The body was read where it is
 * written, with only the exports before that, but
 * `f() { git diff; }; export GIT_EXTERNAL_DIFF=x; f` and
 * `GIT_EXTERNAL_DIFF=x f` run git with the variable set. `calls` holds the
 * functions being read, so one that calls itself ends.
 */
function calledBodyRefusal(words, state, calls = new Set()) {
    const head = commandWords(words)[0];
    const named = (state.functionDefinitions ?? []).filter((d) => d.name === head && !calls.has(d));
    if (!named.length) return null;
    // An eval's text is parsed for definitions twice, from the line and as the text
    // runs. Counted twice, its body's `cd` would also discount a real one.
    const bodies = [...new Map(named.map((d) => [d.text ?? JSON.stringify([d.segments, d.kept]), d])).values()];
    const inlineEnv = {};
    for (const w of words) {
        if (!isAssignment(w)) {
            if (w === head) break;
            continue;
        }
        const eq = w.indexOf('=');
        inlineEnv[w.slice(0, eq)] = w.slice(eq + 1);
    }
    const inner = startedWith(inlineEnv, state);
    const read = bodies.map((body) => body.segments ?? tokenize(body.text));
    const own = read.flatMap(bodyMoves);
    inner.leftCheckout = movedOutsideBody(state, own);
    // The call makes the body's own moves, so a second call starts after them.
    const made = own.filter((moved) => state.moves?.includes(moved));
    if (made.length) state.moves = [...state.moves, ...made];
    if (!hasExports(inner) && inner.leftCheckout === undefined) return null;
    // The body exports into its own copy: a call may run in a subshell or not at
    // all (`(f)`, `f | cat`, `false && f`), and `declare -x` in a function is
    // local, so a harmless value here must not hide a risky one exported before.
    const start = { ...inner.exportedEnv };
    inner.exportedEnv = { ...start };
    for (const [i, body] of bodies.entries()) {
        const kept = body.kept ?? tokenize(quoteSubstitutions(body.text));
        const r = rerunRefusal(read[i], kept, body.text ?? body.source, inner, new Set([...calls, body]));
        if (r) return r;
    }
    if (Object.hasOwn(inner, 'exits')) state.exits = inner.exits;
    for (const [name, value] of Object.entries(inner.exportedEnv)) {
        if (Object.hasOwn(start, name) && start[name] === value) continue;
        if (!Object.hasOwn(state.exportedEnv ?? {}, name) || riskyEnv({ [name]: value }) !== undefined) {
            (state.exportedEnv ??= {})[name] = value;
        }
    }
    return null;
}

/**
 * A refusal for a substitution that runs a checked command with what the line
 * exported before it (`export GIT_EXTERNAL_DIFF=x; echo "$(git diff)"`), or
 * null. `start` is the state the line itself started from.
 */
function substitutionExportRefusal(command, start) {
    for (const sub of extractSubstitutions(command)) {
        for (const at of substitutionStarts(command, sub)) {
            spend();
            const before = Object.assign(Object.create(start), { exportedEnv: { ...start.exportedEnv } });
            // The command the substitution is part of runs after it and is left out, as in leavesBefore().
            for (const words of tokenize(`${command.slice(0, at)} :`).slice(0, -1)) checkSegment(words, before);
            if (!hasExports(before)) continue;
            const r = checkCommand(sub, before);
            if (r) return r;
        }
    }
    return null;
}

// While allexport is on, a plain assignment is exported as `export NAME=value`
// is: record the ones this hook watches, the way the export branch of
// checkSegment() does, so the git or bats that follows is checked against them.
function exportAssigned(assignments, state) {
    for (const [name, value] of Object.entries(assignments)) {
        // A null value is an assignment whose value is not known (`read NAME`);
        // noteAssigned() records that one for a GH_REPO already exported.
        if (name === 'GH_REPO' && value !== null) state.exportedGhRepo = value;
        if (name === 'PATH' && value !== null) state.exportedPath = value;
        if (isRecordedEnv(name)) {
            (state.exportedEnv ??= {})[name] = value;
        }
    }
}

// ---------------------------------------------------------------------------
// Text fed to a shell on stdin (Danathar/atomic-image-builder#1128)
// ---------------------------------------------------------------------------

// The most text `echo` and `printf` may print into one shell. A printf format
// repeats for the remaining arguments, so a short command can print more than
// Node can hold, and a hook that dies lets the command run.
const MAX_PRINTED = 65536;

// Programs whose arguments can name a shell (`rg bash`, `bat -l bash`) while
// their stdin is only searched or shown, so it is not read as that shell's.
const STDIN_IS_DATA = new Set(['rg', 'bat']);

// A script operand that is stdin under another name.
const STDIN_FILES = new Set(['/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']);

/** Give the segment `to` the stdin of `from`: a program in front of a shell (`setarch x86_64 sh`) hands it on. */
function carryInput(from, to) {
    const { pipedFrom, subshellLine, stdinFrom, hereString, heredocBody } = from;
    return Object.assign(to, { pipedFrom, subshellLine, stdinFrom, hereString, heredocBody });
}

/**
 * True when a shell with these arguments reads its program from stdin: it has
 * no script operand, has -s (the operands are then $1...), or the operand is
 * stdin itself. The name in `bash -o pipefail` is an option's value, not a script.
 */
function readsProgramFromStdin(args) {
    if (args.every((a) => a.startsWith('-'))) return true;
    let i = 0;
    for (; i < args.length; i++) {
        const a = args[i];
        if (a === '--' || a === '-') {
            i++;
            break;
        }
        if (!/^[-+]/.test(a)) break;
        if (/^-[a-zA-Z]*s/.test(a)) return true;
        if (a === '--rcfile' || a === '--init-file' || (/[oO]$/.test(a) && !a.startsWith('--'))) i++;
    }
    return i >= args.length || STDIN_FILES.has(args[i]);
}

// A `)`, any redirections of the subshell, then a pipe (not `||`). The target is
// taken whole (lookahead and \1): if it could give digits back to the next \d*,
// `)>11>11...` with no pipe would backtrack exponentially, past any spend().
const PIPED_PAREN = /\)(?:\s*\d*(?:>&|&>|>>?|<)\s*(?=([^\s|;&()<>]+))\1)*\s*\|(?!\|)/;

/** Note on each segment what pipeFeeders() needs to know about its line. */
function markPipedGroups(command, segments) {
    const subshellPiped = PIPED_PAREN.test(command.replace(/\\\n/g, ''));
    segments.forEach((words, at) => {
        if (words.every((w) => Object.hasOwn(GROUP_CLOSERS, w))) Object.assign(words, { line: segments, at });
        if (subshellPiped) words.subshellLine = segments;
    });
}

/**
 * The segments whose output the shell segment `words` may read: `piped`, the
 * pipeline in front of it, and `grouped`, those that may stand in a group
 * piped into it. When a segment of the pipeline closes a group (`{ ...; }`,
 * `if ...; fi`, `done`), every earlier segment in the line is in `grouped`:
 * where the group began is not tracked. The reader records no pipe after a `)`,
 * so in a line that pipes a subshell every segment is.
 */
function pipeFeeders({ pipedFrom, subshellLine }) {
    const piped = new Set();
    const grouped = new Set(subshellLine);
    let groupEnd = 0;
    let line;
    for (let p = pipedFrom; p; p = p.pipedFrom) {
        spend();
        piped.add(p);
        if (p.line && p.at > groupEnd) ({ line, at: groupEnd } = p);
    }
    for (let k = 0; k < groupEnd; k++) grouped.add(line[k]);
    return { piped: [...piped], grouped: [...grouped].filter((seg) => !piped.has(seg)) };
}

/**
 * segmentReadsUpdater() for a segment that only may feed the shell. A word that
 * could be the updater just because it holds `$` or a brace does not count
 * here, or `for f in a b; do echo "echo $f"; done | sh` would be refused.
 */
function segmentNamesUpdater(seg) {
    return [...seg, seg.stdinFrom ?? ''].some((w) => isScriptName(w) || (!/[{}$]/.test(w) && mayNameScript(w)));
}

function tooMuchPrinted() {
    return new OverBudget(
        `Blocked: this command prints more than ${MAX_PRINTED} characters into a shell, too much to check. ` +
            'Put the commands in a script file, or run them as commands of their own.'
    );
}

// A backslash escape: `\xHH`, `\uHHHH`, `\UHHHHHHHH`, octal, or one character.
// printf's format writes octal as `\NNN`, `echo -e` as `\0NNN`, and `%b` takes both.
const FORMAT_ESCAPE = String.raw`\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|[0-7]{1,3}|[\s\S])`;
const ECHO_ESCAPES = /\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|0[0-7]{0,3}|[\s\S])/g;
const PERCENT_B_ESCAPES = /\\(x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|U[\da-fA-F]{1,8}|0[0-7]{0,3}|[1-7][0-7]{0,2}|[\s\S])/g;
// An escape or a conversion, read in one pass: a `%` that an escape prints starts no conversion.
const FORMAT_PARTS = new RegExp(`${FORMAT_ESCAPE}|%(?:%|([-+ #0-9.*]*)([a-zA-Z]))`, 'g');

/** What the escape `\` + `body` prints. A NUL prints nothing here, as the shell reading it drops it. */
function decodeEscape(body) {
    const numeric = /^(?:[xuU].|[0-7])/.test(body);
    if (!numeric) return ANSI_C_ESCAPES[body] ?? `\\${body}`;
    const hex = /^[xuU]/.test(body);
    const code = hex ? parseInt(body.slice(1), 16) : parseInt(body, 8) & 0xff;
    if (code > 0x10ffff) return `\\${body}`;
    return code ? String.fromCodePoint(code) : '';
}

/** `text` as `echo -e` or `%b` prints it. `stopped` is true after `\c`, which ends all output. */
function decodeEscapes(text, pattern) {
    let stopped = false;
    const decoded = text.replace(pattern, (all, body, at) => {
        if (stopped) return '';
        if (body !== 'c') return decodeEscape(body);
        stopped = true;
        return '';
    });
    return { text: decoded, stopped };
}

/**
 * What `printf FORMAT ARGS...` prints, closely enough to read the commands in
 * it: each conversion prints its argument as written, and the format repeats
 * while arguments remain, as the shell does it.
 */
function printfOutput(format, args) {
    let used = 0;
    let printed = '';
    let before;
    let stopped = false;
    do {
        spend();
        before = used;
        printed += format.replace(FORMAT_PARTS, (all, escape, flags, type) => {
            if (stopped) return '';
            if (escape !== undefined) return decodeEscape(escape);
            if (all === '%%') return '%';
            used += flags.split('*').length - 1; // each `*` takes an argument as a width
            const value = args[used++] ?? '';
            if (type !== 'b') return value;
            const decoded = decodeEscapes(value, PERCENT_B_ESCAPES);
            stopped = decoded.stopped;
            return decoded.text;
        });
        if (printed.length > MAX_PRINTED) throw tooMuchPrinted();
    } while (!stopped && used > before && used < args.length);
    return printed;
}

/**
 * What an `echo` or `printf` segment prints, as `{ text, end, operands }`, or
 * null for any other command. `end` is the newline `echo` prints after `text`,
 * empty with -n or after `\c`; printf's `text` already holds all it prints.
 * `echo` keeps every word after its own leading -n/-e/-E, since a later one is
 * an option of the printed command. `operands` is printf's arguments without
 * the format, read on their own as well, so a format that would hide them
 * (`'# %s'`) refuses no less.
 */
function printedBy(segment) {
    const [name = '', ...rest] = commandWords(segment);
    if (basename(name) === 'echo') {
        let escapes = false;
        let newline = true;
        while (/^-[neE]+$/.test(rest[0] ?? '')) {
            const option = rest.shift();
            escapes ||= option.includes('e');
            newline &&= !option.includes('n');
        }
        const joined = rest.join(' ');
        const { text, stopped } = escapes ? decodeEscapes(joined, ECHO_ESCAPES) : { text: joined, stopped: false };
        return { text, end: newline && !stopped ? '\n' : '' };
    }
    if (basename(name) !== 'printf') return null;
    if (rest[0] === '--') rest.shift();
    // `printf -v NAME FORMAT` prints nothing, but it is read as though it did: that can only refuse more.
    if (rest[0] === '-v') rest.splice(0, 2);
    const [format = '', ...args] = rest;
    return { text: printfOutput(format, args), end: '', operands: args.filter((a) => !a.startsWith('-')).join(' ') };
}

/**
 * The texts the command line feeds a shell that reads its program from stdin:
 * its own here-document and here-string, those of the commands piped into it
 * (`cat <<'EOF' | bash`), and what `echo` and `printf` print into it. The shell
 * reads them one after another, so with several the whole is also read, both
 * a text to a line (`{ echo 'cd /tmp'; echo 'git diff -- x .env'; } | sh`) and
 * exactly as printed, where `echo -n` or `printf` leaves a line unfinished for
 * the next to complete. A segment that does not feed the shell may be among
 * them, so the exact text is also read from after each unfinished line.
 */
function fedTexts(words, feeders) {
    const program = [];
    const exact = [];
    const alone = [];
    let printedLength = 0;
    for (const segment of new Set([words, ...feeders])) {
        spend();
        const printed = printedBy(segment);
        printedLength += printed?.text.length ?? 0;
        if (printedLength > MAX_PRINTED) throw tooMuchPrinted();
        const { heredocBody, hereString } = segment;
        for (const [text, end] of [[heredocBody, ''], [hereString, '\n'], [printed?.text, printed?.end]]) {
            if (text === undefined) continue;
            program.push(text);
            exact.push(text + end);
        }
        if (printed?.operands) alone.push(printed.operands);
    }
    if (program.length > 1) {
        alone.push(program.join('\n'));
        for (let i = 0; i < exact.length; i++) {
            spend();
            if (i === 0 || !exact[i - 1].endsWith('\n')) alone.push(exact.slice(i).join(''));
        }
    }
    return [...program, ...alone];
}

function checkSegment(words, state) {
    spend();
    const { stdinFrom, hereString, heredocBody, inputs, outs } = words;
    let w = words.slice();
    const inlineEnv = {};
    // Set once the segment runs through xargs: xargs appends words it reads at
    // run time, so no argument check below sees the real command line.
    let xargsFed = false;
    for (;;) {
        while (w.length && (isAssignment(w[0]) || (!xargsFed && steppedOver(w[0])) || KEYWORDS.has(w[0]) || w[0] === 'function' || w[0] === 'coproc')) {
            if (isAssignment(w[0])) {
                const eq = w[0].indexOf('=');
                inlineEnv[w[0].slice(0, eq)] = w[0].slice(eq + 1);
            }
            const element = ELEMENT_ASSIGNMENT.exec(w[0]);
            if (element !== null) {
                const value = w[0].slice(w[0].indexOf('=', element[1].length) + 1);
                const r = noteAssigned(element[1], w[0], state) ?? noteIntegerValue(element[1], [value], w[0], state);
                if (r) return r;
            }
            // `function NAME { CMD; }`: the body follows the name. `coproc NAME { CMD; }`
            // names a compound command; `coproc CMD` runs CMD.
            if (w[0] === 'function' || (w[0] === 'coproc' && w[2] === '{')) w.shift();
            w.shift();
        }
        // `for HOME in planted; do git diff; done` assigns HOME before the body runs.
        if ((w[0] === 'for' || w[0] === 'select') && w.length > 1) {
            const what = `${w[0]} ${w[1]}`;
            const r = noteAssigned(w[1], what, state) ?? noteIntegerValue(w[1], w.slice(2), what, state);
            if (r) return r;
            // Under `set -a` the loop variable is exported with each value it takes.
            if (state.allexport === true) exportAssigned({ [w[1]]: null }, state);
        }
        if (!w.length) {
            // Only assignments: they set shell variables, and an exported one keeps its export.
            const name = Object.keys(inlineEnv).find((k) => k.includes('GIT_CONFIG'));
            if (name !== undefined) return blockSettingsEnvOverwrite(`${name}=${inlineEnv[name]}`);
            const home = Object.keys(inlineEnv).find((k) => CONFIG_HOME_ENV.test(k));
            if (home !== undefined) return blockConfigHome(`${home}=${inlineEnv[home]}`);
            const optsRefusal = shellcheckOptsInline(inlineEnv, state);
            if (optsRefusal) return optsRefusal;
            // PATH is exported already, so `PATH=planted:$PATH; git log` reaches the git after it.
            if (Object.keys(inlineEnv).some((k) => PATH_ENV.test(k))) state.pathChanged = true;
            // A loader variable may be exported already, so the statement alone counts.
            for (const [k, value] of Object.entries(inlineEnv)) {
                if (LOADER_ENV.test(k)) (state.exportedEnv ??= {})[k] = value;
            }
            // After `set -a` the statement exports what it assigns.
            if (state.allexport === true) exportAssigned(inlineEnv, state);
            for (const [k, value] of Object.entries(inlineEnv)) {
                noteGhRepo(k, value, state);
                const r = noteIntegerValue(k, [value], `${k}=${value}`, state);
                if (r) return r;
            }
            return null;
        }
        // A command word the shell reads as a checked command (`{git,}`,
        // `$'\x67it'`, `/usr/bin/g?t`) is checked as that command too; see
        // shellReadings(). The word as typed is still read below, as before.
        const readings = shellReadings(w[0]);
        if (readings === null) {
            return block(
                `Blocked: \`${w[0]}\` is a command name whose brace groups make more than ${MAX_BRACE_LEAVES} forms, ` +
                    'too many to read. Spell the command name out.'
            );
        }
        for (const head of readings) {
            const env = Object.entries(inlineEnv).map(([name, value]) => `${name}=${value}`);
            const again = carryInput(words, [...env, ...(xargsFed ? ['xargs'] : []), ...head, ...w.slice(1)]);
            Object.assign(again, { inputs, outs });
            const r = checkSegment(again, state);
            if (r) {
                return {
                    ...r,
                    reason: `The shell reads the command name \`${w[0]}\` as \`${head.join(' ')}\`, so it is checked as that command. ${r.reason}`,
                };
            }
        }
        // The shared reader's reading of the same word: brace groups that can
        // build a checked command in any of their forms, not only the first
        // (`{x,git}` is `x git`), or that make more forms than it reads, are
        // refused, since the words they add are not modelled here.
        if (builtCommandName(w[0], true)?.braces) {
            return block(
                `Blocked: the shell reads the command name \`${w[0]}\` through brace groups that can build a command ` +
                    'this hook checks (or make too many forms to read). Spell the command name out.'
            );
        }
        const cmd = basename(w[0]);
        if (PRIVILEGE.has(cmd)) {
            return block(`Blocked: \`${cmd}\` (privilege escalation) is never run by agents in this repository.`);
        }
        if (!WRAPPERS.has(cmd)) break;
        w = expandWrapperOptions(cmd, w);
        // `env -S 'gh pr create'` / `--split-string=...` runs a command string.
        // Only env's own leading options and NAME=value words are scanned; the
        // wrapped command's arguments (e.g. `--title -Sx`) are not env options.
        if (cmd === 'env') {
            // Take env's leading BASH_FUNC_name%% words out, or the first one reads as the command.
            for (let k = 1; k < w.length; k++) {
                if (BASH_FUNC_WORD.test(w[k])) {
                    const eq = w[k].indexOf('=');
                    inlineEnv[w[k].slice(0, eq)] = w[k].slice(eq + 1);
                    w.splice(k--, 1);
                } else if (!isAssignment(w[k]) && !w[k].startsWith('-') && !['-u', '--unset', '-C', '--chdir', '-a', '--argv0'].includes(w[k - 1])) {
                    break;
                }
            }
            for (let k = 1; k < w.length; k++) {
                const a = w[k];
                if (isAssignment(a)) continue;
                if (!a.startsWith('-')) break; // first word of the wrapped command
                // `env -u GIT_CONFIG_COUNT git ...` removes the GIT_CONFIG_*
                // settings env (.claude/settings.json) for the command it runs.
                const unsetName =
                    a === '-u' || a === '--unset'
                        ? (w[k + 1] ?? '')
                        : /^-u./.test(a)
                          ? a.slice(2)
                          : a.startsWith('--unset=')
                            ? a.slice(8)
                            : undefined;
                if (unsetName !== undefined && removesSettingsEnv(unsetName)) {
                    return blockSettingsEnvRemoval(`env -u ${unsetName}`);
                }
                // `env -i` / `--ignore-environment` / a lone `-` drop the whole
                // environment, the settings env with it; git is refused below.
                if (a === '-i' || a === '--ignore-environment' || a === '-') {
                    state = Object.assign(Object.create(state), { envCleared: true });
                }
                // `env -C DIR git diff -- x .env` starts git in DIR, the same move
                // as `cd DIR && git ...` (see directoryChangeLeaves()).
                if (a === '-C' || a === '--chdir' || a.startsWith('--chdir=') || /^-C./.test(a)) {
                    const separate = a === '-C' || a === '--chdir';
                    const dir = separate ? (w[k + 1] ?? '') : a.startsWith('--chdir=') ? a.slice(8) : a.slice(2);
                    if (state.envMoved === undefined && directoryChangeLeaves('cd', [dir], false) !== null) {
                        state = Object.assign(Object.create(state), { envMoved: separate ? `env ${a} ${dir}` : `env ${a}` });
                    }
                }
                if (['-u', '--unset', '-C', '--chdir', '-a', '--argv0'].includes(a)) {
                    k++;
                    continue;
                }
                let script = null;
                let rest = k + 1;
                if (a === '-S' || a === '--split-string') {
                    script = w[k + 1] ?? '';
                    rest = k + 2;
                } else if (a.startsWith('--split-string=')) script = a.slice(15);
                else if (/^-S./.test(a)) script = a.slice(2);
                if (script === null) continue;
                // Check the string on its own, then as the head of the command
                // that still has the remaining words appended.
                const alone = checkCommand(script, state);
                if (alone) return alone;
                const head = tokenize(script).flat();
                // An option at the start of the string is an env option
                // (`env -S "-i git log"`), so check it with env in front.
                if (head.length && head[0].startsWith('-')) head.unshift('env');
                return checkSegment(carryInput(words, [...head, ...w.slice(rest)]), state);
            }
        }
        // bash's `exec -c` clears the environment just as `env -i` does. The
        // options are already one letter each (`exec -cl` is `-c -l`).
        if (cmd === 'exec') {
            for (let k = 1; k < w.length && w[k].startsWith('-') && w[k] !== '--'; k++) {
                if (w[k] === '-a') k++;
                else if (w[k] === '-c') state = Object.assign(Object.create(state), { envCleared: true });
            }
        }
        // Look through the wrapper to the command it runs: skip its own options
        // (and their values), NAME=value words, and operands such as timeout's duration.
        const idx = targetIndex(cmd, w);
        for (const x of w.slice(1, idx === -1 ? w.length : idx)) {
            if (isAssignment(x)) {
                const eq = x.indexOf('=');
                inlineEnv[x.slice(0, eq)] = x.slice(eq + 1);
            }
        }
        // `unshare -w DIR git diff -- x .env` (--wd) starts the command in DIR and
        // `unshare -R DIR` (--root) in a new root, the same move as `env -C DIR`.
        // expandWrapperOptions() has split packed options and spelled long ones in full.
        if (cmd === 'unshare') {
            const opts = w.slice(1, idx === -1 ? w.length : idx);
            for (let k = 0; k < opts.length; k++) {
                const a = opts[k];
                const separate = a === '-w' || a === '--wd' || a === '-R' || a === '--root';
                const dir = separate
                    ? (opts[k + 1] ?? '')
                    : a.startsWith('--wd=')
                      ? a.slice(5)
                      : a.startsWith('--root=')
                        ? a.slice(7)
                        : /^-[wR]./.test(a)
                          ? a.slice(2)
                          : undefined;
                if (dir === undefined) continue;
                const newRoot = a === '-R' || a === '--root' || a.startsWith('--root=') || a.startsWith('-R');
                if (state.envMoved === undefined && (newRoot || directoryChangeLeaves('cd', [dir], false) !== null)) {
                    state = Object.assign(Object.create(state), { envMoved: separate ? `unshare ${a} ${dir}` : `unshare ${a}` });
                }
                if (separate) k++;
            }
        }
        // `nsenter --wd=DIR git diff -- x .env` (-w, --wd) starts the command in DIR, and
        // entering another mount namespace changes what the paths name, so git behind
        // nsenter is read as started outside this checkout, as behind `env -C DIR`.
        if (cmd === 'nsenter' && state.envMoved === undefined) {
            state = Object.assign(Object.create(state), { envMoved: 'nsenter' });
        }
        if (idx === -1) return null;
        // `watch CMD...` joins its words and runs them with `sh -c` (with -x it runs
        // them directly; the words are also looked through below, so both readings
        // are checked). `flock FILE -c CMD` runs CMD with `sh -c`. Either string
        // sees this segment's PATH, as the shell it starts does.
        const wrapped = () => startedWith(inlineEnv, state);
        if (cmd === 'watch') {
            const r = checkCommand(w.slice(idx).join(' '), wrapped());
            if (r) return r;
        } else if (cmd === 'flock' && (w[idx] === '-c' || w[idx] === '--command')) {
            return checkCommand(w[idx + 1] ?? '', wrapped());
        }
        if (cmd === 'xargs') xargsFed = true;
        w = w.slice(idx);
    }

    // `SHELLCHECK_OPTS=-a shellcheck ...`, also through `env`; see shellcheckOptsRefusal().
    const optsRefusal = shellcheckOptsInline(inlineEnv, state);
    if (optsRefusal) return optsRefusal;
    const cmd = basename(w[0]);
    const args = w.slice(1);
    // `printf '%s\n' --output=FILE | xargs git log` and
    // `printf '%s\n' +n -c CMD | xargs bash -n` reach git and bash with
    // options this hook never sees, under the git log and bash -n allow rules.
    // shellcheck and bats are pre-approved too and print lines of the files
    // they read: `echo ~/.pypirc | xargs shellcheck` and `xargs -a list.txt
    // shellcheck` hand them files no word of the line names.
    if (xargsFed && (cmd === 'git' || cmd === 'node' || cmd === 'nodejs' || cmd === 'shellcheck' || cmd === 'bats' || SHELLS.has(cmd))) {
        return block(
            `Blocked: \`xargs ${cmd}\`; xargs adds arguments read at run time, so this hook cannot check the ` +
                `${cmd} command line the allow rules pre-approve. Write the ${cmd} command out in full instead.`
        );
    }
    // The commands .claude/settings.json pre-approves: none runs with a loader variable set.
    const syntaxCheck = SHELLS.has(cmd) && args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a));
    const nodeTest = (cmd === 'node' || cmd === 'nodejs') && args.includes('--test');
    if (cmd === 'git' || cmd === 'shellcheck' || cmd === 'bats' || syntaxCheck || nodeTest) {
        const loader = Object.keys({ ...(state.exportedEnv ?? {}), ...inlineEnv }).find((k) => LOADER_ENV.test(k));
        if (loader !== undefined) return blockLoaderEnv(cmd, loader);
    }
    // git and bats have their own PATH checks below.
    const pathChanged = state.pathChanged || Object.keys(inlineEnv).some((k) => PATH_ENV.test(k));
    if (pathChanged && (cmd === 'shellcheck' || syntaxCheck || nodeTest)) return blockCheckerPath(cmd);
    const envPath = inlineEnv.PATH ?? state.exportedPath;
    // Nested analysis (`bash -c '...'`, `eval`) sees this segment's PATH and
    // settings, but anything it exports stays inside it, as in a real subshell.
    const nested = (extra = {}) => Object.assign(startedWith(inlineEnv, state), extra);

    // `export -n NAME` and `declare +x NAME` un-export NAME, and an operand
    // that assigns (`declare GIT_CONFIG_COUNT=0`, `readonly ...`) overwrites it.
    // An export (`export NAME=`, `declare -x NAME=`) is recorded below instead,
    // and the git that follows is refused by checkGitEnv().
    if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(cmd)) {
        const unexports = args.some((a) => (cmd === 'export' && /^-[a-zA-Z]*n/.test(a)) || /^\+[a-zA-Z]*x/.test(a));
        const exports = cmd === 'export' || args.some((a) => /^-[a-zA-Z]*x/.test(a));
        for (const a of args) {
            if (a.startsWith('-') || a.startsWith('+')) continue;
            const eq = a.indexOf('=');
            if (!exports && eq !== -1 && a.slice(0, eq).includes('GIT_CONFIG')) return blockSettingsEnvOverwrite(`${cmd} ${a}`);
            const name = eq === -1 ? a : a.slice(0, eq);
            if (eq !== -1 && CONFIG_HOME_ENV.test(name)) return blockConfigHome(`${cmd} ${a}`);
            if (eq !== -1 && PATH_ENV.test(name)) state.pathChanged = true;
            if (eq !== -1 && SHELLCHECK_OPTS_ENV.test(name)) {
                const r = shellcheckOptsRefusal(a.slice(eq + 1), state);
                if (r) return r;
            }
            // `export -n GH_REPO` leaves gh without it, as `unset GH_REPO` does.
            if (unexports && name === 'GH_REPO') state.exportedGhRepo = undefined;
            if (eq !== -1) {
                noteGhRepo(name, a.slice(eq + 1), state);
                const r = noteIntegerValue(name, [a.slice(eq + 1)], `${cmd} ${a}`, state);
                if (r) return r;
            }
            if (unexports && removesSettingsEnv(eq === -1 ? a : a.slice(0, eq))) {
                const flags = args.filter((o) => o.startsWith('-') || o.startsWith('+'));
                return blockSettingsEnvRemoval([cmd, ...flags, a].join(' '));
            }
        }
    }
    // `set -a` (or `set -o allexport`) exports every later assignment, `set +a` stops
    // doing so; what was assigned while it was on stays exported.
    if (cmd === 'set') state.allexport = allexportAfter(args, state.allexport === true);
    if (cmd === 'shopt') state.allexport = shoptAllexportAfter(args, state.allexport === true);
    // `read HOME`, `printf -v HOME`, `mapfile PATH`, `let HOME=...`: the same
    // assignment as the statement, made by a builtin.
    const assigned = assignedNames(cmd, args);
    // Under `set -a` a name the builtin assigns is exported, with a value not known here.
    if (state.allexport === true) exportAssigned(Object.fromEntries(assigned.map((name) => [name, null])), state);
    for (const name of assigned) {
        spend();
        const r = noteAssigned(name, `${cmd} ${name}`, state);
        if (r) return r;
    }
    // `read RANDOM <<< HOME=7`: the value comes from the arguments or the input.
    // They are the same for every name, so they are read once however many of
    // the names are integer variables.
    const integer = assigned.find((name) => INTEGER_VARIABLE.test(name));
    if (integer !== undefined) {
        const values = [...args, hereString ?? '', heredocBody ?? ''];
        const r = noteIntegerValue(integer, values, `${cmd} ${integer}`, state);
        if (r) return r;
    }
    // `unset GIT_CONFIG_COUNT` removes the settings env for every later command,
    // and so do `unset ${!GIT_CONFIG@}` and `v=GIT_CONFIG_COUNT; unset $v`.
    if (cmd === 'unset') {
        const name = args.find(removesSettingsEnv);
        if (name !== undefined) return blockSettingsEnvRemoval(`unset ${name}`);
        if (args.includes('GH_REPO')) state.exportedGhRepo = undefined;
    }
    if (cmd === 'export' || ((cmd === 'declare' || cmd === 'typeset') && args.some((a) => /^-[a-zA-Z]*x/.test(a)))) {
        for (const a of args) {
            if (a.startsWith('GH_REPO=')) state.exportedGhRepo = a.slice(8);
            if (a.startsWith('PATH=')) state.exportedPath = a.slice(5);
            // `export NAME` without a value exports an earlier assignment: value unknown (null).
            const eq = a.indexOf('=');
            const name = eq === -1 ? a : a.slice(0, eq);
            // `export PAGER+=x` appends: WATCHED_ENV anchors PAGER$, so it is matched without the `+`,
            // and the key keeps it for riskyEnv(), which reads `NAME+` as an append.
            if (isRecordedEnv(name)) {
                (state.exportedEnv ??= {})[name] = eq === -1 ? null : a.slice(eq + 1);
            }
        }
        return null;
    }
    // `cd /tmp && git diff -- x .env`: see directoryChangeLeaves().
    // `changedBefore` is what earlier commands did; this command's own mark below
    // must not count against its own `git -C DIR`.
    const changedBefore = state.changed === true;
    const moved = directoryChangeLeaves(cmd, args, state.cdpath || 'CDPATH' in process.env, changedBefore);
    if (moved !== null && state.leftCheckout === undefined) state.leftCheckout = moved;
    noteMove(cmd, args, state);
    // A command that is no directory change or plain git read may have made the
    // directory a later cd names, which the disk read there cannot see yet.
    if (!['cd', 'pushd', 'popd'].includes(cmd) && !treeReader(cmd, args)) state.changed = true;
    if (cmd === 'gh') {
        const envRepo = inlineEnv.GH_REPO ?? state.exportedGhRepo ?? null;
        return checkGh(args, envRepo);
    }
    // `GIT_EXTERNAL_DIFF=x exit` runs an EXIT trap with that variable; checkCommand() reads the action with it.
    if (cmd === 'exit') {
        const atExit = startedWith(inlineEnv, state);
        if (hasExports(atExit)) state.exits = [...(state.exits ?? []), copyState(atExit)];
    }
    if (cmd === 'git') {
        // `HOME=x bash -c 'git log'`, `HOME=x f`: git reads its configuration from there.
        if (state.homeSet !== undefined) return blockConfigHome(state.homeSet);
        if (state.leftCheckout !== undefined) {
            return block(
                `Blocked: \`${state.leftCheckout}\` may move the shell out of this checkout before git runs, and every ` +
                    'operand check here resolves paths against the checkout: `cd /some/dir && git diff -- a.env b` passed ' +
                    'as two in-tree operands, then git ran outside any repository, fell back to --no-index on its own and ' +
                    'printed both files. It is the shell\'s spelling of `git -C DIR`, which is refused for the same reason. ' +
                    'A cd to the project root (`cd "$CLAUDE_PROJECT_DIR"`) or into a literal relative path inside the ' +
                    'checkout (`cd tests`) is not refused; otherwise run git from the checkout and name the paths.'
            );
        }
        // The session already sits outside the checkout; see sessionState().
        if (state.sessionOutside !== undefined) {
            return block(
                `Blocked: the session's working directory, ${state.sessionOutside}, is outside this checkout, so git ` +
                    'would run there, and every operand check here resolves paths against the checkout: from a ' +
                    'directory outside any repository `git diff -- notes.txt .env` falls back to --no-index on its own ' +
                    'and prints both files. The Bash tool keeps a `cd` from an earlier call, so this is the same ' +
                    'directory change as `cd /some/dir && git diff`, made in another call. Run `cd "$CLAUDE_PROJECT_DIR"` ' +
                    'as a call of its own first, then run the command.'
            );
        }
        // `systemd-run` starts git as a service; see the systemd-run case below.
        if (state.serviceRun && state.serviceRun !== 'systemd-run') {
            return block(
                `Blocked: \`${state.serviceRun}\` can start git in another folder (` +
                    (state.serviceRun === 'bwrap'
                        ? '`--chdir`) or with settings of its own (`--setenv`), and `--clearenv` drops this session\'s environment'
                        : '`--directory`) or with settings of its own (`--env`), and without this session\'s environment') +
                    ', the GIT_CONFIG_* settings env in .claude/settings.json included. Every operand check here resolves paths against ' +
                    'the checkout, so `' + state.serviceRun + ' ... git diff -- x .env` passed as two in-tree operands, ' +
                    'then git ran outside any repository, fell back to --no-index on its own and printed both files. ' +
                    `Run git from the checkout without ${state.serviceRun}.`
            );
        }
        if (state.serviceRun) {
            return block(
                'Blocked: `systemd-run` starts git as a service of the service manager: in the home folder unless ' +
                    '`--working-directory=` or `-p WorkingDirectory=` names another, and without this session\'s ' +
                    'environment, the GIT_CONFIG_* settings env in .claude/settings.json included. Every operand check ' +
                    'here resolves paths against the checkout, so `systemd-run --user -P git diff -- .bashrc ' +
                    '.ssh/id_ed25519` passed as two in-tree operands, then git ran outside any repository, fell back ' +
                    'to --no-index on its own and printed both files. Run git from the checkout without systemd-run.'
            );
        }
        if (state.pathChanged || Object.keys(inlineEnv).some((k) => PATH_ENV.test(k))) return blockGitPath('PATH=... git');
        const refusal = checkGit(args, inlineEnv, state.exportedEnv ?? {});
        if (refusal) return refusal;
        // `git rebase -x CMD`, `git bisect run CMD`, ...: git hands CMD to `sh -c`,
        // so it is checked as that shell's text; see GIT_COMMAND_RUNNERS.
        for (const text of commandsGitRuns(args)) {
            const r = checkSegment(['sh', '-c', text], nested());
            if (r) {
                return {
                    ...r,
                    reason: `git is asked to run \`${text}\`, so it is checked as though it stood alone. ${r.reason}`,
                };
            }
        }
        // `git log --stdin <.env` quotes each line it cannot read as a revision
        // (`fatal: bad revision 'TOKEN=...'`), so no git reads a secret file on stdin.
        // With --stdin a word bash expands (`< $F`) is refused as well.
        if (stdinFrom !== undefined && (args.includes('--stdin') || namesSecretFile(stdinFrom) || DUP_FD.test(stdinFrom))) {
            const secret = checkSecretFileRead('git', [], stdinFrom);
            if (secret) return secret;
        }
        // `git log --stdin <.env 4<x.sh`: the reader reports the last input redirection only.
        for (const target of inputs ?? []) {
            if (!args.includes('--stdin') && !namesSecretFile(target) && !DUP_FD.test(target)) continue;
            const secret = checkSecretFileRead('git', [], target);
            if (secret) return secret;
        }
        if (args.includes('--stdin')) {
            const secret = checkSecretStdinText('git', hereString, heredocBody);
            if (secret) return secret;
        }
        const gitMoved = gitDirectoryLeaves(args, changedBefore);
        if (gitMoved !== null) {
            return block(
                `Blocked: \`${gitMoved}\` starts git outside this checkout, where every operand check here resolves ` +
                    'paths against the wrong directory: `git -C /some/dir diff -- a.env b` passed as two in-tree ' +
                    'operands, then git ran outside any repository, fell back to --no-index on its own and printed ' +
                    'both files; in another repository git reads that repository\'s config. It is the same move as ' +
                    '`cd /some/dir && git ...`. `git -C .` and `git -C` into a literal relative path inside the ' +
                    'checkout (`git -C tests`) are refused only after an earlier command in the same call other than ' +
                    '`cd`, `pushd`, `popd` or `git status`, `diff`, `log` or `show`, which may have replaced the folder ' +
                    'with a link: run that git command as a call of its own. Otherwise run git from the checkout and ' +
                    'name the paths.'
            );
        }
        if (state.envMoved !== undefined) {
            return block(
                `Blocked: \`${state.envMoved}\` starts git outside this checkout, where every operand check here ` +
                    'resolves paths against the wrong directory: `env -C /some/dir git diff -- a.env b` passed as two ' +
                    'in-tree operands, then git ran outside any repository, fell back to --no-index on its own and ' +
                    'printed both files. It is the same move as `cd /some/dir && git ...`. Run git from the checkout ' +
                    'and name the paths.'
            );
        }
        // Redirections written on git itself; see gitRedirectRefusal().
        if (!state.envCleared) return gitRedirectRefusal(outs, stdinFrom, inputs);
        return block(
            'Blocked: `env -i` (`--ignore-environment`, a lone `-`) and `exec -c` run git without the GIT_CONFIG_* ' +
                'settings env in .claude/settings.json that stops a committed repository folder from running a ' +
                'program. Run git without clearing the environment.'
        );
    }
    if (cmd === 'node' || cmd === 'nodejs') {
        return checkNode(cmd, args, { ...(state.exportedEnv ?? {}), ...inlineEnv }) ??
            (args.includes('--test') ? approvedWriteRefusal(`${cmd} --test`, outs) : null);
    }
    if (mayNameScript(w[0])) return checkUpdaterRun(envPath, state, `Running ${w[0]}`);
    // A refusal when the stdin this command runs as a program holds the updater
    // (`cat openaudible-autoupdate.sh | bash`), else null.
    const { piped, grouped } = pipeFeeders(words);
    const stdinUpdaterRefusal = () => {
        // `bash <<< "$(cat openaudible-autoupdate.sh)"`: the here-string expands to the updater.
        const hereReads = hereString !== undefined && extractSubstitutions(hereString).some(readsUpdater);
        const pipeReads = piped.some(segmentReadsUpdater) || grouped.some(segmentNamesUpdater);
        return hereReads || (stdinFrom !== undefined && mayNameScript(stdinFrom)) || pipeReads
            ? checkUpdaterRun(envPath, state, `\`${cmd}\` reading ${SCRIPT}.sh on stdin`)
            : null;
    };
    // eval runs its text in this shell, not a subshell: a cd, pushd or export
    // inside it holds for every later command, so `eval 'cd /tmp'; git diff
    // -- x .env` runs git in /tmp as `cd /tmp; git diff -- x .env` does. What
    // the text changed is carried back to this shell's state. A PATH change
    // seen there is kept too, even one written before eval (`PATH=x eval ...`):
    // in POSIX mode that assignment outlives eval, and keeping it only refuses more.
    // A recorded variable in front of eval is kept the same way when nothing was
    // exported under its name before. When something was, bash usually puts that
    // value back after eval (`export GIT_PAGER=x; GIT_PAGER=cat eval true` leaves
    // x), but not in POSIX mode, nor when the text unsets the name first or uses
    // `declare -g`. So the earlier value comes back only when what eval leaves is
    // harmless; a risky value left by eval is kept.
    // `source /dev/stdin` runs the text it reads the same way.
    const runHere = (text) => {
        const restored = Object.keys(inlineEnv)
            .filter((name) => Object.hasOwn(state.exportedEnv ?? {}, name))
            .map((name) => [name, state.exportedEnv[name]]);
        const inner = nested();
        const startExportedPath = inner.exportedPath;
        const r = checkCommand(text, inner);
        if (r) return r;
        for (const key of ['leftCheckout', 'changed', 'cdpath', 'exportedGhRepo', 'exportedEnv', 'allexport', 'traps', 'moves', 'exits', 'functionDefinitions', 'gitFunctions']) {
            if (Object.hasOwn(inner, key)) state[key] = inner[key];
        }
        if (inner.exportedPath !== startExportedPath) state.exportedPath = inner.exportedPath;
        if (inner.pathChanged) state.pathChanged = true;
        for (const [name, value] of restored) {
            if (riskyEnv({ [name]: state.exportedEnv[name] }) === undefined) state.exportedEnv[name] = value;
        }
        return null;
    };
    if (cmd === 'source' || cmd === '.') {
        if (args.some(mayNameScript)) return checkUpdaterRun(envPath, state, `Sourcing ${args.find(mayNameScript)}`);
        // `source /dev/stdin <<< 'git log --output=x'` runs that text here, as eval
        // does. What a pipe feeds it runs in a subshell; reading it the same way
        // only refuses more.
        if (!STDIN_FILES.has(args[0] === '--' ? args[1] : args[0])) return null;
        const updater = stdinUpdaterRefusal();
        if (updater) return updater;
        for (const text of fedTexts(words, [...piped, ...grouped])) {
            const r = runHere(text);
            if (r) return r;
        }
        return null;
    }
    // bats sources each file it is given to find its tests, so the file's
    // top-level code runs: `bats openaudible-autoupdate.sh` runs the updater
    // under the pre-approved `bats` rule. Same for --setup-suite-file and a
    // formatter given by path. A file outside the checkout is refused like
    // shellcheck's, since bats runs it rather than only reading it.
    if (cmd === 'bats') {
        const envRefusal = batsEnvRefusal(inlineEnv, state.exportedEnv);
        if (envRefusal) return envRefusal;
        const target = batsUpdaterArg(args);
        if (target !== undefined) return checkUpdaterRun(envPath, state, `\`bats ${target}\``);
        // The stubs PATH the updater needs under bats stays allowed.
        if (pathChanged && (state.noStubs || !stubsDirOk(envPath))) return blockCheckerPath(cmd);
        const textSecret = checkSecretStdinText(cmd, hereString, heredocBody) ?? checkSecretInputs(cmd, inputs, /\.(?:bats|bash|sh)$/);
        if (textSecret) return textSecret;
        const textValues = batsTextValues(args);
        return checkSecretFileRead(cmd, args, stdinFrom, /\.(?:bats|bash|sh)$/, textValues) ??
            checkerOutsideRefusal(cmd, args.filter((_, i) => !textValues.has(i)), stdinFrom, inputs, state) ??
            approvedWriteRefusal(cmd, outs);
    }
    if (cmd === 'shellcheck') {
        return checkSecretStdinText(cmd, hereString, heredocBody) ?? checkSecretInputs(cmd, inputs, /\.(?:sh|bash|bats)$/) ??
            checkSecretFileRead(cmd, args, stdinFrom, /\.(?:sh|bash|bats)$/) ??
            checkSourcedRefusal(args) ??
            checkerOutsideRefusal(cmd, args, stdinFrom, inputs, state) ??
            approvedWriteRefusal(cmd, outs);
    }
    if (SHELLS.has(cmd)) {
        // `bash -n` is pre-approved in .claude/settings.json because -n parses a
        // script without running it, but a later `+n` or `+o noexec` turns -n off
        // again: `bash -n +n -c 'cmd'` runs cmd with no prompt. Refuse any word
        // beginning with + in a -n invocation, and any word bash could rewrite
        // into one first (`{+,+}n`, `?n` beside a file named +n, `$X`).
        if (args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) {
            const bad = args.find((a) => a.startsWith('+') || /[{}*?[$`]/.test(a));
            if (bad !== undefined) {
                return block(
                    `Blocked: \`${cmd} -n ... ${bad}\`; -n only parses a script, and +n or +o noexec turns that off ` +
                        'so the command would run under the syntax-check allow rule. Check syntax with `bash -n FILE` only; ' +
                        'run a script as itself so the permission rules see it.'
                );
            }
        }
        // fish takes code from -c/--command and -C/--init-command (each may repeat,
        // with the value attached or in the next word); every one of them runs.
        // Other shells run the first non-option word after -c
        // (`sh -c -- 'cmd'`, `sh -c -x 'cmd'`).
        let scripts;
        if (cmd === 'fish') scripts = fishScripts(args);
        else {
            const c = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
            const script = c === -1 ? undefined : args.slice(c + 1).find((a) => !a.startsWith('-'));
            scripts = script === undefined ? [] : [script];
        }
        for (const script of scripts) {
            // `bash -c "$(cat openaudible-autoupdate.sh)"`: the whole script text is the updater.
            if (/^\$\([\s\S]*\)$|^`[\s\S]*`$/.test(script.trim()) && extractSubstitutions(script).some(readsUpdater)) {
                return checkUpdaterRun(envPath, state, `\`${cmd} -c\` reading ${SCRIPT}.sh`);
            }
            // `bash -a -c`, `bash -o allexport -c`: the script runs with allexport on.
            const r = checkCommand(script, nested(cmd === 'fish' ? {} : { allexport: allexportAfter(args, state.allexport === true) }));
            if (r) return r;
        }
        // A -c after the first operand is only a positional parameter: the operand
        // is the script file, read (and printed on a parse error) like any other.
        if (scripts.length && (cmd === 'fish' || leadingCIndex(args) !== -1)) {
            // `bash -n -c true >.claude/hooks/guard-bash.mjs` still matches the pre-approved `bash -n`
            // row, and the shell opens the file for writing before it starts, so refuse the write here too.
            const written = args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))
                ? approvedWriteRefusal(`${cmd} -n`, outs)
                : null;
            return written ?? null;
        }
        // Without -c the shell reads its script from an operand or stdin, and
        // prints the lines it cannot parse, under `bash -n` with no prompt.
        // The stdin word is refused when bash expands it (`bash -n < .e*`).
        const secret = checkSecretFileRead(cmd, args, stdinFrom) ?? checkSecretStdinText(cmd, hereString, heredocBody) ??
            checkSecretInputs(cmd, inputs);
        if (secret) return secret;
        // `bash -n file` only parses the file; any other shell invocation runs it.
        const syntaxOnly = args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a));
        // The pre-approved `bash -n` prints the lines it cannot parse of a file outside the checkout too.
        if (syntaxOnly) {
            const outside = checkerOutsideRefusal(`${cmd} -n`, args, stdinFrom, inputs, state);
            if (outside) return outside;
            const written = approvedWriteRefusal(`${cmd} -n`, outs);
            if (written) return written;
        }
        const target = args.find(mayNameScript);
        if (!syntaxOnly && target !== undefined) return checkUpdaterRun(envPath, state, `\`${cmd} ${target}\``);
        // No script operand: the shell reads its program from stdin
        // (`cat openaudible-autoupdate.sh | bash`, `bash -s < openaudible-autoupdate.sh`).
        if (!syntaxOnly && readsProgramFromStdin(args)) {
            const updater = stdinUpdaterRefusal();
            if (updater) return updater;
            // With stubs on PATH the updater may run, but the rest of the text is still checked.
            for (const text of fedTexts(words, [...piped, ...grouped])) {
                const r = checkCommand(text, nested());
                if (r) return r;
            }
        }
        return null;
    }
    if (cmd === 'eval') return runHere(args.join(' '));
    if (DNF.has(cmd)) return checkDnf(cmd, args);
    if (cmd === 'rpm') return checkRpm(args);
    if (cmd === 'rpm-ostree' || cmd === 'bootc' || cmd === 'pkcon') return checkImageTool(cmd, args);
    if (cmd === 'systemctl') return checkSystemctl(args);
    if (cmd === 'find') return checkFindExec(args, nested());
    if (cmd === 'systemd-run' || cmd === 'flatpak-spawn' || cmd === 'bwrap') {
        // They run a command outside this shell's PATH and cwd: look through to it,
        // always as a real (non-stubbed) run. `systemd-run` starts it as a
        // service, in the home folder unless `--working-directory=` or
        // `-p WorkingDirectory=` names another, and without this session's
        // environment (`--setenv=HOME=DIR` plants one), so git behind it is
        // refused whatever its arguments are. `flatpak-spawn --directory=DIR`/`--env=VAR=VALUE`
        // and `bwrap --chdir DIR` move git or hand it settings the same way, so git
        // behind them is refused too. Their options are not modelled:
        // every later word naming a command this hook checks, and every command
        // string, is checked as well, as behind a program no rule lists.
        const at = args.findIndex((a) => isScriptName(a) || LOOKTHROUGH.has(basename(a)));
        const real = Object.assign(Object.create(state), { noStubs: true, exportedPath: undefined });
        real.serviceRun = cmd;
        if (at !== -1) {
            const r = checkSegment(carryInput(words, args.slice(at)), real);
            if (r) return r;
        }
        const behind = checkUnlistedProgram(w, inlineEnv, real, words);
        if (behind) return behind;
        const target = args.find((a) => a.includes(SCRIPT));
        return target === undefined ? null : block(`Blocked: \`${cmd} ${target}\` would run openaudible-autoupdate.sh outside any stub or container.`);
    }
    if (CONTAINER_ENTER.has(cmd)) return checkContainerEnter(cmd, args, state, words);
    // A trap action runs in this shell, before every simple command for DEBUG:
    // `trap 'exec <.env' DEBUG; git log --stdin` opens the file for that git.
    // The action is read as a command line of its own.
    if (cmd === 'trap') {
        const action = trapAction(args);
        if (action !== undefined) {
            const r = checkCommand(action, nested());
            if (r) return r;
            // It runs later: checkCommand() reads it again with what is exported by then.
            state.traps = [...(state.traps ?? []), { action, at: copyState(nested()) }];
        }
    }
    if (CONTAINER_ENGINES.has(cmd)) {
        // `docker container exec ...` / `podman container run ...` are the long
        // forms of `exec` / `run`; judge them the same way.
        const words = args.filter((a) => !a.startsWith('-'));
        const sub = words[0] === 'container' ? words[1] : words[0];
        // `exec`/`attach` reach long-lived containers, including the distrobox
        // container (distrobox containers are podman containers).
        if (sub === 'exec' || sub === 'attach') {
            return block(`Blocked: \`${cmd} ${sub}\` enters an existing container, possibly the real distrobox one; use \`${cmd} run\` with a throwaway container.`);
        }
        // A container run that mentions the updater is exempt only when it is
        // the e2e harness (a path containing tests/e2e).
        const named = args.find((a) => a.includes(SCRIPT));
        if (named !== undefined && !args.some((a) => /(^|\/)tests\/e2e(\/|$)/.test(a))) {
            return block(`Blocked: \`${cmd}\` with ${named} is not the tests/e2e harness; container runs of the updater are only allowed via tests/e2e.`);
        }
        return null;
    }
    return checkUnlistedProgram(w, inlineEnv, state, STDIN_IS_DATA.has(cmd) ? undefined : words);
}

// Every place the substitution with body `sub` may open in `command`: each
// occurrence of its text after `$(`, a backtick, `<(` or `>(`. The same text can
// also sit earlier in the line in quotes, an escaped string or a heredoc, where it
// is no substitution, and a search for the first one alone would read the line
// only up to there and miss a `cd` before the real one. Every occurrence is read,
// so the real one is among them. The end of the line when none is found, which
// reads every command before.
function substitutionStarts(command, sub) {
    const starts = [];
    for (const open of ['$(', '`', '<(', '>(']) {
        for (let i = command.indexOf(open + sub); i !== -1; i = command.indexOf(open + sub, i + 1)) starts.push(i);
    }
    return starts.length ? starts : [command.length];
}

// True when `prefix`, the line up to a substitution, holds a complete command
// that is no directory change or plain git read (see treeReader()): one that may
// have made the directory a `cd` in the substitution names. The command the
// substitution is part of (`echo` in `echo $(...)`) runs after it and is left out.
function changesBefore(prefix) {
    const segments = tokenize(`${prefix} :`).slice(0, -1);
    return segments.some((words) => {
        const first = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w));
        if (first === -1) return false;
        const rest = words.slice(first);
        const cmd = basename(rest[0]);
        return !['cd', 'pushd', 'popd'].includes(cmd) && !treeReader(cmd, rest.slice(1));
    });
}

// wrapperTarget() for the wrapper `cmd`. The shared reader takes any -v among
// the words as `command -v`, a lookup that runs nothing. Only an option of
// `command` itself is that: `command -p printf -v HOME 1` runs printf, whose -v
// is its own.
function targetIndex(cmd, w) {
    const idx = wrapperTarget(w);
    if (idx !== -1 || cmd !== 'command') return idx;
    let k = 1;
    while (k < w.length && w[k].startsWith('-') && w[k] !== '--') k++;
    const lookup = w.slice(1, k).some((a) => /^-[a-zA-Z]*[vV]/.test(a));
    if (w[k] === '--') k++;
    return !lookup && k < w.length ? k : -1;
}

// The words of the command a segment runs, read as checkSegment() reads them:
// leading NAME=value words and shell keywords (`if`, `then`, `do`, `while`, `{`,
// `!`, ...) are stepped over, and so are the wrappers (`time`, `builtin`,
// `command`, `env`, ...) with their own options, down to the command they run.
// Empty when the segment runs no command, or the wrapper only looks one up.
function commandWords(words) {
    let w = words.slice();
    let xargsFed = false;
    for (;;) {
        while (w.length && (isAssignment(w[0]) || (!xargsFed && steppedOver(w[0])) || KEYWORDS.has(w[0]) || w[0] === 'function' || w[0] === 'coproc')) {
            // `function NAME { CMD; }` and `coproc NAME { CMD; }`: the body follows the name.
            if (w[0] === 'function' || (w[0] === 'coproc' && w[2] === '{')) w.shift();
            w.shift();
        }
        if (!w.length || !WRAPPERS.has(basename(w[0]))) return w;
        const cmd = basename(w[0]);
        w = expandWrapperOptions(cmd, w);
        const idx = targetIndex(cmd, w);
        if (idx === -1) return [];
        if (cmd === 'xargs') xargsFed = true;
        w = w.slice(idx);
    }
}

// The first directory change among the complete commands of `prefix`, the line
// up to a substitution, that may move the shell out of the checkout, as
// directoryChangeLeaves() shows it; null when none does. Bash runs the
// substitution after those commands, so `cd /tmp; x=$(git diff -- x .env)`
// runs git in /tmp just as `cd /tmp && git diff -- x .env` does. `changed`
// follows the commands as checkSegment() does, so a link made earlier in the
// prefix is followed by a later relative `cd`. The command the substitution is
// part of runs after it and is left out, as in changesBefore().
function leavesBefore(prefix, state) {
    const cdpath = state.cdpath || 'CDPATH' in process.env;
    let changed = state.changed === true;
    for (const words of tokenize(`${prefix} :`).slice(0, -1)) {
        const rest = commandWords(words);
        if (!rest.length) continue;
        const cmd = basename(rest[0]);
        const moved = directoryChangeLeaves(cmd, rest.slice(1), cdpath, changed);
        if (moved !== null) return moved;
        if (!['cd', 'pushd', 'popd'].includes(cmd) && !treeReader(cmd, rest.slice(1))) changed = true;
    }
    return null;
}

// True when a complete command of `prefix` is eval, source or `.`.
function runsTextHere(prefix) {
    return tokenize(`${prefix} :`).slice(0, -1).some((words) => ['eval', 'source', '.'].includes(commandWords(words)[0]));
}

// What the complete commands of `prefix`, the line up to a substitution, leave
// behind: every directory change and function call among them, recorded as
// checkCommand() records them. Their refusals are left to checkCommand().
function stateBefore(prefix, state) {
    const before = Object.assign(Object.create(state), { exportedEnv: { ...state.exportedEnv } });
    for (const words of tokenize(`${prefix} :`).slice(0, -1)) {
        spend();
        if (!checkSegment(words, before)) calledBodyRefusal(words, before);
    }
    return before;
}

/** Analyse a command line. Returns null if allowed, else { blocked, reason }. */
export function checkCommand(command, state = {}) {
    if (command.includes('CDPATH')) state.cdpath = true;
    for (const name of arithmeticNames(command)) {
        const r = noteAssigned(name, `(( ${name} ))`, state);
        if (r) return r;
    }
    for (const name of numberTestNames(command)) {
        const r = noteAssigned(name, `[[ ${name} ]]`, state);
        if (r) return r;
    }
    for (const name of descriptorVariableNames(command)) {
        const r = noteAssigned(name, `{${name}}>`, state);
        if (r) return r;
    }
    // The shell functions whose body runs git, defined here or in the text
    // around this one (an eval's text sees the functions defined before it).
    const functions = gitFunctions(command, state.gitFunctions);
    if (functions.size) state.gitFunctions = functions;
    // Every shell function defined here or in the text around this one, for carriedRedirectRefusal().
    const definitions = [...(state.functionDefinitions ?? []), ...functionDefinitions(command)];
    if (definitions.length) state.functionDefinitions = definitions;
    const attributed = attributeNamedEnvironment(command);
    if (attributed !== undefined) {
        return block(
            `Blocked: this command gives a variable the integer (-i) or reference (-n) attribute and also names ` +
                `\`${attributed}\`. After \`declare -i n\`, \`n=${attributed}=1\` assigns ${attributed} as arithmetic, and ` +
                `after \`declare -n r=${attributed}\`, \`r=x\` assigns it itself, with no NAME=value word for it either ` +
                'way, and HOME, PATH and the GIT_CONFIG_* settings env reach git. Use another variable name, or leave ' +
                'the attribute off.'
        );
    }
    for (const sub of extractSubstitutions(command)) {
        // Read before the body is: its own commands set the flag too.
        const changed = state.changed === true;
        const r = checkCommand(sub, state);
        if (r) return r;
        // Bash runs the substitution after the commands before it on the line, so
        // `ln -s / t; x="$(cd t && git diff -- x .env)"` follows the link ln made:
        // read the body once more as after such a command (see directoryChangeLeaves()).
        // The body's text may also appear earlier in the line outside any
        // substitution (see substitutionStarts()), so every occurrence is read.
        for (const start of substitutionStarts(command, sub)) {
            // `cd /tmp; x=$(git diff -- x .env)`: git in the body runs where the cd
            // before it moved the shell, so read the body as after that cd.
            const left = state.leftCheckout === undefined ? leavesBefore(command.slice(0, start), state) : null;
            // A function called there is read with every move before it: its own `cd`
            // alone would be discounted against its body (see movedOutsideBody()).
            // eval and source run text here, which may move the shell or define a function.
            const before = state.leftCheckout === undefined &&
                (left !== null || state.functionDefinitions || runsTextHere(command.slice(0, start)))
                ? stateBefore(command.slice(0, start), state)
                : null;
            const leftCheckout = left ?? before?.leftCheckout;
            // `source /dev/stdin <<< 'f() { git diff; }'; x=$(f >.env)`: no move, but f is new.
            const sourced = before !== null && runsTextHere(command.slice(0, start));
            if (leftCheckout !== undefined || sourced) {
                const moves = before?.moves ?? (leftCheckout === undefined ? state.moves : [leftCheckout]);
                const { functionDefinitions, gitFunctions } = before ?? state;
                const moved = checkCommand(sub, Object.assign(Object.create(state), { leftCheckout, moves, functionDefinitions, gitFunctions }));
                if (moved) return moved;
            }
            if (!changed && changesBefore(command.slice(0, start))) {
                const again = checkCommand(sub, Object.assign(Object.create(state), { changed: true }));
                if (again) return again;
            }
        }
    }
    const start = copyState(state);
    const trapsBefore = state.traps?.length ?? 0;
    // The loops still open: where each starts, the state it started with, and
    // where its closing brace is when no `done` closes it.
    const loops = [];
    const inputs = numberedInputTargets(command);
    const segments = tokenize(command);
    markPipedGroups(command, segments);
    let kept;
    for (const [i, words] of segments.entries()) {
        if (inputs !== null) words.inputs = inputs;
        if (opensLoop(words)) loops.push({ from: i, at: copyState(state), end: braceLoopEnd(segments, i) });
        const r = checkSegment(words, state) ?? calledBodyRefusal(words, state);
        if (r) return r;
        // The next pass runs the loop's commands with what this one exported, and
        // where it left the shell: `for i in 1 2; do git diff; export GIT_EXTERNAL_DIFF=x; done`,
        // `for i in 1 2; do git diff -- a .env; cd /tmp; done`.
        while (loops.length && (loops.at(-1).end ?? (words[0] === 'done' ? i : -1)) === i) {
            const { from, at, end } = loops.pop();
            if (reachesLater(state)) {
                kept ??= tokenize(quoteSubstitutions(command));
                // The two readings line up segment for segment; if not, read them all.
                // bash expands a `for NAME in ...` list once, so no later pass reads it.
                const first = hasWordList(segments[from]) ? from + 1 : from;
                const body = kept.length === segments.length ? kept.slice(first, i) : kept;
                const again = rerunRefusal(segments.slice(first, i), body, command, withLaterChanges(at, state));
                if (again) return again;
            }
            // One `done` closes one loop; a brace may close several (`{ for ...; { ...; } }`).
            if (end === undefined) break;
        }
    }
    if (hasExports(state)) {
        const inSubstitution = substitutionExportRefusal(command, start);
        if (inSubstitution) return inSubstitution;
    }
    // A trap action runs later, with what the line has exported by then and where
    // it left the shell: `trap 'git diff' EXIT; export GIT_EXTERNAL_DIFF=x`, also
    // one set by the text of an eval. An `exit` hands it the variables in front of it.
    const traps = (state.traps ?? []).slice(trapsBefore);
    for (const final of traps.length ? [state, ...(state.exits ?? [])] : []) {
        if (!reachesLater(final)) continue;
        for (const { action, at } of traps) {
            const r = checkCommand(action, withLaterChanges(at, final));
            if (r) return r;
        }
    }
    // Read after every segment's own rules, so a refusal they give keeps its message.
    for (const words of segments) {
        const r = execInputRefusal(words);
        if (r) return r;
    }
    // state holds the functions text run by source defined, too.
    const known = state.gitFunctions ?? functions;
    const defined = state.functionDefinitions ?? definitions;
    // A redirection on a call of a function that runs git, or on an eval whose text does.
    for (const words of segments) {
        const r = callRunRefusal(words, known);
        if (r) return r;
    }
    // The same redirections reach every other command the group, call or eval runs, the pre-approved checkers included.
    const recheck = (inner, from, where) => carriedRedirectRefusal(inner, from, where, state, defined);
    for (const words of segments) {
        const head = commandWords(words)[0];
        if (head !== 'eval' && !defined.some((d) => d.name === head)) continue;
        const r = recheck([words], words, head === 'eval' ? 'on `eval`' : `on a call of the shell function \`${head}\``);
        if (r) return r;
    }
    let substitutionsRunGit;
    const runGit = () => (substitutionsRunGit ??= extractSubstitutions(command).some((sub) => holdsGit(sub, known)));
    return keywordGroupRefusal(segments, runGit, known, recheck) ?? subshellGroupRefusal(command, known, recheck);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// The state a command starts from, read from the hook payload. The Bash tool
// keeps a `cd` from an earlier call and sends the directory it is in as the
// payload's `cwd`. When that directory is outside the checkout, git runs there
// and every operand check here resolves paths against the wrong directory:
// outside any repository `git diff -- notes.txt .env` falls back to --no-index
// on its own and prints both files. It is the same move as `cd /some/dir && git
// diff`, made in an earlier call, so every git in the string is refused (see
// checkSegment()). No `cwd`, the root or a directory inside it starts clean.
function sessionState(payload) {
    const where = payload?.cwd;
    if (typeof where !== 'string' || !where) return {};
    const root = checkoutRoot();
    const session = realPathOf(where);
    return session === root || session.startsWith(`${root}/`) ? {} : { sessionOutside: where };
}

export function main(check = checkCommand, budgetMs = BUDGET_MS) {
    // Claude Code blocks only on exit 2; any other failure (an uncaught
    // exception exits 1) lets the command run. So nothing may escape this function.
    try {
        let payload;
        try {
            payload = JSON.parse(readFileSync(0, 'utf8'));
        } catch {
            process.stderr.write('guard-bash: could not parse hook input as JSON; blocking (fail closed).\n');
            process.exit(2);
        }
        if (payload?.tool_name && payload.tool_name !== 'Bash') process.exit(0);
        const command = payload?.tool_input?.command;
        if (typeof command !== 'string' || !command.trim()) process.exit(0);

        startBudget(budgetMs);
        const result = check(command, sessionState(payload));
        if (result) {
            process.stderr.write(`guard-bash: ${result.reason}\n`);
            process.exit(2);
        }
    } catch (err) {
        if (err instanceof OverBudget) {
            process.stderr.write(`guard-bash: ${err.message}\n${GUIDANCE}\n`);
            process.exit(2);
        }
        process.stderr.write(`guard-bash: internal error (${err?.message ?? err}); blocking (fail closed).\n`);
        process.exit(2);
    }
    process.exit(0);
}

/** True when this file is the program being run (also through a symlink); never fails open. */
function isMain() {
    const arg = process.argv[1];
    if (!arg) return false;
    const self = fileURLToPath(import.meta.url);
    if (resolve(arg) === self) return true;
    try {
        return realpathSync(arg) === self;
    } catch {
        // Cannot tell: assume we are the hook if the file is named like it.
        return basename(arg) === 'guard-bash.mjs';
    }
}

if (isMain()) main();
