import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const config = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'renovate.json'), 'utf8'),
);

test('renovate.json keeps the recommended preset and schema', () => {
    assert.equal(
        config.$schema,
        'https://docs.renovatebot.com/renovate-schema.json',
    );
    assert.ok(config.extends.includes('config:recommended'));
});

test('renovate.json requires dashboard approval for workflow-file updates', () => {
    const rule = (config.packageRules ?? []).find(
        (r) =>
            Array.isArray(r.matchFileNames) &&
            r.matchFileNames.includes('.github/workflows/**'),
    );
    assert.ok(
        rule,
        'a packageRule must match .github/workflows/** (Tier 1 paths need owner approval)',
    );
    assert.equal(rule.dependencyDashboardApproval, true);
    assert.ok(
        typeof rule.description === 'string' && rule.description.length > 0,
        'the rule must say why it exists',
    );
});

const LABEL = 'hive-review';
const ROUTINE = ['minor', 'patch', 'digest', 'pin', 'pinDigest'];
const MATCHERS = new Set([
    'matchUpdateTypes',
    'matchPackageNames',
    'matchDepNames',
    'matchFileNames',
]);

function globToRegExp(glob) {
    const escaped = glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\u0000/g, '.*');
    return new RegExp(`^${escaped}$`);
}

function ruleMatches(rule, update) {
    for (const key of Object.keys(rule)) {
        if (key.startsWith('match') && !MATCHERS.has(key)) {
            throw new Error(`test cannot evaluate ${key}; extend ruleMatches`);
        }
    }
    if (
        rule.matchUpdateTypes &&
        !rule.matchUpdateTypes.includes(update.updateType)
    ) {
        return false;
    }
    for (const key of ['matchPackageNames', 'matchDepNames']) {
        if (rule[key] && !rule[key].includes(update.packageName)) {
            return false;
        }
    }
    if (
        rule.matchFileNames &&
        !rule.matchFileNames.some((g) => globToRegExp(g).test(update.fileName))
    ) {
        return false;
    }
    return true;
}

// Renovate applies matching packageRules in order; a later rule's `labels`
// replaces an earlier one's, while `addLabels` accumulates.
function effectiveLabels(update) {
    let labels = config.labels ?? [];
    let added = [];
    for (const rule of config.packageRules ?? []) {
        if (!ruleMatches(rule, update)) continue;
        if (rule.labels) labels = rule.labels;
        if (rule.addLabels) added = [...added, ...rule.addLabels];
    }
    return [...labels, ...added];
}

const SAMPLE = {
    packageName: 'example/package',
    fileName: 'README.md',
};

test('a routine update gets the hive-review label', () => {
    for (const updateType of ROUTINE) {
        assert.ok(
            effectiveLabels({ ...SAMPLE, updateType }).includes(LABEL),
            `${updateType} update must carry ${LABEL}`,
        );
    }
});

test('a routine update to a workflow file still gets the hive-review label', () => {
    const labels = effectiveLabels({
        ...SAMPLE,
        updateType: 'minor',
        fileName: '.github/workflows/ci.yml',
    });
    assert.ok(labels.includes(LABEL));
});

test('a major update ends up without the hive-review label', () => {
    for (const fileName of ['README.md', '.github/workflows/ci.yml']) {
        assert.ok(
            !effectiveLabels({ ...SAMPLE, updateType: 'major', fileName }).includes(
                LABEL,
            ),
            `major update in ${fileName} must not carry ${LABEL}`,
        );
    }
});

test('the labelling rule explains the label, majors and exclusions', () => {
    const rule = config.packageRules.find((r) => r.labels?.includes(LABEL));
    assert.ok(rule, 'a packageRule must set labels to include hive-review');
    assert.deepEqual([...rule.matchUpdateTypes].sort(), [...ROUTINE].sort());
    assert.match(rule.description, /hive/i);
    assert.match(rule.description, /major/i);
    assert.match(rule.description, /automerge/i);
});

