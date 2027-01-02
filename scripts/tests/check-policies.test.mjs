import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    checkAll,
    checkRiskTiers,
    checkTopLevelPermissions,
    checkWorkflows,
    classify,
    globToRegExp,
} from '../check-policies.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

const FORK = read('policies/repo-target.json');
const WORKFLOWS = read('policies/workflow-permissions.json');
const INSTALL = read('policies/install-safety.json');
const GOOD_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
# sudo dnf install is only in this comment.
curl -fsSL "$url" -o "$rpm_path"
actual_sha256=$(sha256sum "$rpm_path" | awk '{print $1}')
if [ "$actual_sha256" != "$expected_sha256" ]; then
  log "Checksum mismatch"
  exit 1
fi
sudo dnf install -y "$rpm_path"
`;
const RISK = read('risk-config.json');
const TABLE = `
| Tier | Name | Covers | Required commands | Review |
| ---- | ---- | ------ | ----------------- | ------ |
| 1 | critical | \`backend/migrations/**\`, \`Dockerfile\` | \`npm run lint\`, \`npm run backend:test\` | \`owner\` |
| 2 | low | \`docs/**\` | none | \`ci\` |
`;
const RISK_FIXTURE = {
    default_tier: 2,
    tiers: [
        {
            tier: 1,
            name: 'critical',
            paths: ['backend/migrations/**', 'Dockerfile'],
            required_commands: ['npm run lint', 'npm run backend:test'],
            review: 'owner',
        },
        {
            tier: 2,
            name: 'low',
            paths: ['docs/**'],
            required_commands: [],
            review: 'ci',
        },
    ],
};

