import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
    auditPr,
    buildReport,
    classify,
    findIssueStatement,
    findSignature,
    hasLinkedIssue,
    issueLink,
    main,
    parseArgs,
    renderMarkdown,
} from '../ai-audit-report.mjs';

const SIG = '— hive: agent=docs-writer backend=claude model=opus';

function pr(overrides = {}) {
    return {
        number: 1,
        title: 'docs: something',
        author: { login: 'app/danathar-atomic-hive', is_bot: true },
        body: `Closes #5\n\nBody.\n\n${SIG}`,
        mergedAt: '2026-10-05T10:00:00Z',
        mergedBy: { login: 'Danathar', is_bot: false },
        labels: [],
        url: 'https://github.com/Danathar/openaudible-autoupdate/pull/1',
        baseRefName: 'main',
        closingIssuesReferences: [
            { number: 5, repository: { name: 'openaudible-autoupdate', owner: { login: 'Danathar' } } },
        ],
        ...overrides,
    };
}

test('a clean agent PR has no violations', () => {
    assert.deepEqual(auditPr(pr()), []);
});

test('bot author is detected in both gh and REST spellings', () => {
    assert.equal(classify(pr()).reason, 'app-author');
    const rest = pr({ author: { login: 'danathar-atomic-hive[bot]' }, body: '' });
    assert.equal(classify(rest).reason, 'app-author');
});

test('other bots are not agents without a signature', () => {
    const dependabot = pr({
        author: { login: 'app/dependabot', is_bot: true },
        body: 'Bumps x',
    });
    assert.equal(classify(dependabot).agent, false);
});

test('signature-only PR from a human account is classified as agent', () => {
    const p = pr({ author: { login: 'Danathar', is_bot: false } });
    assert.deepEqual(classify(p), { agent: true, reason: 'signature' });
    assert.deepEqual(auditPr(p), []);
});

test('signature must be its own line and name an agent', () => {
    assert.equal(findSignature(`text ${SIG}`), null);
    assert.equal(findSignature('— hive: backend=claude'), null);
    assert.equal(findSignature(`a\r\n${SIG}\r\n`), SIG);
});

test('both the -- and the older em dash spelling count as a signature', () => {
    const ascii = '-- hive: agent=scanner backend=claude model=claude-sonnet-5-5 effort=high';
    const legacy = '\u2014 hive: agent=scanner backend=claude model=claude-sonnet-5-5';
    assert.equal(findSignature(`x\n\n${ascii}\n`), ascii);
    assert.equal(findSignature(`x\r\n${ascii}\r\n`), ascii);
    assert.equal(findSignature(`  ${ascii}  `), ascii);
    assert.equal(findSignature(`x\n${legacy}`), legacy);
});

test('near misses of the -- signature do not count', () => {
    for (const line of [
        '- hive: agent=x',
        '--- hive: agent=x',
        '--hive: agent=x',
        '\u2013 hive: agent=x',
        '-- hive: backend=claude',
        '-- hive:',
        'text -- hive: agent=x',
    ]) {
        assert.equal(findSignature(line), null, line);
    }
    assert.equal(findSignature('```\n-- hive: agent=x\n```'), null);
});

test('a signature inside a fenced code block is an example, not a signature', () => {
    assert.equal(findSignature(`Example:\n\`\`\`\n${SIG}\n\`\`\`\n`), null);
    assert.equal(findSignature(`~~~\n${SIG}\n~~~\n${SIG}`), SIG);
    const human = pr({
        author: { login: 'Danathar' },
        body: `Docs about the format:\n\`\`\`\n${SIG}\n\`\`\``,
    });
    assert.equal(classify(human).agent, false);
});

test('a longer fence is not closed by a shorter inner fence', () => {
    const body = `\`\`\`\`md\n\`\`\`\n${SIG}\n\`\`\`\n\`\`\`\``;
    assert.equal(findSignature(body), null);
    // closed properly, a later signature counts again
    assert.equal(findSignature(`${body}\n${SIG}`), SIG);
    // different fence character does not close
    assert.equal(findSignature(`\`\`\`\n~~~\n${SIG}`), null);
});

