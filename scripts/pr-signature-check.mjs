#!/usr/bin/env node
/**
 * Pull-request-time half of the agent audit trail: the signature line and the
 * linked issue.
 *
 * scripts/ai-audit-report.mjs reports, after the merge, an agent PR whose body
 * has no `-- hive: agent=...` signature line (the older `— hive:` spelling also counts); by then the body cannot be fixed.
 * This runs while the PR is open (.github/workflows/agent-signature.yml) and
 * uses the audit's own findSignature, so the two cannot disagree on what a
 * signature line is. The issue statement is read by the audit's
 * findIssueStatement; a closing keyword is matched here, because the audit
 * reads GitHub's resolved references, which this check does not have. It
 * cannot see the author either, so it accepts `Refs` and `No issue` on an
 * `ai-fix/` PR that the Hive app did not open, which the audit does not.
 *
 * Input: the PR body in the PR_BODY environment variable (unset reads as
 * empty). Nothing in the body is printed back.
 *
 * Exit codes: 0 the body has a signature line and names its issue; 1 it does not.
 */

import { fileURLToPath } from 'node:url';

import { REPO, findIssueStatement, findSignature, unfencedLines } from './ai-audit-report.mjs';

export const MISSING =
    "::error::The pull request body has no signature line. Add a line of its own, outside any code block, that starts with '-- hive:' and names agent=, e.g. '-- hive: agent=<role> backend=<backend> model=<model>' (the older '— hive:' spelling also counts). The weekly agent audit (agent-audit.yml) reads it.";

export const MISSING_ISSUE =
    "::error::The pull request body names no issue. Add 'Closes #N' when merging resolves the issue, or a line of its own that starts with 'Refs #N', or one like 'No issue: <reason>'. The weekly agent audit (agent-audit.yml) reads it.";

// GitHub's closing keywords, for an issue of this repository. A keyword inside
// inline code closes nothing, so each code span becomes a lone backtick before
// matching, which also keeps the words on either side of it apart.
const CLOSING_KEYWORD = new RegExp(
    `\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):?\\s+(?:${REPO})?#\\d+(?![\\w-])`,
    'i'
);

function namesIssue(body) {
    if (findIssueStatement(body) !== null) return true;
    for (const line of unfencedLines(body)) {
        if (CLOSING_KEYWORD.test(line.replace(/`[^`]*`/g, '`'))) return true;
    }
    return false;
}

/** Runs the check; returns the exit code. */
export function main(env = process.env, out = process.stdout) {
    const errors = [];
    if (findSignature(env.PR_BODY) === null) errors.push(MISSING);
    if (!namesIssue(env.PR_BODY)) errors.push(MISSING_ISSUE);
    for (const error of errors) out.write(`${error}\n`);
    if (errors.length) return 1;
    out.write('The pull request body has a signature line and names its issue.\n');
    return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exitCode = main();
}
