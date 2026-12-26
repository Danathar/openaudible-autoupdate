// docs/security/SECURITY-AI.md explains what the Bash guard hook refuses and
// which Renovate updates Hive may merge. The hook, its refusal corpus and
// renovate.json are separate files from that page, and the page went on
// describing only part of the hook as refusals were added, and never named the
// `hive-review` label, with every check green (issue #253).
//
// The first check reads the `class` of every corpus row the gate really has to
// refuse here: verdict `refuse`, every `requires` prefix covered by the allow
// list in .claude/settings.json, and the id not in KNOWN_GAPS of
// .claude/hooks/tests/gate-refusal-corpus.test.mjs. Each such class needs an
// entry in CLASS_KEYWORDS and every keyword in section 1.1 of the page. The
// second requires section 5 to name each label renovate.json applies, beside
// the update types that get it.
//
// A keyword is not proof the page explains a class well. It only stops the page
// going silent; a reviewer still reads the sentence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const SECURITY = 'docs/security/SECURITY-AI.md';
const CORPUS = 'tests/fixtures/gate-refusal-corpus.json';
const CORPUS_TEST = '.claude/hooks/tests/gate-refusal-corpus.test.mjs';
const SETTINGS = '.claude/settings.json';
const RENOVATE = 'renovate.json';
const REFUSALS_HEADING = '### 1.1 The install path';
const MERGE_HEADING = '## 5. Workflow tokens and CI';

// Per refusal class, the words section 1.1 must carry for it. Every keyword
// listed must appear (case-insensitive, line wraps ignored).
const CLASS_KEYWORDS = {
    'comment': ['comment', 'apostrophe'],
    'compound command': ['compound'],
    'configuration override': ['safe.bareRepository', '--config-env'],
    'configuration reach': ['XDG_CONFIG_HOME', 'printf -v', 'mapfile', 'arithmetic', 'getopts'],
    'configuration removal': [
        'unset', 'export -n', '+x', 'env -u', 'env -i', '--ignore-environment', 'exec -c', 'GIT_CONFIG',
    ],
    'directory change': [
        'pushd', 'env -C', 'unshare', '-execdir', 'systemd-run', "session's working directory", 'CDPATH',
    ],
    'environment': ['GIT_EXTERNAL_DIFF'],
    'here-document': ['here-document', "<<'EOF'"],
    'name spelling': ['extglob'],
    'named repository': ['--git-dir'],
    'option that reads a file': ['--shallow-file'],
    'plain-file read': ['plain file'],
    'redirection': ['stdin redirection', 'git log --stdin <.env'],
    'shell expansion': ["$'...'", 'tilde'],
    'shell standard input': ["printf's format string", 'here-string', 'here-document'],
    'test runner file option': ['bats', '--setup-suite-file', '--gather-test-outputs-in'],
    'unlisted program': ['setarch'],
    'wrapper': ['wrapper'],
    'write through git': ['--output'],
};

