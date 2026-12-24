import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateAttempt,
  hasNewerMatchingRun,
  hasUnacquiredAnnotation,
  isUnacquiredMacosJob,
  runWorkflow,
} from '../scripts/rerun-unacquired-macos.mjs';

const UNACQUIRED_MESSAGE = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const REPO = 'ahmed-hassan19/cross-agent-review';
const API = `https://api.github.com/repos/${REPO}`;
const RUN_ID = 50782904815, JOB_ID = 156713556945;
const [JOBS, RERUN_FAILED, RERUN_JOB] = [`/actions/runs/${RUN_ID}/attempts/1/jobs?per_page=100`, `/actions/runs/${RUN_ID}/rerun-failed-jobs`, `/actions/jobs/${JOB_ID}/rerun`];

const makeJob = (overrides = {}) => ({
  id: JOB_ID, name: 'test (macos-15, 22)', status: 'completed', conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [], ...overrides,
});
const passedJob = makeJob({ id: 156713557328, name: 'test (ubuntu-latest, 22)', conclusion: 'success', runner_id: 1000001807, runner_name: 'GitHub Actions 1', steps: [{ name: 'Run npm test' }] });
const makeRun = (overrides = {}) => ({
  id: RUN_ID, workflow_id: 999, run_attempt: 1, status: 'completed', conclusion: 'failure', event: 'push',
  head_branch: 'main', head_repository: { full_name: REPO }, created_at: '2026-12-21T10:42:49Z', ...overrides,
});

/** Runs the script against a GitHub with one unacquired macOS job. `answers` adds or replaces [status, body, headers] by method and path. */
async function workflow({ run = {}, recentRuns = [], answers = {}, env = {} } = {}) {
  const posts = [];
  const known = {
    [`GET ${JOBS}`]: [200, { jobs: [makeJob()] }],
    [`GET /check-runs/${JOB_ID}/annotations?per_page=100`]: [200, [{ message: UNACQUIRED_MESSAGE }]],
    [`GET /actions/runs/${RUN_ID}`]: [200, makeRun(run)],
    'GET /actions/workflows/999/runs': [200, { workflow_runs: recentRuns }],
    [`POST ${RERUN_FAILED}`]: [201, null],
    ...answers,
  };
  const { action, method, reason } = await runWorkflow({
    env: { GH_TOKEN: 'test-token', GITHUB_REPOSITORY: REPO, WORKFLOW_RUN_ID: String(RUN_ID), WORKFLOW_RUN_ATTEMPT: '1', WORKFLOW_RUN_CONCLUSION: makeRun(run).conclusion, ...env },
    log: () => {},
    fetchImpl: async (url, init) => {
      const path = url.replace(API, '').replace(/(\/workflows\/999\/runs)\?.*/, '$1');
      if (init.method === 'POST') posts.push(path);
      const [status, body, headers = {}] = known[`${init.method} ${path}`] ?? assert.fail(`Unexpected request: ${init.method} ${url}`);
      return { ok: status < 300, status, headers: { get: name => headers[name.toLowerCase()] ?? null }, text: async () => (body === null ? '' : JSON.stringify(body)) };
    },
  });
  return { action, method, reason, posts };
}

test('isUnacquiredMacosJob matches hosted macOS runner starvation and rejects real failures', () => {
  assert.equal(isUnacquiredMacosJob(makeJob()), true);
  assert.equal(isUnacquiredMacosJob(makeJob({ runner_id: null })), true);
  assert.equal(isUnacquiredMacosJob(makeJob({ name: 'test (ubuntu-latest, 22)' })), false);
  assert.equal(isUnacquiredMacosJob(makeJob({ runner_id: 1000001807, runner_name: 'GitHub Actions 1' })), false);
  assert.equal(isUnacquiredMacosJob(makeJob({ steps: [{ name: 'Set up job' }] })), false);
  assert.equal(isUnacquiredMacosJob(makeJob({ status: 'in_progress' })), false);
});

test('hasUnacquiredAnnotation matches exact GitHub starvation message case-insensitively', () => {
  assert.equal(hasUnacquiredAnnotation([{ message: UNACQUIRED_MESSAGE }]), true);
  assert.equal(hasUnacquiredAnnotation([{ message: 'The run was canceled by @alice.' }]), false);
  assert.equal(hasUnacquiredAnnotation([{ message: 'Canceling since a higher priority waiting request exists' }]), false);
  assert.equal(hasUnacquiredAnnotation([]), false);
});