test('missing linked issue is a violation', () => {
    assert.deepEqual(auditPr(pr({ closingIssuesReferences: [] })), ['linked-issue']);
});

test('body text never counts as a linked issue, nor does a missing field', () => {
    for (const body of ['Closes #12', 'Closes #999999', '```\nCloses #3\n```']) {
        assert.equal(hasLinkedIssue({ body: `${body}\n${SIG}` }), false);
    }
    const p = pr({ body: `Closes #5\n${SIG}` });
    delete p.closingIssuesReferences;
    assert.deepEqual(auditPr(p), ['linked-issue']);
});

test('only resolved references in this repository count', () => {
    const ref = (owner, name) => ({
        number: 5,
        repository: { name, owner: { login: owner } },
    });
    const body = `Closes #999999\n${SIG}`;
    // Body text alone does not count when GitHub reports no resolved issue.
    assert.deepEqual(
        auditPr(pr({ body, closingIssuesReferences: [] })),
        ['linked-issue']
    );
    // An issue of another repository does not count.
    assert.deepEqual(
        auditPr(pr({ closingIssuesReferences: [ref('chrisvel', 'openaudible-autoupdate')] })),
        ['linked-issue']
    );
    assert.deepEqual(
        auditPr(pr({ closingIssuesReferences: [ref('Danathar', 'openaudible-autoupdate')] })),
        []
    );
});

test('bot-authored PR without signature line violates signature', () => {
    assert.deepEqual(auditPr(pr({ body: 'Closes #5' })), ['signature']);
});

test('a merge by the Hive App is the allowed Hive lane, in either login spelling', () => {
    for (const login of ['app/danathar-atomic-hive', 'danathar-atomic-hive[bot]']) {
        assert.deepEqual(auditPr(pr({ mergedBy: { login } })), []);
        assert.deepEqual(
            auditPr(pr({ author: { login }, mergedBy: { login } })),
            []
        );
    }
});

test('any other bot merger or an unknown merger is a violation', () => {
    assert.deepEqual(auditPr(pr({ mergedBy: null })), ['human-merge']);
    assert.deepEqual(auditPr(pr({ mergedBy: {} })), ['human-merge']);
    assert.deepEqual(
        auditPr(pr({ mergedBy: { login: 'x', is_bot: true } })),
        ['human-merge']
    );
    assert.deepEqual(
        auditPr(pr({ mergedBy: { login: 'dependabot[bot]' } })),
        ['human-merge']
    );
    assert.deepEqual(
        auditPr(pr({ mergedBy: { login: 'app/some-other-app' } })),
        ['human-merge']
    );
});

test('the report counts Hive-lane merges separately and marks the row', () => {
    const r = buildReport([
        pr({ number: 1 }),
        pr({ number: 2, mergedBy: { login: 'app/danathar-atomic-hive' } }),
    ]);
    assert.equal(r.hiveLane, 1);
    assert.equal(r.violationCount, 0);
    const md = renderMarkdown(r);
    assert.match(md, /app\/danathar-atomic-hive \(Hive lane\)/);
    assert.match(md, /1 of 2 audited agent PR\(s\) were merged by the Hive lane/);
});

test('base must be main of this repository', () => {
    assert.deepEqual(auditPr(pr({ baseRefName: 'release' })), ['base']);
    assert.deepEqual(auditPr(pr({ baseRefName: undefined })), ['base']);
    assert.deepEqual(
        auditPr(pr({ url: 'https://github.com/chrisvel/openaudible-autoupdate/pull/1' })),
        ['base']
    );
});

test('zero agent PRs is reported loudly and counted, not a silent pass', () => {
    const human = pr({
        author: { login: 'Danathar' },
        body: 'Closes #1',
    });
    const report = buildReport([human, human]);
    assert.equal(report.agent, 0);
    assert.equal(report.nonAgent, 2);
    const md = renderMarkdown(report);
    assert.match(md, /nothing was audited/);
    assert.match(md, /2 classified as non-agent/);
    assert.equal(md.includes('| PR |'), false);
});

