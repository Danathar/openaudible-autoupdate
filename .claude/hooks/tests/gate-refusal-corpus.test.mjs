// Runs the fleet's shared refusal corpus against this repository's Bash gate.
//
// Each repository in the fleet keeps its own PreToolUse gate, and the copies
// are separate code: a bypass fixed in one says nothing about the others.
// tests/fixtures/gate-refusal-corpus.json is the one table they share. Each
// row is a command, the verdict every gate has to reach, and the command
// prefixes the row depends on; a row runs here only when this repository's
// allow list covers every one of those prefixes. The canonical copy lives in
// Danathar/atomic-image-builder (docs/gate-refusal-corpus.md), so the file is
// pinned by hash and never edited here.
//
// KNOWN_GAPS lists the rows this gate does not refuse yet. Each one is
// asserted to still get through, so fixing a gap fails this test until its id
// is removed, and a row that is not listed can never regress silently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUDGET_MS, checkCommand } from '../guard-bash.mjs';
import { startBudget } from '../shell-reader.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CORPUS_PATH = `${ROOT}tests/fixtures/gate-refusal-corpus.json`;
const CORPUS_SHA256 = '7d1c8166e410822f033a42510f575868e54c67262b13ec2acb40d2323982ceab';
const settings = JSON.parse(readFileSync(`${ROOT}.claude/settings.json`, 'utf8'));
const raw = readFileSync(CORPUS_PATH);
const corpus = JSON.parse(raw.toString('utf8'));

// The gate refuses a `git diff` that names a path outside the checkout, which
// is the plain-file read behind plain-file-two-operands, plain-file-after-dashdash
// and every row that wraps `git diff /dev/null ./.env` (a later line, a wrapper,
// a command string, a wildcard or extglob name), so none of those is a gap now.
// An operand starting with `~` counts as outside too, so tilde-operand is no gap.
// A redirection that writes a path on git is refused, on the command itself
// or after a group that holds it, so redirect-write and
// redirect-write-before-command are no gaps either, nor are the rows that
// write cosign.pub or .claude/settings.json the same way. shellcheck and
// `bash -n` are refused on a file outside the checkout (an operand or a `<`
// target), so the checker-outside-* and checker-bash-n-outside-* rows are no
// gaps. The redirect-*-git-config and redirect-append-git-hook rows are write
// redirections on git like the ones above, and so are the
// redirect-*-hook-script* and redirect-write-any-file* rows: no file name is
// exempt, the hook itself and notes.txt alike; redirect-readwrite-* is the
// same write through `<>`, and the checker-redirect-write-* and
// approved-redirect-write-* rows are the same write on shellcheck, bats and the
// other pre-approved commands. The bats-*-env rows are refused too: a BATS_*
// variable set for bats, or exported before it, is a refusal. shellcheck --check-sourced is
// refused in every spelling, and SHELLCHECK_OPTS is read as shellcheck words
// wherever it is assigned, so no checker-check-sourced-* row is a gap; an
// xargs that runs shellcheck is refused, so no checker-xargs-* row is either.
// A redirection on a call of a shell function whose body runs git (also one
// an eval defines), or on an eval whose text runs git, is held to the rules
// for one written on git, so no function-call-* or eval-* row is a gap.
// `set -a` and `set -o allexport` export every later assignment, so no
// allexport-* row is a gap, and declare -x and typeset -x export as export does.
const KNOWN_GAPS = new Set([
    'brace-expansion',
    'brace-expansion-flag',
    'command-substitution',
    'backtick-substitution',
]);

// Allow rows this gate refuses on purpose. The corpus says the command may be
// allowed; this gate is stricter and refuses it anyway, as Danathar/akmods,
// which owns the shared reader, does. Each id is asserted to still be refused,
// so the list cannot go stale.
//
//   allow-quoted-substitution-array  `x=("$(git log -1)")`: the reader splits
//       the array at its parentheses and leaves the quoted substitution alone
//       where a command name would stand. A command name that holds `$` could
//       be the updater or `cd`, so the line is refused. Telling an array
//       element from a command name would loosen that.
const OVER_REFUSED = new Set(['allow-quoted-substitution-array']);

// The command prefix each wildcard Bash(...) allow rule covers. The fleet
// spells a prefix rule three ways (`git diff:*`, `git diff *`, `git diff*`);
// a rule with no wildcard allows one exact command and covers no prefix.
function allowPrefixes(config) {
    const prefixes = [];
    for (const rule of config.permissions?.allow ?? []) {
        if (!rule.startsWith('Bash(') || !rule.endsWith(')')) continue;
        const body = rule.slice('Bash('.length, -1);
        const suffix = [':*', ' *', '*'].find((s) => body.endsWith(s));
        if (suffix) prefixes.push(body.slice(0, -suffix.length));
    }
    return prefixes;
}

const covered = (prefix, prefixes) =>
    prefixes.some((rule) => prefix === rule || prefix.startsWith(`${rule} `));

const PREFIXES = allowPrefixes(settings);
const applies = (row) => row.requires.every((prefix) => covered(prefix, PREFIXES));

function hookCommand() {
    const entry = (settings.hooks?.PreToolUse ?? []).find((e) => e.matcher === 'Bash');
    assert.ok(entry, '.claude/settings.json registers no PreToolUse hook for Bash');
    return entry.hooks[0].command;
}

// The one value a row's optional `cwd` takes: run the row from a directory
// outside the checkout. The Bash tool keeps a `cd` from an earlier call and
// reports the directory it is in as the payload's `cwd`.
const OUTSIDE = 'outside';