test('every package with automerge false ends up without the hive-review label', () => {
    const rules = config.packageRules ?? [];
    const labelIndex = rules.findIndex((r) => r.labels?.includes(LABEL));
    assert.ok(labelIndex >= 0);
    rules.forEach((rule, index) => {
        if (rule.automerge !== false) return;
        assert.ok(
            index > labelIndex,
            'a rule with automerge false must come after the labelling rule',
        );
        assert.deepEqual(
            rule.labels,
            [],
            'a rule with automerge false must set labels to an empty list',
        );
        assert.ok(!rule.addLabels, 'use labels, not addLabels, to clear');
        const packages = [
            ...(rule.matchPackageNames ?? []),
            ...(rule.matchDepNames ?? []),
        ];
        for (const packageName of packages) {
            for (const updateType of [...ROUTINE, 'major']) {
                assert.ok(
                    !effectiveLabels({
                        ...SAMPLE,
                        packageName,
                        updateType,
                    }).includes(LABEL),
                    `${packageName} ${updateType} must not carry ${LABEL}`,
                );
            }
        }
    });
});

test('a rule that turns automerge off, placed last, clears the label', () => {
    // Guards the evaluator itself: a synthetic excluded package after the
    // labelling rule must end up unlabelled, so the test above can fail.
    const saved = config.packageRules;
    config.packageRules = [
        ...saved,
        { matchPackageNames: ['sigstore/cosign'], automerge: false, labels: [] },
    ];
    try {
        assert.deepEqual(
            effectiveLabels({
                ...SAMPLE,
                packageName: 'sigstore/cosign',
                updateType: 'minor',
            }),
            [],
        );
    } finally {
        config.packageRules = saved;
    }
});

test('every hand-typed shellcheck pin in the workflows is matched, with its checksum', () => {
    const manager = (config.customManagers ?? []).find(
        (m) => m.depNameTemplate === 'koalaman/shellcheck',
    );
    assert.ok(manager, 'a custom manager must track koalaman/shellcheck');
    assert.equal(manager.datasourceTemplate, 'github-release-attachments');
    const files = manager.managerFilePatterns.map(
        (p) => new RegExp(p.slice(1, -1)),
    );
    const dir = path.join(repoRoot, '.github', 'workflows');
    let pins = 0;
    for (const name of fs.readdirSync(dir)) {
        const text = fs.readFileSync(path.join(dir, name), 'utf8');
        const found = text.match(/SHELLCHECK_VERSION:/g)?.length ?? 0;
        if (!found) continue;
        assert.ok(
            files.some((f) => f.test(`.github/workflows/${name}`)),
            `${name} is outside managerFilePatterns`,
        );
        const matched = manager.matchStrings.flatMap((s) => [
            ...text.matchAll(new RegExp(s, 'g')),
        ]);
        assert.equal(matched.length, found, `unmatched pin in ${name}`);
        for (const m of matched) {
            assert.ok(m.groups.currentValue && m.groups.currentDigest);
        }
        pins += found;
    }
    assert.ok(pins > 0, 'expected at least one pin');
});

test('every Stryker version in the workflows and docs/quality.md is tracked', () => {
    const depName = '@stryker-mutator/core';
    const manager = (config.customManagers ?? []).find(
        (m) => m.depNameTemplate === depName,
    );
    assert.ok(manager, `a custom manager must track ${depName}`);
    assert.equal(manager.datasourceTemplate, 'npm');
    const files = manager.managerFilePatterns.map(
        (p) => new RegExp(p.slice(1, -1)),
    );
    const workflows = fs
        .readdirSync(path.join(repoRoot, '.github', 'workflows'))
        .map((name) => `.github/workflows/${name}`);
    const pinned = [];
    for (const file of [...workflows, 'docs/quality.md']) {
        const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
        // Any version written next to the package name, with "@" or in prose.
        const found =
            text.match(/@stryker-mutator\/core(?:@|`? )v?\d/g)?.length ?? 0;
        if (!found) continue;
        assert.ok(
            files.some((f) => f.test(file)),
            `${file} is outside managerFilePatterns`,
        );
        const matched = manager.matchStrings.flatMap((s) => [
            ...text.matchAll(new RegExp(s, 'g')),
        ]);
        assert.equal(matched.length, found, `unmatched version in ${file}`);
        for (const m of matched) assert.ok(m.groups.currentValue);
        pinned.push(file);
    }
    assert.ok(pinned.includes('.github/workflows/agent-tooling.yml'));
    assert.ok(pinned.includes('docs/quality.md'));
});