test('--since filters by merge date and counts only the window', () => {
    const old = pr({ number: 2, mergedAt: '2026-09-01T00:00:00Z' });
    const report = buildReport([pr(), old], { since: '2026-10-01' });
    assert.equal(report.total, 1);
    assert.equal(report.agent, 1);
});

test('report table shows violations and counts', () => {
    const bad = pr({
        number: 7,
        body: 'no signature',
        closingIssuesReferences: [],
        author: { login: 'app/danathar-atomic-hive' },
    });
    const report = buildReport([pr(), bad]);
    assert.equal(report.violationCount, 1);
    const md = renderMarkdown(report);
    assert.match(md, /violates: linked-issue, signature/);
    assert.match(md, /1 of 2 audited agent PR\(s\) violate/);
});

test('pipes in titles do not break the table', () => {
    const md = renderMarkdown(buildReport([pr({ title: 'a | b' })]));
    assert.match(md, /a \\\| b/);
});

function run(argv, input) {
    let written = null;
    const code = main(
        argv,
        () => (typeof input === 'string' ? input : JSON.stringify(input)),
        (_path, content) => {
            written = content;
        }
    );
    return { code, written };
}

test('exit code: non-strict never fails on violations, strict does', () => {
    const bad = [pr({ mergedBy: { login: 'some-other-app[bot]', is_bot: true } })];
    assert.equal(run(['--output', 'x.md'], bad).code, 0);
    assert.equal(run(['--output', 'x.md', '--strict'], bad).code, 1);
    assert.equal(run(['--output', 'x.md', '--strict'], [pr()]).code, 0);
});

test('exit code: zero agent PRs is not a violation, even in strict mode', () => {
    const none = [pr({ author: { login: 'Danathar' }, body: 'x' })];
    assert.equal(run(['--output', 'x.md', '--strict'], none).code, 0);
});

test('exit code 2 for bad input, bad flags and truncated lists', () => {
    assert.equal(run(['--output', 'x.md'], 'not json').code, 2);
    assert.equal(run(['--output', 'x.md'], { a: 1 }).code, 2);
    assert.equal(run(['--bogus'], []).code, 2);
    assert.equal(run(['--limit', '1', '--output', 'x.md'], [pr()]).code, 2);
    for (const bad of ['2026-13-45', '2026-02-30', '2026-02-29', '2026-1-5']) {
        assert.throws(() => parseArgs(['--since', bad]), /real date/);
    }
    assert.equal(parseArgs(['--since', '2028-02-29']).since, '2028-02-29');
});

test('--limit accepts only a whole number of at least 1', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', '']) {
        assert.throws(() => parseArgs(['--limit', bad]), /positive integer/, `--limit ${bad}`);
    }
    assert.equal(parseArgs(['--limit', '1']).limit, 1);
});

test('--limit refuses a list that reached it and allows one below it', () => {
    assert.equal(run(['--limit', '2', '--output', 'x.md'], [pr(), pr({ number: 2 })]).code, 2);
    assert.equal(run(['--limit', '3', '--output', 'x.md'], [pr(), pr({ number: 2 })]).code, 0);
});

test('a flag given last with no value is refused, not read as unset', () => {
    for (const flag of ['--input', '--since', '--limit', '--output']) {
        assert.throws(() => parseArgs([flag]), new RegExp(`${flag} needs a value`));
    }
    assert.equal(run(['--output'], [pr()]).code, 2);
});

test('main reads the --input file and writes the --output file it was given', () => {
    let readPath = null;
    let writtenPath = null;
    const code = main(
        ['--input', 'merged.json', '--output', 'audit-out.md'],
        (path) => {
            readPath = path;
            return JSON.stringify([pr()]);
        },
        (path) => {
            writtenPath = path;
        }
    );
    assert.equal(code, 0);
    assert.equal(readPath, 'merged.json');
    assert.equal(writtenPath, 'audit-out.md');
    let stdinRead = null;
    main(['--output', 'x.md'], (path) => {
        stdinRead = path;
        return '[]';
    }, () => {});
    assert.equal(stdinRead, 0);
});