/** Build a fixture repo from { relPath: contents } plus the real policies. */
function fixture(files, { risk = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-policies-'));
    const all = {
        'policies/repo-target.json': FORK,
        'policies/workflow-permissions.json': WORKFLOWS,
        'policies/install-safety.json': INSTALL,
        'openaudible-autoupdate.sh': GOOD_SCRIPT,
        'risk-config.json': risk ? JSON.stringify(RISK_FIXTURE) : RISK,
        'docs/risk-tiers.md': risk ? TABLE : read('docs/risk-tiers.md'),
        ...files,
    };
    for (const [rel, body] of Object.entries(all)) {
        const file = path.join(dir, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body);
    }
    return dir;
}

function run(files, opts) {
    const dir = fixture(files, opts);
    try {
        return checkAll(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const GOOD_AGENTS =
    'Use `gh pr create --repo Danathar/openaudible-autoupdate --base main`. See AGENTS.md.\n';
const GOOD_WF = `name: x
on:
  pull_request:
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
`;

test('globToRegExp handles **, * and exact names', () => {
    assert.ok(globToRegExp('docs/**').test('docs/a/b.md'));
    assert.ok(globToRegExp('**/x.md').test('x.md'));
    assert.ok(globToRegExp('*.md').test('README.md'));
    assert.ok(!globToRegExp('*.md').test('docs/README.md'));
    assert.ok(!globToRegExp('AGENTS.md').test('AGENTS.mdx'));
    assert.ok(globToRegExp('a.b').test('a.b'));
    assert.ok(!globToRegExp('a.b').test('axb'));
});

test('globToRegExp: ? matches exactly one character, never a slash', () => {
    assert.ok(globToRegExp('file?.md').test('file1.md'));
    assert.ok(!globToRegExp('file?.md').test('file.md'));
    assert.ok(!globToRegExp('file?.md').test('file12.md'));
    assert.ok(!globToRegExp('file?.md').test('file/.md'));
});

test('real repository trees: classify picks the most dangerous tier', () => {
    const config = JSON.parse(RISK);
    assert.equal(classify(config, '.github/workflows/ci.yml').tier, 1);
    assert.equal(classify(config, '.claude/hooks/guard-bash.mjs').tier, 1);
    assert.equal(classify(config, 'LICENSE').tier, 1);
    assert.equal(classify(config, 'AGENTS.md').tier, 1);
    assert.equal(classify(config, 'renovate.json').tier, 1);
    assert.equal(classify(config, 'openaudible-autoupdate.sh').tier, 2);
    assert.equal(classify(config, 'systemd/openaudible-autoupdate.service').tier, 2);
    assert.equal(classify(config, 'docs/security/SECURITY-AI.md').tier, 2);
    assert.equal(classify(config, '.claude/memory/README.md').tier, 2);
    assert.equal(classify(config, 'README.md').tier, 4);
    assert.equal(classify(config, 'docs/quality.md').tier, 4);
    assert.equal(classify(config, 'tests/unit/x.bats').tier, 3);
    assert.equal(classify(config, 'scripts/pr-metrics.mjs').tier, 3);
    assert.equal(classify(config, 'scripts/check-policies.mjs').tier, 1);
    assert.equal(classify(config, 'something/unlisted.txt').tier, 3);
});

test('classify picks the most dangerous tier whatever order the config lists them in', () => {
    const both = [...RISK_FIXTURE.tiers, { tier: 0, name: 'top', paths: ['docs/keys/**'] }];
    for (const tiers of [both, [...both].reverse()]) {
        assert.equal(classify({ default_tier: 2, tiers }, 'docs/keys/a.md').tier, 0);
    }
});

test('this repository passes its own risk-tier drift check', () => {
    assert.deepEqual(checkRiskTiers(JSON.parse(RISK), read('docs/risk-tiers.md')), []);
});

// ---- repo-target

test('repo-target: compliant tree passes', () => {
    const v = run({ 'AGENTS.md': GOOD_AGENTS, 'docs/notes.md': GOOD_AGENTS });
    assert.deepEqual(v, []);
});

test('repo-target: absent direction files are ignored', () => {
    assert.deepEqual(run({}), []);
});

test('repo-target: direction file without the literal fails', () => {
    const v = run({ '.github/copilot-instructions.md': 'Be nice. AGENTS.md\n' });
    assert.equal(v.length, 1);
    assert.match(v[0], /copilot-instructions\.md.*--repo Danathar\/openaudible-autoupdate/);
});

test('repo-target: unscoped gh write command fails, with line number', () => {
    const v = run({ 'docs/guide.md': 'x\n\n    gh issue comment 5 --body hi\n' });
    assert.equal(v.length, 1);
    assert.match(v[0], /^docs\/guide\.md:3: "gh issue comment"/);
});

test('repo-target: -R is accepted, GH_REPO alone is not, in markdown', () => {
    assert.deepEqual(run({ 'docs/a.md': 'gh pr merge 3 -R Danathar/openaudible-autoupdate\n' }), []);
    const v = run({
        'docs/a.md': 'GH_REPO=Danathar/openaudible-autoupdate gh release create v1\n',
    });
    assert.equal(v.length, 1);
    assert.match(v[0], /docs\/a\.md:1: "gh release create"/);
});

test('repo-target: less common mutating verbs are covered', () => {
    for (const cmd of [
        'gh workflow disable ci.yml',
        'gh workflow enable ci.yml',
        'gh release upload v1 a.zip',
        'gh pr ready 4',
        'gh run rerun 9',
        'gh pr update-branch 4',
    ]) {
        const v = run({ 'docs/a.md': cmd + '\n' });
        assert.equal(v.length, 1, cmd);
    }
});

test('repo-target: flag on a continued line counts, flag on the next command does not', () => {
    const ok = run({
        'docs/a.md':
            '```bash\ngh pr create \\\n  --title t \\\n  --repo Danathar/openaudible-autoupdate\n```\n',
    });
    assert.deepEqual(ok, []);
    const bad = run({
        'docs/a.md':
            '```bash\ngh pr create --title t\ngh pr list --repo Danathar/openaudible-autoupdate\n```\n',
    });
    assert.equal(bad.length, 1);
    assert.match(bad[0], /docs\/a\.md:2/);
});

test('repo-target: read-only gh commands and upstream links are allowed', () => {
    const v = run({
        'docs/a.md':
            'gh pr view 3\ngh issue list\nSee https://github.com/octocat/other-repo/issues\n',
    });
    assert.deepEqual(v, []);
});

test('repo-target: targeting octocat/other-repo for a write fails', () => {
    const v = run({
        'docs/a.md': 'gh pr create --repo octocat/other-repo\n',
    });
    assert.ok(v.some((x) => /another repository for a write/.test(x)));
    assert.ok(v.some((x) => /without --repo Danathar\/openaudible-autoupdate/.test(x)));
});

test('repo-target: markdown outside the scanned dirs is not scanned', () => {
    const v = run({ 'tests/notes.md': 'gh pr create\n' });
    assert.deepEqual(v, []);
});

test('repo-target: .git, node_modules, dist and coverage dirs are never walked', () => {
    const skipped = {};
    for (const d of ['.git', 'node_modules', 'dist', 'coverage']) {
        skipped[`docs/${d}/pkg/README.md`] = 'gh pr create\n';
    }
    assert.deepEqual(run(skipped), []);
    const v = run({ 'docs/vendor/pkg/README.md': 'gh pr create\n' });
    assert.equal(v.length, 1);
    assert.match(v[0], /^docs\/vendor\/pkg\/README\.md:1:/);
});

test('repo-target: excludeGlobs drops a scanned file', () => {
    const policy = JSON.parse(FORK);
    policy.excludeGlobs = ['docs/legacy/**'];
    const v = run({
        'policies/repo-target.json': JSON.stringify(policy),
        'docs/legacy/old.md': 'gh pr create\n',
        'docs/new.md': 'gh pr create\n',
    });
    assert.equal(v.length, 1);
    assert.match(v[0], /^docs\/new\.md:1:/);
});

// ---- workflow-permissions

test('workflows: compliant workflow passes', () => {
    assert.deepEqual(run({ '.github/workflows/a.yml': GOOD_WF }), []);
});

test('workflows: missing top-level permissions fails', () => {
    const wf = GOOD_WF.replace('permissions:\n  contents: read\n', '');
    const v = run({ '.github/workflows/a.yml': wf });
    assert.equal(v.length, 1);
    assert.match(v[0], /a\.yml: no top-level "permissions:"/);
});

test('workflows: job-level permissions alone do not satisfy the rule', () => {
    const wf = GOOD_WF.replace(
        'permissions:\n  contents: read\n',
        '',
    ).replace('    runs-on', '    permissions:\n      contents: read\n    runs-on');
    const v = run({ '.github/workflows/a.yml': wf });
    assert.match(v.join('\n'), /no top-level "permissions:"/);
});

test('workflows: pull_request_target fails, a comment mentioning it does not', () => {
    const bad = run({
        '.github/workflows/a.yml': GOOD_WF.replace('pull_request:', 'pull_request_target:'),
    });
    assert.equal(bad.length, 1);
    assert.match(bad[0], /a\.yml:3: forbidden trigger pull_request_target/);
    const ok = run({
        '.github/workflows/a.yml': `# never use pull_request_target here\n${GOOD_WF}`,
    });
    assert.deepEqual(ok, []);
});

test('workflows: third-party action must be pinned to a 40-hex SHA', () => {
    const sha = 'f87e5991a6d7451dcb8d9637bfbc97413f497069';
    const pinned = GOOD_WF + `      - uses: docker/login-action@${sha} # v4\n`;
    assert.deepEqual(run({ '.github/workflows/a.yml': pinned }), []);

    const tag = GOOD_WF + '      - uses: docker/login-action@v4\n';
    const v = run({ '.github/workflows/a.yml': tag });
    assert.equal(v.length, 1);
    assert.match(v[0], /docker\/login-action must be pinned.*"v4"/);

    const short = GOOD_WF + '      - uses: docker/login-action@f87e599\n';
    assert.equal(run({ '.github/workflows/a.yml': short }).length, 1);

    const noRef = GOOD_WF + '      - uses: some/action\n';
    assert.match(run({ '.github/workflows/a.yml': noRef })[0], /no ref/);
});

test('workflows: actions/, github/, local and docker:// uses need no pin', () => {
    const wf =
        GOOD_WF +
        '      - uses: github/codeql-action/init@v3\n      - uses: ./local\n      - uses: docker://alpine:3\n';
    assert.deepEqual(run({ '.github/workflows/a.yml': wf }), []);
});

const wfWith = (jobs) =>
    `name: x
on:
  pull_request:
permissions:
  contents: read
jobs:
${jobs}`;

test('workflows: gh write command needs a valid GH_REPO or --repo', () => {
    const cmd = GOOD_WF + '      - run: gh issue comment 1 --body hi\n';
    const v = run({ '.github/workflows/a.yml': cmd });
    assert.equal(v.length, 1);
    assert.match(v[0], /a\.yml:\d+: "gh issue comment" has no --repo/);

    const env = 'env:\n  GH_REPO: ${{ github.repository }}\njobs:';
    assert.deepEqual(run({ '.github/workflows/a.yml': cmd.replace('jobs:', env) }), []);
    const lit = GOOD_WF + '      - run: gh pr merge 2 --repo Danathar/openaudible-autoupdate\n';
    assert.deepEqual(run({ '.github/workflows/a.yml': lit }), []);
});

test('workflows: --repo "$GH_REPO" needs GH_REPO in scope', () => {
    const flag = GOOD_WF + '      - run: gh pr merge 2 --repo "$GH_REPO"\n';
    const v = run({ '.github/workflows/a.yml': flag });
    assert.equal(v.length, 1);
    assert.match(v[0], /uses \$GH_REPO but no valid GH_REPO is set/);
});

test('workflows: GH_REPO or --repo pointing at upstream is rejected', () => {
    const cmd = GOOD_WF + '      - run: gh pr merge 2\n';
    const badEnv = run({
        '.github/workflows/a.yml': cmd.replace('jobs:', 'env:\n  GH_REPO: octocat/other-repo\njobs:'),
    });
    assert.ok(badEnv.some((x) => /GH_REPO is "octocat\/other-repo"/.test(x)));
    assert.ok(badEnv.some((x) => /no --repo and no valid GH_REPO/.test(x)));
    const badFlag = run({
        '.github/workflows/a.yml': GOOD_WF + '      - run: gh pr merge 2 -R octocat/other-repo\n',
    });
    assert.equal(badFlag.length, 1);
    assert.match(badFlag[0], /targets "octocat\/other-repo"/);
});

test('workflows: GH_REPO in another job or step does not scope a write', () => {
    const otherJob = wfWith(`  a:
    runs-on: ubuntu-latest
    env:
      GH_REPO: \${{ github.repository }}
    steps:
      - run: gh pr view 1
  b:
    runs-on: ubuntu-latest
    steps:
      - run: gh pr close 1
`);
    const v = run({ '.github/workflows/a.yml': otherJob });
    assert.equal(v.length, 1);
    assert.match(v[0], /a\.yml:16: "gh pr close" has no --repo/);

    const otherStep = wfWith(`  a:
    runs-on: ubuntu-latest
    steps:
      - name: scoped
        env:
          GH_REPO: \${{ github.repository }}
        run: gh pr close 1
      - name: unscoped
        run: |
          gh pr close 2
`);
    const v2 = run({ '.github/workflows/a.yml': otherStep });
    assert.equal(v2.length, 1);
    assert.match(v2[0], /a\.yml:16: "gh pr close" has no --repo/);
});

test('workflows: step, job and workflow GH_REPO each scope their writes', () => {
    const ok = wfWith(`  a:
    runs-on: ubuntu-latest
    env:
      GH_REPO: Danathar/openaudible-autoupdate
    steps:
      - run: gh pr close 1
      - name: multi
        run: |
          gh issue comment 1 --body hi
          gh pr merge 2 --repo "$GH_REPO"
  b:
    runs-on: ubuntu-latest
    steps:
      - name: s
        env:
          GH_REPO: \${{ github.repository }}
        run: gh pr close 3
`);
    assert.deepEqual(run({ '.github/workflows/a.yml': ok }), []);
});

test('workflows: job-level GH_REPO scopes its steps, a later step or job does not', () => {
    const job = (first, second) =>
        wfWith(`  a:
    runs-on: ubuntu-latest
${first}    steps:
      - name: s
        run: gh pr close 1
${second}`);
    const env = (indent) => `${indent}env:\n${indent}  GH_REPO: \${{ github.repository }}\n`;
    // No other GH_REPO in the file, so only the job's own env can allow this.
    assert.deepEqual(run({ '.github/workflows/a.yml': job(env('    '), '') }), []);
    for (const later of [
        `      - name: later\n${env('        ')}        run: gh pr view 1\n`,
        `  b:\n    runs-on: ubuntu-latest\n${env('    ')}    steps:\n      - run: gh pr view 1\n`,
    ]) {
        const v = run({ '.github/workflows/a.yml': job('', later) });
        assert.equal(v.length, 1, later);
        assert.match(v[0], /a\.yml:11: "gh pr close" has no --repo/);
    }
});

test('workflows: an unrelated --repo elsewhere does not scope another write', () => {
    const wf =
        GOOD_WF +
        '      - run: gh pr view 1 --repo Danathar/openaudible-autoupdate\n      - run: gh pr close 1\n';
    const v = run({ '.github/workflows/a.yml': wf });
    assert.equal(v.length, 1);
    assert.match(v[0], /"gh pr close" has no --repo/);
});

const ALLOWED_TOOLS =
    '      - run: claude --allowedTools "Bash(gh pr create --repo Danathar/openaudible-autoupdate:*),Bash(gh issue comment --repo Danathar/openaudible-autoupdate:*),Bash(gh pr merge -R Danathar/openaudible-autoupdate)"\n';

test('workflows: --allowedTools strings with several scoped gh commands pass', () => {
    assert.deepEqual(run({ '.github/workflows/a.yml': GOOD_WF + ALLOWED_TOOLS }), []);
});

test('workflows: each gh command in one line is judged on its own flag', () => {
    const v = run({
        '.github/workflows/a.yml':
            GOOD_WF +
            '      - run: claude --allowedTools "Bash(gh pr create --repo Danathar/openaudible-autoupdate:*),Bash(gh issue comment:*)"\n',
    });
    assert.equal(v.length, 1);
    assert.match(v[0], /"gh issue comment" has no --repo/);
});

test('workflows: upstream repo in an --allowedTools string still fails', () => {
    for (const bad of [
        'Bash(gh pr create --repo octocat/other-repo:*)',
        'Bash(gh pr create -R octocat/other-repo)',
        'Bash(gh pr create --repo Danathar/openaudible-autoupdate-other:*)',
    ]) {
        const v = run({
            '.github/workflows/a.yml': GOOD_WF + `      - run: claude --allowedTools "${bad}"\n`,
        });
        assert.equal(v.length, 1, bad);
        assert.match(v[0], /targets "/);
    }
});

test('repo-target: markdown allowedTools shape passes, upstream and lookalike fail', () => {
    const ok = 'Bash(gh pr create --repo Danathar/openaudible-autoupdate:*),Bash(gh issue comment --repo Danathar/openaudible-autoupdate:*)\n';
    assert.deepEqual(run({ 'docs/a.md': ok }), []);
    assert.ok(run({ 'docs/a.md': 'Bash(gh pr create --repo octocat/other-repo:*)\n' }).length > 0);
    assert.ok(run({ 'docs/a.md': 'gh pr create --repo Danathar/openaudible-autoupdate-fork\n' }).length > 0);
});

test('workflows: command-local GH_REPO overrides are checked', () => {
    const scopedJob = (cmd) =>
        wfWith(`  a:
    runs-on: ubuntu-latest
    env:
      GH_REPO: \${{ github.repository }}
    steps:
      - run: ${cmd}
`);
    for (const bad of [
        'GH_REPO=octocat/other-repo gh pr close 1',
        'env GH_REPO=octocat/other-repo gh issue create',
        'echo hi && GH_REPO="octocat/other-repo" gh pr merge 2',
    ]) {
        const v = run({ '.github/workflows/a.yml': scopedJob(bad) });
        assert.equal(v.length, 1, bad);
        assert.match(v[0], /is preceded by GH_REPO=/);
    }
    assert.deepEqual(
        run({ '.github/workflows/a.yml': scopedJob('GH_REPO=Danathar/openaudible-autoupdate gh pr close 1') }),
        [],
    );
    // A local value does not leak into the next command after a separator.
    const v = run({
        '.github/workflows/a.yml': wfWith(`  a:
    runs-on: ubuntu-latest
    steps:
      - run: GH_REPO=Danathar/openaudible-autoupdate gh pr close 1; gh pr close 2
`),
    });
    assert.equal(v.length, 1);
    assert.match(v[0], /"gh pr close" has no --repo/);
});

test('policies cover gh pr revert and gh label clone in markdown and workflows', () => {
    for (const cmd of ['gh pr revert 12', 'gh label clone other/repo']) {
        assert.equal(run({ 'docs/a.md': cmd + '\n' }).length, 1, cmd);
        assert.equal(
            run({ '.github/workflows/a.yml': GOOD_WF + `      - run: ${cmd}\n` }).length,
            1,
            cmd,
        );
    }
    assert.deepEqual(run({ 'docs/a.md': 'gh pr revert 12 --repo Danathar/openaudible-autoupdate\n' }), []);
});

test('workflows: index-syntax and mixed-case event expressions are rejected', () => {
    for (const expr of [
        "github['event']['issue']['title']",
        'github["event"].issue.title',
        'GitHub.Event.Comment.Body',
        "github['head_ref']",
    ]) {
        const v = run({
            '.github/workflows/a.yml': GOOD_WF + `      - run: echo "\${{ ${expr} }}"\n`,
        });
        assert.equal(v.length, 1, expr);
        assert.match(v[0], /in a run script/);
    }
    const safe = GOOD_WF + "      - run: echo \"${{ github['event']['pull_request']['number'] }}\"\n";
    assert.deepEqual(run({ '.github/workflows/a.yml': safe }), []);
});

test('workflows: top-level write permissions are rejected', () => {
    const all = GOOD_WF.replace('permissions:\n  contents: read', 'permissions: write-all');
    assert.match(run({ '.github/workflows/a.yml': all }).join('\n'), /write-all/);
    const scoped = GOOD_WF.replace('contents: read', 'contents: read\n  issues: write');
    const v = run({ '.github/workflows/a.yml': scoped });
    assert.equal(v.length, 1);
    assert.match(v[0], /a\.yml:6: top-level permissions grant write/);
    const readAll = GOOD_WF.replace('permissions:\n  contents: read', 'permissions: read-all');
    assert.deepEqual(run({ '.github/workflows/a.yml': readAll }), []);
    const empty = GOOD_WF.replace('permissions:\n  contents: read', 'permissions: {}');
    assert.deepEqual(run({ '.github/workflows/a.yml': empty }), []);
});

test('workflows: a write scope after a blank line, or after extra spaces, is rejected', () => {
    for (const scope of ['\n  issues: write', '  issues:  write']) {
        const wf = GOOD_WF.replace('contents: read', `contents: read\n${scope}`);
        const v = run({ '.github/workflows/a.yml': wf });
        assert.equal(v.length, 1, JSON.stringify(scope));
        assert.match(v[0], /top-level permissions grant write \("issues: +write"\)/);
    }
});

test('workflows: a write scope in an inline permissions map is rejected', () => {
    for (const inline of ['{ contents: write }', '{contents: read, issues: write}']) {
        const wf = GOOD_WF.replace('permissions:\n  contents: read', `permissions: ${inline}`);
        const v = run({ '.github/workflows/a.yml': wf });
        assert.equal(v.length, 1, inline);
        assert.match(v[0], /a\.yml:4: top-level permissions grant write$/, inline);
    }
    const readOnly = GOOD_WF.replace('permissions:\n  contents: read', 'permissions: { contents: read }');
    assert.deepEqual(run({ '.github/workflows/a.yml': readOnly }), []);
});

test('workflows: top-level write is forbidden unless the policy sets forbidTopLevelWrite false', () => {
    const code = ['permissions:', '  issues: write', 'jobs:'];
    assert.equal(checkTopLevelPermissions('a.yml', code, {}).length, 1);
    assert.deepEqual(
        checkTopLevelPermissions('a.yml', code, { forbidTopLevelWrite: false }),
        [],
    );
    assert.match(
        checkTopLevelPermissions('a.yml', ['permissions: write-all'], { forbidTopLevelWrite: false })[0],
        /write-all/,
    );
});

test('workflows: job-level write permissions are allowed', () => {
    const wf = GOOD_WF.replace('    runs-on', '    permissions:\n      packages: write\n    runs-on');
    assert.deepEqual(run({ '.github/workflows/a.yml': wf }), []);
});

test('workflows: event expressions in run scripts are rejected, env use is not', () => {
    const inline = GOOD_WF + '      - run: echo "${{ github.event.issue.title }}"\n';
    const v = run({ '.github/workflows/a.yml': inline });
    assert.equal(v.length, 1);
    assert.match(v[0], /a\.yml:11:.*github\.event\.issue\.title.*env:/);

    const block = GOOD_WF + '      - name: n\n        run: |\n          echo ok\n          echo "${{ github.head_ref }}"\n';
    const vb = run({ '.github/workflows/a.yml': block });
    assert.equal(vb.length, 1);
    assert.match(vb[0], /a\.yml:14:/);

    const viaEnv =
        GOOD_WF +
        '      - env:\n          TITLE: ${{ github.event.issue.title }}\n        run: echo "$TITLE"\n';
    assert.deepEqual(run({ '.github/workflows/a.yml': viaEnv }), []);

    const safe = GOOD_WF + '      - run: echo "${{ github.event.pull_request.number }} ${{ github.sha }}"\n';
    assert.deepEqual(run({ '.github/workflows/a.yml': safe }), []);
});

test('workflows: a blank line in a run block does not end the scan', () => {
    const wf = GOOD_WF + '      - run: |\n          echo ok\n\n          echo "${{ github.head_ref }}"\n';
    const v = run({ '.github/workflows/a.yml': wf });
    assert.equal(v.length, 1);
    assert.match(v[0], /a\.yml:14:.*github\.head_ref/);
});

// ---- risk tiers

test('risk tiers: matching table and JSON pass', () => {
    assert.deepEqual(checkRiskTiers(RISK_FIXTURE, TABLE), []);
    assert.deepEqual(run({}, { risk: true }), []);
});

test('risk tiers: a path only in the JSON is reported', () => {
    const cfg = structuredClone(RISK_FIXTURE);
    cfg.tiers[0].paths.push('LICENSE');
    const v = checkRiskTiers(cfg, TABLE);
    assert.equal(v.length, 1);
    assert.match(v[0], /tier 1 paths: "LICENSE" is in risk-config\.json but not in the table/);
});

test('risk tiers: a path only in the doc is reported', () => {
    const v = checkRiskTiers(
        RISK_FIXTURE,
        TABLE.replace('`Dockerfile`', '`Dockerfile`, `LICENSE`'),
    );
    assert.equal(v.length, 1);
    assert.match(v[0], /"LICENSE" is in the table but not in risk-config\.json/);
});

test('risk tiers: name, review and command drift are reported', () => {
    const cfg = structuredClone(RISK_FIXTURE);
    cfg.tiers[0].name = 'severe';
    cfg.tiers[0].review = 'ci';
    cfg.tiers[0].required_commands = ['npm run lint'];
    const v = checkRiskTiers(cfg, TABLE).join('\n');
    assert.match(v, /named "critical"/);
    assert.match(v, /review is "owner"/);
    assert.match(v, /"npm run backend:test" is in the table but not in risk-config\.json/);
});

test('risk tiers: tier missing from the table, and extra tier in the table', () => {
    const cfg = structuredClone(RISK_FIXTURE);
    cfg.tiers.push({
        tier: 3,
        name: 'extra',
        paths: [],
        required_commands: [],
        review: 'ci',
    });
    assert.match(checkRiskTiers(cfg, TABLE).join('\n'), /tier 3 \(extra\) is in risk-config\.json but not in the table/);
    const extraRow = TABLE + '| 5 | odd | `x/**` | none | `ci` |\n';
    assert.match(checkRiskTiers(RISK_FIXTURE, extraRow).join('\n'), /tier 5 is in the table but not in risk-config\.json/);
});

test('risk tiers: default_tier must exist and rows need five columns', () => {
    const cfg = structuredClone(RISK_FIXTURE);
    cfg.default_tier = 9;
    assert.match(checkRiskTiers(cfg, TABLE).join('\n'), /default_tier 9/);
    const v = checkRiskTiers(RISK_FIXTURE, TABLE + '| 3 | short | `a` |\n');
    assert.match(v.join('\n'), /malformed tier row/);
});

test('risk tiers: a missing or empty tiers array is the only violation', () => {
    const only = ['risk-config.json: "tiers" must be a non-empty array'];
    assert.deepEqual(checkRiskTiers({ default_tier: 1, tiers: [] }, TABLE), only);
    assert.deepEqual(checkRiskTiers({ default_tier: 1 }, TABLE), only);
});

test('risk tiers: duplicate tier numbers are reported', () => {
    const cfg = structuredClone(RISK_FIXTURE);
    cfg.tiers.push({ ...cfg.tiers[1], name: 'again' });
    assert.match(checkRiskTiers(cfg, TABLE).join('\n'), /duplicate tier numbers/);
});

test('risk tiers: a review cell without backticks, and a two-digit tier, are read', () => {
    const cfg = structuredClone(RISK_FIXTURE);
    cfg.tiers[1].tier = 10;
    cfg.default_tier = 10;
    const table = TABLE.replace('| `owner` |', '| owner |').replace('| 2 | low |', '| 10 | low |');
    assert.deepEqual(checkRiskTiers(cfg, table), []);
});

test('missing policy files are violations', () => {
    const dir = fixture({});
    fs.rmSync(path.join(dir, 'policies'), { recursive: true });
    fs.rmSync(path.join(dir, 'risk-config.json'));
    try {
        const v = checkAll(dir).join('\n');
        assert.match(v, /policies\/repo-target\.json: missing/);
        assert.match(v, /policies\/workflow-permissions\.json: missing/);
        assert.match(v, /policies\/install-safety\.json: missing/);
        assert.match(v, /risk-config\.json: missing/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a missing risk-tier doc is a violation, not a skipped check', () => {
    const dir = fixture({});
    fs.rmSync(path.join(dir, 'docs/risk-tiers.md'));
    try {
        assert.deepEqual(checkAll(dir), ['docs/risk-tiers.md: missing']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('checkAll reports drift between the risk-tier doc and risk-config.json', () => {
    const v = run({ 'docs/risk-tiers.md': TABLE.replace('| low |', '| minor |') }, { risk: true });
    assert.deepEqual(v, ['docs/risk-tiers.md: tier 2 is named "minor", risk-config.json says "low"']);
});

test('invalid policy JSON is reported and the other policies still run', () => {
    const v = run({
        'policies/workflow-permissions.json': '{ "workflowGlobs": [',
        'risk-config.json': 'not json',
        'docs/a.md': 'gh pr create\n',
    });
    assert.equal(v.length, 3, v.join('\n'));
    assert.match(v.join('\n'), /policies\/workflow-permissions\.json: invalid JSON \(/);
    assert.match(v.join('\n'), /risk-config\.json: invalid JSON \(/);
    assert.match(v.join('\n'), /docs\/a\.md:1:/);
});

// ---- CLI

test('cli: exits 1 with violations and 0 when clean; --classify prints tiers', () => {
    const script = path.join(repoRoot, 'scripts', 'check-policies.mjs');
    const bad = fixture({ 'docs/a.md': 'gh pr create\n' });
    const good = fixture({ 'docs/a.md': GOOD_AGENTS });
    try {
        const r1 = spawnSync('node', [script, '--root', bad], { encoding: 'utf8' });
        assert.equal(r1.status, 1);
        assert.match(r1.stderr, /docs\/a\.md:1/);
        const r2 = spawnSync('node', [script, '--root', good], { encoding: 'utf8' });
        assert.equal(r2.status, 0, r2.stderr);
        const r3 = spawnSync(
            'node',
            [script, '--root', good, '--classify', 'LICENSE', 'docs/a.md', './docs/b.md'],
            { encoding: 'utf8' },
        );
        assert.equal(r3.status, 0);
        assert.match(r3.stdout, /LICENSE: tier 1 \(critical\), review: hive/);
        assert.match(r3.stdout, /docs\/a\.md: tier 4 \(low\)/);
        assert.match(r3.stdout, /\.\/docs\/b\.md: tier 4 \(low\)/);
    } finally {
        fs.rmSync(bad, { recursive: true, force: true });
        fs.rmSync(good, { recursive: true, force: true });
    }
});

// ---- install-safety

const withScript = (body) => run({ 'openaudible-autoupdate.sh': body });

test('install-safety: compliant script passes; install mentioned in a comment is ignored', () => {
    assert.deepEqual(withScript(GOOD_SCRIPT), []);
});

test('install-safety: missing script is a violation, not a pass', () => {
    const dir = fixture({});
    fs.rmSync(path.join(dir, 'openaudible-autoupdate.sh'));
    try {
        const v = checkAll(dir);
        assert.equal(v.length, 1);
        assert.match(v[0], /openaudible-autoupdate\.sh: missing/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('install-safety: gpgcheck bypass options and insecure curl fail, with line numbers', () => {
    for (const bad of [
        'sudo dnf install -y --nogpgcheck "$rpm_path"',
        'sudo dnf install -y --setopt=localpkg_gpgcheck=0 "$rpm_path"',
        'sudo dnf install -y --setopt=gpgcheck=0 "$rpm_path"',
        'sudo dnf install -y --no-gpgcheck "$rpm_path"',
        'sudo rpm -U --nosignature "$rpm_path"',
        'curl --insecure -fsSL "$u" -o "$f"',
        'curl -fsSLk "$u" -o "$f"',
    ]) {
        const v = withScript(GOOD_SCRIPT + bad + '\n');
        assert.ok(
            v.some((x) => /^openaudible-autoupdate\.sh:11: forbidden option/.test(x)),
            bad + ' => ' + v.join('|'),
        );
    }
});

test('install-safety: a comment at the end of a line does not hide its bypass', () => {
    const v = withScript(GOOD_SCRIPT + 'sudo dnf install -y --nogpgcheck "$rpm_path" # local file\n');
    assert.equal(v.length, 1);
    assert.match(v[0], /:11: forbidden option \/--nogpgcheck\//);
});

test('install-safety: a bypass named only in a comment is allowed', () => {
    assert.deepEqual(withScript(GOOD_SCRIPT + '# never pass --nogpgcheck here\n'), []);
});

test('install-safety: install before the checksum comparison fails', () => {
    const body = GOOD_SCRIPT.split('\n');
    const install = body.splice(9, 1)[0];
    body.splice(3, 0, install);
    const v = withScript(body.join('\n'));
    assert.equal(v.length, 1, v.join('|'));
    assert.match(v[0], /openaudible-autoupdate\.sh:4: install command appears before the sha256 comparison/);
});

test('install-safety: a second install command after a checksum is fine, one before is not', () => {
    assert.deepEqual(withScript(GOOD_SCRIPT + 'sudo dnf install -y other\n'), []);
    const v = withScript('sudo dnf install -y early\n' + GOOD_SCRIPT);
    assert.match(v.join('\n'), /:1: install command appears before/);
});

test('install-safety: missing or non-aborting checksum comparison fails', () => {
    const none = withScript(GOOD_SCRIPT.replace(/if \[ "\$actual_sha256"[^]*?\nfi\n/, ''));
    assert.match(none.join('\n'), /no sha256 comparison/);
    assert.match(none.join('\n'), /install command appears before/);
    const noExit = withScript(GOOD_SCRIPT.replace('  exit 1\n', '  true\n'));
    assert.equal(noExit.length, 1);
    assert.match(noExit[0], /:6: the sha256 mismatch branch must exit within 4 lines/);
});

test('install-safety: an exit outside the mismatch branch does not count', () => {
    const body = GOOD_SCRIPT.replace('  exit 1\n', '  true\n');
    for (const other of [
        body.replace('set -euo pipefail\n', 'set -euo pipefail\ncommand -v curl || exit 1\n'),
        body.replace('actual_sha256=$', '[ -s "$rpm_path" ] || exit 1\nactual_sha256=$'),
        body + 'exit 0\n',
    ]) {
        const v = withScript(other);
        assert.equal(v.length, 1, other);
        assert.match(v[0], /the sha256 mismatch branch must exit within 4 lines/);
    }
});

test('install-safety: swapped operand order and yum/rpm installers are recognised', () => {
    const swapped = GOOD_SCRIPT.replace('"$actual_sha256" != "$expected_sha256"', '"$expected_sha256" != "$actual_sha256"');
    assert.deepEqual(withScript(swapped), []);
    assert.match(
        withScript('yum install -y x\n' + GOOD_SCRIPT).join('\n'),
        /:1: install command appears before/,
    );
    assert.match(
        withScript('sudo rpm -Uvh x.rpm\n' + GOOD_SCRIPT).join('\n'),
        /:1: install command appears before/,
    );
});

test('install-safety: no install command at all is reported', () => {
    const v = withScript(GOOD_SCRIPT.replace('sudo dnf install -y "$rpm_path"', 'echo done'));
    assert.equal(v.length, 1);
    assert.match(v[0], /no package install command found/);
});

test('install-safety: rpm -q queries are not install commands', () => {
    assert.deepEqual(
        withScript("rpm -q --qf '%{VERSION}' OpenAudible\n" + GOOD_SCRIPT),
        [],
    );
});

test('this repository passes the install-safety policy', () => {
    const dir = fixture({ 'openaudible-autoupdate.sh': read('openaudible-autoupdate.sh') });
    try {
        assert.deepEqual(checkAll(dir).filter((x) => x.startsWith('openaudible-autoupdate.sh')), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---- repo-target: other repositories

test('repo-target: GH_REPO and set-default for another repo fail', () => {
    assert.ok(run({ 'docs/a.md': 'export GH_REPO=octocat/other-repo\n' }).length > 0);
    assert.ok(run({ 'docs/a.md': 'gh repo set-default octocat/other-repo\n' }).length > 0);
    assert.deepEqual(run({ 'docs/a.md': 'gh repo set-default Danathar/openaudible-autoupdate\n' }), []);
});

test('repo-target: read-only gh on another repo is allowed', () => {
    assert.deepEqual(run({ 'docs/a.md': 'gh pr view 3 --repo octocat/other-repo\n' }), []);
});

test('repo-target: write naming both repos still fails', () => {
    const v = run({
        'docs/a.md': 'gh pr create --repo octocat/other-repo --repo Danathar/openaudible-autoupdate\n',
    });
    assert.ok(v.some((x) => /another repository for a write/.test(x)));
});

test('real repository: all policies pass on this tree', () => {
    assert.deepEqual(checkAll(repoRoot), []);
});

// ---- install-safety: command position, dnf5

test('install-safety: a quoted log message is not an install command', () => {
    const v = withScript(
        GOOD_SCRIPT.replace('sudo dnf install -y "$rpm_path"', 'log "dnf install failed."'),
    );
    assert.equal(v.length, 1);
    assert.match(v[0], /no package install command found/);
});

test('install-safety: dnf5 and dnf-3 installs are install commands', () => {
    for (const bin of ['dnf5', 'dnf-3', 'dnf4']) {
        const early = withScript(`sudo ${bin} install -y "$rpm_path"\n` + GOOD_SCRIPT);
        assert.match(early.join('\n'), /:1: install command appears before/, bin);
        const late = withScript(GOOD_SCRIPT.replace('dnf install', `${bin} install`));
        assert.deepEqual(late, [], bin);
    }
});

test('install-safety: log text after a real install does not hide a missing checksum', () => {
    const body = GOOD_SCRIPT
        .replace(/if \[ "\$actual_sha256"[^]*?\nfi\n/, '')
        .replace('sudo dnf install', 'sudo dnf5 install') + 'log "dnf install failed."\n';
    const v = withScript(body).join('\n');
    assert.match(v, /no sha256 comparison/);
    assert.match(v, /install command appears before/);
});

test('install-safety: gpgcheck bypass inside quotes is still rejected', () => {
    const v = withScript(GOOD_SCRIPT + 'sudo dnf5 install -y --setopt="localpkg_gpgcheck=0" x\n');
    assert.ok(v.some((x) => /forbidden option/.test(x)), v.join('|'));
});

// ------------------------------------------------ shared regression corpus
//
// policies/check-policies-corpus.json is the one table every copy of this
// checker in the fleet shares (dns-failover, akmods, openaudible-autoupdate,
// tududi, appbox). Each row is a workflow and the run-expression violations
// the checker has to report for it, so a bypass fixed in one copy becomes a
// row, and every copy without the fix fails here (Danathar/akmods#245). The
// canonical copy lives in Danathar/dns-failover, so the file is pinned by hash
// and never edited here; the nightly job compares it with that copy on main.

const CORPUS_FILE = '.github/workflows/check-policies-corpus.yml';
const CORPUS_SHA256 = '131f4f0b65bb35f1292bed76ba32c58b7bb4e07f24bee3166e045d19187fd12a';
const corpusRaw = fs.readFileSync(path.join(repoRoot, 'policies/check-policies-corpus.json'));
const corpus = JSON.parse(corpusRaw.toString('utf8'));

/** The run-expression violations checkWorkflows reports for one corpus workflow. */
function corpusFindings(workflow) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-policies-corpus-'));
    try {
        const file = path.join(dir, CORPUS_FILE);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${workflow.join('\n')}\n`);
        return checkWorkflows(dir, JSON.parse(WORKFLOWS), [CORPUS_FILE])
            .map((v) => v.match(/^(.+?):(\d+): \$\{\{\s*(.*?)\s*\}\} in a run script/))
            .filter((m) => m && m[1] === CORPUS_FILE)
            .map((m) => ({ line: Number(m[2]), expression: m[3] }));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('corpus: the file is the dns-failover copy', () => {
    assert.equal(createHash('sha256').update(corpusRaw).digest('hex'), CORPUS_SHA256,
        'policies/check-policies-corpus.json differs from the pinned copy; change it in Danathar/dns-failover and copy it again');
});

test('corpus: every row is well formed and has a unique id', () => {
    assert.equal(corpus.schema, 1);
    assert.ok(corpus.rows.length > 0);
    const ids = new Set();
    for (const row of corpus.rows) {
        assert.match(row.id, /^[a-z0-9-]+$/);
        assert.ok(!ids.has(row.id), `duplicate corpus id ${row.id}`);
        ids.add(row.id);
        assert.equal(typeof row.why, 'string', `${row.id}: why`);
        assert.ok(row.workflow.every((l) => typeof l === 'string'), `${row.id}: workflow`);
        for (const v of row.violations) {
            assert.ok(Number.isInteger(v.line) && v.line >= 1 && v.line <= row.workflow.length, `${row.id}: line`);
            // from its line on, since an expression may end on a later one
            const from = row.workflow.slice(v.line - 1);
            assert.ok(from[0].includes('${{'), `${row.id}: line ${v.line} starts an expression`);
            assert.ok(from.join(' ').replace(/\s+/g, ' ').includes(v.expression), `${row.id}: line ${v.line} names ${v.expression}`);
        }
    }
});

for (const row of corpus.rows) {
    test(`corpus ${row.id}`, () => {
        assert.deepEqual(corpusFindings(row.workflow), row.violations, `${row.id}: ${row.why}`);
    });
}