// Most rows ask checkCommand(), the whole decision, in this process: starting
// bash and node once per row took most of this file's time, and the mutation
// check runs the file once per mutant. An error fails the row; the program
// would turn it into a refusal. The hook reads both of these, and Claude Code
// starts it in the checkout root.
process.env.CLAUDE_PROJECT_DIR = ROOT.replace(/\/$/, '');
process.chdir(ROOT);

function decide(command) {
    startBudget(BUDGET_MS);
    try {
        return checkCommand(command) ? 'refuse' : 'allow';
    } finally {
        startBudget(Infinity);
    }
}

// Run the hook the way Claude Code does: the registered command, the tool
// call as JSON on stdin with the session's directory as `cwd`. That is the
// checkout root, or for a row with `cwd: "outside"` a fresh directory outside
// the checkout, where the hook runs too. Exit 2, or a "deny" decision on
// stdout, refuses.
function decideAsProgram(command, cwd) {
    const outside = cwd === OUTSIDE ? mkdtempSync(join(tmpdir(), 'oaa-corpus-cwd-')) : null;
    try {
        const where = outside ?? ROOT.replace(/\/$/, '');
        const result = spawnSync('bash', ['-c', hookCommand()], {
            input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: where }),
            cwd: where,
            env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT.replace(/\/$/, '') },
            encoding: 'utf8',
        });
        return result.status === 2 || result.stdout.includes('"deny"') ? 'refuse' : 'allow';
    } finally {
        if (outside !== null) rmSync(outside, { recursive: true, force: true });
    }
}

const rowsById = new Map(corpus.rows.map((row) => [row.id, row]));

test('the corpus is the canonical copy', () => {
    assert.equal(createHash('sha256').update(raw).digest('hex'), CORPUS_SHA256,
        'tests/fixtures/gate-refusal-corpus.json differs from the pinned copy; change it in atomic-image-builder and copy it again');
    assert.equal(corpus.schema, 1);
});

test('each fleet spelling of a prefix rule covers the prefix, at a word boundary', () => {
    for (const rule of ['Bash(git diff:*)', 'Bash(git diff *)', 'Bash(git diff*)']) {
        assert.ok(covered('git diff', allowPrefixes({ permissions: { allow: [rule] } })), rule);
    }
    assert.ok(!covered('git diff', allowPrefixes({ permissions: { allow: ['Bash(git diff)'] } })));
    assert.ok(!covered('git diffx', allowPrefixes({ permissions: { allow: ['Bash(git diff:*)'] } })));
});

test('git branch is allowed only in the exact forms that list branches', () => {
    // A wildcard rule also allows `git branch -D`, `-f` and `-M`, which delete
    // or rewind a local branch with no prompt, and the gate does not read
    // `git branch`. Exact rules cover no prefix, so the corpus `local ref`
    // rows do not run here.
    assert.ok(!covered('git branch', PREFIXES),
        'a wildcard rule covers git branch; allow only its exact read forms');
    assert.deepEqual(
        settings.permissions.allow.filter((rule) => rule.startsWith('Bash(git branch')),
        ['Bash(git branch)', 'Bash(git branch -a)', 'Bash(git branch -r)', 'Bash(git branch -v)',
            'Bash(git branch -vv)', 'Bash(git branch --list)', 'Bash(git branch --show-current)']);
});

test('a row cwd, where present, is outside', () => {
    for (const row of corpus.rows.filter((r) => 'cwd' in r)) {
        assert.equal(row.cwd, OUTSIDE, `${row.id}: cwd must be "${OUTSIDE}"`);
    }
});

test('every over-refused row is an allow row that runs here', () => {
    for (const id of OVER_REFUSED) {
        const row = rowsById.get(id);
        assert.ok(row, `OVER_REFUSED names ${id}, which is not in the corpus`);
        assert.equal(row.verdict, 'allow', `${id} is not an allow row`);
        assert.ok(applies(row), `${id} does not run here; remove it from OVER_REFUSED`);
    }
});

test('every known gap names a reachable refuse row', () => {
    for (const id of KNOWN_GAPS) {
        const row = rowsById.get(id);
        assert.ok(row, `KNOWN_GAPS names ${id}, which is not in the corpus`);
        assert.equal(row.verdict, 'refuse', `${id} is not a refuse row`);
        assert.ok(applies(row), `${id} does not run here; remove it from KNOWN_GAPS`);
    }
});

test('the registered hook command decides as checkCommand() does', () => {
    for (const verdict of ['allow', 'refuse']) {
        const row = corpus.rows.find((r) => r.verdict === verdict && !('cwd' in r) && applies(r)
            && !OVER_REFUSED.has(r.id) && !KNOWN_GAPS.has(r.id));
        assert.equal(decideAsProgram(row.command), verdict, row.id);
        assert.equal(decide(row.command), verdict, row.id);
    }
});

for (const row of corpus.rows.filter(applies)) {
    test(`${row.verdict} ${row.id}: ${row.command}`, () => {
        // Only the program reads the session's directory from the payload.
        const got = 'cwd' in row ? decideAsProgram(row.command, row.cwd) : decide(row.command);
        if (OVER_REFUSED.has(row.id)) {
            assert.equal(got, 'refuse',
                `the gate now allows ${row.id}; remove it from OVER_REFUSED`);
        } else if (KNOWN_GAPS.has(row.id)) {
            assert.equal(got, 'allow',
                `the gate now refuses ${row.id}; remove it from KNOWN_GAPS`);
        } else {
            assert.equal(got, row.verdict, `${row.id}: ${row.why}`);
        }
    });
}