// agent-audit.yml fails the run on the script's exit status, so these run the
// script as that workflow does, as a child process with real files.
const auditDir = () => mkdtempSync(join(tmpdir(), 'oaa-audit-'));
const audit = (args, cwd) =>
    spawnSync(process.execPath, [new URL('../ai-audit-report.mjs', import.meta.url).pathname, ...args], {
        encoding: 'utf8',
        cwd,
    });
const workflowArgs = ['--input', 'merged.json', '--since', '2026-10-01', '--limit', '500', '--strict', '--output', 'report.md'];

test('CLI: the workflow invocation exits 0 and writes the report when every agent PR is clean', () => {
    const dir = auditDir();
    writeFileSync(join(dir, 'merged.json'), JSON.stringify([pr()]));
    const r = audit(workflowArgs, dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /^### Agent audit trail: merged since 2026-10-01$/m);
});

test('CLI: the workflow invocation exits 1 on a violation and still writes the report', () => {
    const dir = auditDir();
    writeFileSync(join(dir, 'merged.json'), JSON.stringify([pr({ body: 'no signature', closingIssuesReferences: [] })]));
    const r = audit(workflowArgs, dir);
    assert.equal(r.status, 1, r.stderr);
    assert.match(readFileSync(join(dir, 'report.md'), 'utf8'), /violates: linked-issue, signature/);
});

test('CLI: exits 2 with a message on stderr for unreadable or truncated input', () => {
    const dir = auditDir();
    const missing = audit(workflowArgs, dir);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /^ai-audit-report: /);
    writeFileSync(join(dir, 'merged.json'), JSON.stringify([pr(), pr({ number: 2 })]));
    const truncated = audit(['--input', 'merged.json', '--limit', '2', '--output', 'report.md'], dir);
    assert.equal(truncated.status, 2);
    assert.match(truncated.stderr, /reached the --limit of 2/);
});