function section(text, heading) {
    const lines = text.split('\n');
    const start = lines.indexOf(heading);
    assert.notEqual(start, -1, `${SECURITY} has no ${JSON.stringify(heading)} heading`);
    const end = lines.findIndex((l, i) => i > start && /^#{1,3} /.test(l));
    return lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
}

const flow = (text) => text.replace(/\s+/g, ' ');

// The command prefix each wildcard Bash(...) allow rule covers, read as the
// corpus test reads it.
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

// The ids listed in the corpus test's KNOWN_GAPS. Importing that file would run
// its tests, so the list is read from its source.
function knownGaps(source) {
    const found = /const KNOWN_GAPS = new Set\(\[([\s\S]*?)\]\);/.exec(source);
    assert.ok(found, `no KNOWN_GAPS set in ${CORPUS_TEST}`);
    const body = found[1].replace(/\/\/.*$/gm, '');
    return new Set([...body.matchAll(/'([^']+)'/g)].map((m) => m[1]));
}

// The distinct `class` of every row the gate has to refuse here, sorted.
function liveClasses(corpus, prefixes, gaps) {
    const covered = (prefix) => prefixes.some((rule) => prefix === rule || prefix.startsWith(`${rule} `));
    const live = corpus.rows.filter(
        (row) => row.verdict === 'refuse' && row.requires.every(covered) && !gaps.has(row.id),
    );
    return [...new Set(live.map((row) => row.class))].sort();
}

// One message per class that `text` does not mention, or that has no keywords.
function undocumented(classes, text, keywords) {
    const flowed = flow(text).toLowerCase();
    const problems = [];
    for (const name of classes) {
        if (!Object.hasOwn(keywords, name)) {
            problems.push(`'${name}': no keywords declared in CLASS_KEYWORDS`);
            continue;
        }
        const missing = keywords[name].filter((word) => !flowed.includes(word.toLowerCase()));
        if (missing.length) problems.push(`'${name}': ${SECURITY} does not mention ${JSON.stringify(missing)}`);
    }
    return problems;
}

// Every label the Renovate config applies anywhere, with the update types of
// the object that applies it. Which label opens the Hive merge lane is only
// said in prose there, so each applied label has to be on the page.
function appliedLabels(node, found = []) {
    if (node === null || typeof node !== 'object') return found;
    if (!Array.isArray(node)) {
        for (const label of [...(node.labels ?? []), ...(node.addLabels ?? [])]) {
            found.push({ label, updateTypes: node.matchUpdateTypes ?? [] });
        }
    }
    for (const child of Object.values(node)) appliedLabels(child, found);
    return found;
}

// One message per label no bullet of `text` names, and per update type missing
// from the bullets that name its label.
function unnamedLabels(config, text) {
    const bullets = text.split(/\n(?=- )/).map(flow);
    const problems = [];
    for (const { label, updateTypes } of appliedLabels(config)) {
        const naming = bullets.filter((b) => b.includes(`\`${label}\``)).join(' ');
        if (!naming) {
            problems.push(`'${label}': ${SECURITY} does not name this label`);
            continue;
        }
        for (const type of updateTypes) {
            if (!new RegExp(`\\b${type}\\b`).test(naming)) {
                problems.push(`'${label}': ${SECURITY} does not say ${type} updates get it`);
            }
        }
    }
    return problems;
}

const corpus = JSON.parse(read(CORPUS));
const live = liveClasses(corpus, allowPrefixes(JSON.parse(read(SETTINGS))), knownGaps(read(CORPUS_TEST)));

test(`${SECURITY} section 1.1 mentions every class of command the guard refuses`, () => {
    assert.deepEqual(undocumented(live, section(read(SECURITY), REFUSALS_HEADING), CLASS_KEYWORDS), []);
});

test('CLASS_KEYWORDS covers exactly the classes the guard refuses here', () => {
    // A class still listed after the gate stops having to refuse it is a stale
    // promise about the page.
    assert.deepEqual(Object.keys(CLASS_KEYWORDS).sort(), live);
});

test(`${SECURITY} section 5 names each label ${RENOVATE} applies and which updates get it`, () => {
    const config = JSON.parse(read(RENOVATE));
    assert.ok(appliedLabels(config).length > 0, `${RENOVATE} applies no label; drop the page's claim and this test`);
    assert.deepEqual(unnamedLabels(config, section(read(SECURITY), MERGE_HEADING)), []);
});

const SAMPLE_CORPUS = {
    rows: [
        { id: 'a', class: 'configuration removal', verdict: 'refuse', requires: ['git log'] },
        { id: 'b', class: 'wrapper', verdict: 'refuse', requires: ['git diff', 'git log'] },
        { id: 'c', class: 'push', verdict: 'refuse', requires: ['git push'] },
        { id: 'd', class: 'redirection', verdict: 'refuse', requires: ['git diff'] },
        { id: 'e', class: 'ordinary use', verdict: 'allow', requires: ['git log'] },
    ],
};
const SAMPLE_CLASSES = ['configuration removal', 'wrapper'];
const SAMPLE_KEYWORDS = { 'configuration removal': ['env -i', 'exec -c'], 'wrapper': ['wrapper'] };
const SAMPLE_PAGE = 'A Wrapper is refused. So are env -i and\nexec -c.';

test('only refuse rows that run here and are not known gaps need a mention', () => {
    assert.deepEqual(liveClasses(SAMPLE_CORPUS, ['git diff', 'git log'], new Set(['d'])), SAMPLE_CLASSES);
});

test('knownGaps reads the ids and skips comments', () => {
    const source = "const KNOWN_GAPS = new Set([\n    'one', // not 'this'\n    'two',\n]);\n";
    assert.deepEqual([...knownGaps(source)], ['one', 'two']);
    assert.throws(() => knownGaps('const OTHER = 1;\n'), /no KNOWN_GAPS set/);
});

test('a page that carries every keyword passes', () => {
    assert.deepEqual(undocumented(SAMPLE_CLASSES, SAMPLE_PAGE, SAMPLE_KEYWORDS), []);
});

test('a class the page never mentions, or one missing keyword, is named', () => {
    const silent = undocumented(SAMPLE_CLASSES, 'env -i and exec -c only.', SAMPLE_KEYWORDS);
    assert.equal(silent.length, 1);
    assert.match(silent[0], /^'wrapper'/);
    const partial = undocumented(SAMPLE_CLASSES, 'A wrapper. Also env -i.', SAMPLE_KEYWORDS);
    assert.equal(partial.length, 1);
    assert.match(partial[0], /^'configuration removal'.*\["exec -c"\]$/);
});

test('a class with no declared keywords is named', () => {
    const problems = undocumented(SAMPLE_CLASSES, SAMPLE_PAGE, { wrapper: ['wrapper'] });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /^'configuration removal': no keywords declared/);
});

test('an unnamed label, or an update type missing beside it, is named', () => {
    const config = { packageRules: [{ matchUpdateTypes: ['pin', 'pinDigest'], labels: ['merge-me'] }] };
    assert.deepEqual(unnamedLabels(config, '- `merge-me` goes on pin and pinDigest updates.'), []);
    assert.match(unnamedLabels(config, '- pin and pinDigest updates.')[0], /does not name this label/);
    const partial = unnamedLabels(config, '- `merge-me` goes on pinDigest updates.\n- A pin elsewhere.');
    assert.equal(partial.length, 1);
    assert.match(partial[0], /does not say pin updates/);
    assert.match(unnamedLabels({ addLabels: ['extra'] }, SAMPLE_PAGE)[0], /^'extra'/);
});