test('evaluateAttempt reruns when only macOS job was unacquired and skips real failures or manual cancels', () => {
  const evaluate = (overrides = {}) => evaluateAttempt({
    attempt: 1, conclusion: 'failure', jobs: [makeJob(), passedJob], annotationsByJobId: new Map([[JOB_ID, [{ message: UNACQUIRED_MESSAGE }]]]), ...overrides,
  });
  assert.deepEqual(evaluate(), { shouldRerun: true, reason: 'all_failures_unacquired_macos', candidateJobIds: [JOB_ID] });
  for (const [reason, overrides] of [
    ['non_unacquired_or_non_macos_failure', { jobs: [makeJob(), { ...passedJob, conclusion: 'failure' }] }],
    ['missing_unacquired_annotation', { conclusion: 'cancelled', annotationsByJobId: new Map([[JOB_ID, [{ message: 'The run was canceled by @user.' }]]]) }],
    ['attempt_limit_reached', { attempt: 3 }],
  ]) assert.deepEqual(evaluate(overrides), { shouldRerun: false, reason, candidateJobIds: [] });
});

test('hasNewerMatchingRun isolates branch, event, and fork repository', () => {
  const currentRun = makeRun({ id: 100, event: 'pull_request', head_repository: { full_name: 'fork-a/cross-agent-review' }, created_at: '2026-12-21T10:00:00Z' });
  const later = { ...currentRun, id: 101, created_at: '2026-12-21T10:05:00Z' };
  assert.equal(hasNewerMatchingRun({ currentRun, recentRuns: [
    { ...later, head_repository: { full_name: 'fork-b/cross-agent-review' } }, { ...later, head_branch: 'other' }, { ...later, event: 'push' },
    { ...currentRun, id: 99, created_at: '2026-12-21T09:55:00Z' },
  ] }), false);
  assert.equal(hasNewerMatchingRun({ currentRun, recentRuns: [later] }), true);
});

test('runWorkflow reruns the failed jobs of attempt 1, also when the jobs span pages', async () => {
  const result = await workflow({ recentRuns: [makeRun()], answers: {
    [`GET ${JOBS}`]: [200, { jobs: [passedJob] }, { link: `<${API}${JOBS}&page=2>; rel="next"` }],
    [`GET ${JOBS}&page=2`]: [200, { jobs: [makeJob()] }],
  } });
  assert.deepEqual(result, { action: 'rerun', method: 'rerun-failed-jobs', reason: 'all_failures_unacquired_macos', posts: [RERUN_FAILED] });
});

test('runWorkflow skips when a newer run superseded the failed run or attempt already advanced', async () => {
  for (const [reason, github] of [
    ['attempt_already_advanced', { run: { run_attempt: 2 } }],
    ['superseded_by_newer_run', { recentRuns: [makeRun({ id: 50782999999, created_at: '2026-12-21T10:50:00Z' })] }],
  ]) assert.deepEqual(await workflow(github), { action: 'skip', method: undefined, reason, posts: [] });
});

test('runWorkflow falls back to single-job rerun when cancelled run rejects rerun-failed-jobs', async () => {
  const result = await workflow({ run: { conclusion: 'cancelled' }, answers: {
    [`POST ${RERUN_FAILED}`]: [422, { message: 'Run was cancelled' }], [`POST ${RERUN_JOB}`]: [201, null],
  } });
  assert.deepEqual([result.action, result.method, result.posts], ['rerun', 'rerun-job', [RERUN_FAILED, RERUN_JOB]]);
});

test('runWorkflow rejects cross-origin Link headers and an invalid repository', async () => {
  await assert.rejects(workflow({ answers: { [`GET ${JOBS}`]: [200, { jobs: [] }, { link: '<https://evil.example/jobs?page=2>; rel="next"' }] } }), /Refusing cross-origin pagination link/);
  await assert.rejects(workflow({ env: { GITHUB_REPOSITORY: '../bad' } }), /Invalid GITHUB_REPOSITORY/);
});