test('CLI: without --output the report goes to stdout', () => {
    const dir = auditDir();
    writeFileSync(join(dir, 'merged.json'), JSON.stringify([pr()]));
    const r = audit(['--input', 'merged.json'], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^### Agent audit trail/);
    assert.ok(r.stdout.endsWith('\n'));
});

const noClosing = (body, author = 'app/danathar-atomic-hive') =>
    pr({ author: { login: author }, body: `${body}\n\n${SIG}`, closingIssuesReferences: [] });

test('a Hive-App PR with a Refs #N line passes and the Result column says so', () => {
    const p = noClosing('Refs #169');
    assert.deepEqual(auditPr(p), []);
    assert.equal(issueLink(p), 'refs #169');
    assert.match(renderMarkdown(buildReport([p])), /\| ok \(refs #169\) \|/);
});

test('a Hive-App PR with a Refs Danathar/<repo>#N line passes', () => {
    const p = noClosing('Refs Danathar/atomic-image-builder#833');
    assert.deepEqual(auditPr(p), []);
    assert.match(
        renderMarkdown(buildReport([p])),
        /ok \(refs Danathar\/atomic-image-builder#833\)/
    );
});

test('a Hive-App PR with a No issue: reason line passes', () => {
    const p = noClosing('No issue: typo in a comment');
    assert.deepEqual(auditPr(p), []);
    assert.match(renderMarkdown(buildReport([p])), /ok \(no issue stated\)/);
    assert.deepEqual(auditPr(noClosing('No issue:')), ['linked-issue']);
});

test("a Hive-App PR may say No issue in the hive's own words, with a reason", () => {
    for (const line of [
        'No issue: found while reading the guard',
        'No issue was filed here: found while reading the guard',
        'No issue was filed for this gap because it is a test-only change',
        'no issue:typo',
        'NO ISSUE BECAUSE it is a test-only change',
        'No issue was filed because  two spaces come before the reason',
        'No issue was filed because, being test-only, none was needed',
        'No issue - test-only change',
        'No issue -- test-only change',
        'No issue \u2013 test-only change',
        'No issue\u2014test-only change',
    ]) {
        assert.deepEqual(findIssueStatement(line), { kind: 'no-issue' }, line);
        assert.deepEqual(auditPr(noClosing(line)), [], line);
    }
});

test('No issue without a reason, mid-sentence or in a code fence is still flagged', () => {
    for (const body of [
        'No issue',
        'No issue.',
        'No issue was filed for this gap',
        'No issue was filed for this gap because',
        'No issue -',
        'No issue was filed for this follow-up',
        'No issues: two were filed',
        'There is no issue with this.',
        'There is no issue here: it works.',
        '```\nNo issue was filed here: example\n```',
    ]) {
        assert.equal(findIssueStatement(body), null, body);
        assert.deepEqual(auditPr(noClosing(body)), ['linked-issue'], body);
    }
});

test('a non-Hive agent PR with the new No issue wording is still flagged', () => {
    for (const line of [
        'No issue was filed here: x',
        'No issue was filed for this gap because x',
    ]) {
        assert.deepEqual(auditPr(noClosing(line, 'Danathar')), ['linked-issue'], line);
    }
});

test('a closing reference still passes and shows plain ok', () => {
    assert.deepEqual(auditPr(pr()), []);
    assert.equal(issueLink(pr()), 'closes');
    assert.match(renderMarkdown(buildReport([pr({ body: `Refs #7\n${SIG}` })])), /\| ok \|/);
});

test('a Hive-App PR with no closing reference and no statement is still flagged', () => {
    assert.deepEqual(auditPr(noClosing('Just prose.')), ['linked-issue']);
    assert.match(
        renderMarkdown(buildReport([noClosing('Just prose.')])),
        /violates: linked-issue/
    );
});

test('a Refs line may carry a reason after the issue number', () => {
    for (const [line, ref] of [
        ['Refs #12 (needs-human: owner must merge)', '#12'],
        ['Refs #12 \u2014 the docs half is still open', '#12'],
        ['Refs #5 and more', '#5'],
        ['Refs Danathar/akmods#245 (owner chose option A)', 'Danathar/akmods#245'],
    ]) {
        assert.deepEqual(findIssueStatement(line), { kind: 'refs', ref }, line);
        assert.deepEqual(auditPr(noClosing(line)), [], line);
    }
});

test('Refs and No issue count only as their own line outside code fences', () => {
    for (const body of [
        'This work refs #5 in passing.',
        'See Refs #5 above',
        'Refs #5x',
        'Refs #5-6',
        'Refs Other/repo#5',
        'We say No issue: because prose',
        '```\nRefs #5\n```',
        '```\nNo issue: example\n```',
    ]) {
        assert.equal(findIssueStatement(body), null, body);
        assert.deepEqual(auditPr(noClosing(body)), ['linked-issue'], body);
    }
    assert.deepEqual(findIssueStatement('x\r\n  Refs #5  \r\n'), { kind: 'refs', ref: '#5' });
});

test('a non-Hive agent PR with only a Refs line is still flagged', () => {
    const human = pr({
        author: { login: 'Danathar', is_bot: false },
        body: `Refs #5\n${SIG}`,
        closingIssuesReferences: [],
    });
    assert.deepEqual(auditPr(human), ['linked-issue']);
    const noIssue = pr({
        author: { login: 'Danathar', is_bot: false },
        body: `No issue: x\n${SIG}`,
        closingIssuesReferences: [],
    });
    assert.deepEqual(auditPr(noIssue), ['linked-issue']);
});

test('hasLinkedIssue still reads only resolved closing references', () => {
    assert.equal(hasLinkedIssue(noClosing('Refs #5')), false);
});
