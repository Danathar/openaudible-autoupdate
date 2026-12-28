// The `Upstream manifest contract` job in .github/workflows/nightly-compliance.yml
// warns when OpenAudible publishes a manifest the updater would refuse. It can
// only do that if it is at least as strict as openaudible-autoupdate.sh. These
// tests run that step's script against a stub `curl`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const workflow = readFileSync(join(root, '.github/workflows/nightly-compliance.yml'), 'utf8');
const block =
    /^ {6}- name: Fetch the manifest and check the fields the script reads\n(?: {8}.*\n)*? {8}run: \|\n((?:(?: {10}.*)?\n)+)/m.exec(
        workflow,
    );
assert.ok(block, 'nightly-compliance.yml has no step checking the upstream manifest');
const script = block[1].replace(/^ {10}/gm, '');
const updater = readFileSync(join(root, 'openaudible-autoupdate.sh'), 'utf8');

// Writes $MANIFEST to the -o file and records the arguments.
const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >"$CURL_ARGS"
while [ "$1" != -o ]; do shift; done
cp "$MANIFEST" "$2"
`;

const GOOD = {
    version: '5.4',
    download_dir: 'https://example.test/v5.4/',
    file: 'OpenAudible_5.4_x86_64.rpm',
    sha256: 'a'.repeat(64),
};

function check(change = {}, scriptText = updater) {
    const { version, download_dir, file, sha256 } = { ...GOOD, ...change };
    const dir = mkdtempSync(join(tmpdir(), 'nightly-upstream-contract-'));
    try {
        mkdirSync(join(dir, 'bin'));
        mkdirSync(join(dir, '.github'));
        writeFileSync(join(dir, 'bin/curl'), STUB, { mode: 0o755 });
        copyFileSync(join(root, '.github/auto-qa-tuning.json'), join(dir, '.github/auto-qa-tuning.json'));
        writeFileSync(join(dir, 'openaudible-autoupdate.sh'), scriptText);
        writeFileSync(
            join(dir, 'upstream.json'),
            JSON.stringify({ version, download_dir, platforms: { linux_x86_64_rpm: { file, sha256 } } }),
        );
        const run = spawnSync('bash', ['-e', '-c', script], {
            cwd: dir,
            encoding: 'utf8',
            env: {
                PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
                MANIFEST: join(dir, 'upstream.json'),
                CURL_ARGS: join(dir, 'curl-args'),
            },
        });
        return { ...run, curl: readFileSync(join(dir, 'curl-args'), 'utf8') };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('a manifest the updater accepts passes', () => {
    const run = check();
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stdout.match(/^ok /gm)?.length, 4, run.stdout);
});

for (const [why, change, field] of [
    ['a file name with a space', { file: 'OpenAudible 5.4.rpm' }, 'file'],
    ['a file in a subdirectory', { file: 'linux/OpenAudible_5.4.rpm' }, 'file'],
    ['a file name starting with a dash', { file: '-OpenAudible.rpm' }, 'file'],
    ['a file that is not an rpm', { file: 'OpenAudible_5.4.deb' }, 'file'],
    ['a download_dir with a space', { download_dir: 'https://example.test/v 5.4/' }, 'download_dir'],
    ['a download_dir without its last slash', { download_dir: 'https://example.test/v5.4' }, 'download_dir'],
    ['a version with a dash', { version: '5.4-1' }, 'version'],
    ['a version that is not only numbers', { version: '5.4b1' }, 'version'],
    ['a missing version', { version: undefined }, 'version'],
    ['an uppercase sha256', { sha256: 'A'.repeat(64) }, 'sha256'],
]) {
    test(`${why} fails the check`, () => {
        const run = check(change);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        const failed = run.stdout.split('\n').filter((line) => line.startsWith('FAIL '));
        assert.equal(failed.length, 1, run.stdout);
        assert.match(failed[0], new RegExp(`^FAIL (platforms\\.linux_x86_64_rpm\\.)?${field}: `));
    });
}

for (const name of ['latest_version', 'download_dir', 'file_name', 'expected_sha256']) {
    test(`a ${name} rule that can no longer be read from the updater fails the check`, () => {
        const changed = updater.replace(`if ! [[ "$${name}" =~`, `if ! [[ "\${${name}}" =~`);
        assert.notEqual(changed, updater);
        const run = check({}, changed);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.ok(run.stdout.includes(`::error::openaudible-autoupdate.sh has no check on $${name} `), run.stdout);
    });
}

test('the manifest is fetched over https only, as the updater does', () => {
    assert.match(check().curl, /--proto =https --proto-redir =https /);
});
