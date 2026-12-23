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

function makeJob(overrides = {}) {
  return {
    id: 156713556945,
    name: 'test (macos-15, 22)',
    status: 'completed',
    conclusion: 'cancelled',
    runner_id: 0,
    runner_name: '',
    steps: [],
    ...overrides,
  };
}

function makeResponse(status, body, headers = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headerMap.get(name.toLowerCase()) ?? null },
    async text() {
      return body === null || body === undefined ? '' : JSON.stringify(body);
    },
  };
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
  const macJob = makeJob();
  const ubuntu22 = makeJob({
    id: 156713557328,
    name: 'test (ubuntu-latest, 22)',
    conclusion: 'success',
    runner_id: 1000001807,
    runner_name: 'GitHub Actions 1',
    steps: [{ name: 'Run npm test' }],
  });
  const annotations = new Map([[macJob.id, [{ message: UNACQUIRED_MESSAGE }]]]);

  const ok = evaluateAttempt({
    attempt: 1,
    conclusion: 'failure',
    jobs: [macJob, ubuntu22],
    annotationsByJobId: annotations,
  });
  assert.deepEqual(ok, {
    shouldRerun: true,
    reason: 'all_failures_unacquired_macos',
    candidateJobIds: [156713556945],
  });

  const ubuntuFailed = evaluateAttempt({
    attempt: 1,
    conclusion: 'failure',
    jobs: [macJob, { ...ubuntu22, conclusion: 'failure' }],
    annotationsByJobId: annotations,
  });
  assert.equal(ubuntuFailed.shouldRerun, false);
  assert.equal(ubuntuFailed.reason, 'non_unacquired_or_non_macos_failure');

  const manualCancel = evaluateAttempt({
    attempt: 1,
    conclusion: 'cancelled',
    jobs: [macJob, ubuntu22],
    annotationsByJobId: new Map([[macJob.id, [{ message: 'The run was canceled by @user.' }]]]),
  });
  assert.equal(manualCancel.shouldRerun, false);
  assert.equal(manualCancel.reason, 'missing_unacquired_annotation');

  const capped = evaluateAttempt({
    attempt: 3,
    conclusion: 'failure',
    jobs: [macJob, ubuntu22],
    annotationsByJobId: annotations,
  });
  assert.equal(capped.shouldRerun, false);
  assert.equal(capped.reason, 'attempt_limit_reached');
});

test('hasNewerMatchingRun isolates branch, event, and fork repository', () => {
  const currentRun = {
    id: 100,
    event: 'pull_request',
    head_branch: 'main',
    head_repository: { full_name: 'fork-a/cross-agent-review' },
    created_at: '2026-12-21T10:00:00Z',
  };

  assert.equal(
    hasNewerMatchingRun({
      currentRun,
      recentRuns: [
        { ...currentRun, id: 101, head_repository: { full_name: 'fork-b/cross-agent-review' }, created_at: '2026-12-21T10:05:00Z' },
        { ...currentRun, id: 99, created_at: '2026-12-21T09:55:00Z' },
      ],
    }),
    false,
  );

  assert.equal(
    hasNewerMatchingRun({
      currentRun,
      recentRuns: [
        { ...currentRun, id: 102, created_at: '2026-12-21T10:05:00Z' },
      ],
    }),
    true,
  );
});

test('runWorkflow triggers rerun-failed-jobs for unacquired macOS failure on attempt 1', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ method: init.method, url });
    if (url.endsWith('/attempts/1/jobs?per_page=100')) {
      return makeResponse(200, {
        jobs: [
          makeJob(),
          makeJob({ id: 2, name: 'test (ubuntu-latest, 22)', conclusion: 'success', runner_id: 42, runner_name: 'r', steps: [{}] }),
        ],
      });
    }
    if (url.endsWith('/check-runs/156713556945/annotations?per_page=100')) {
      return makeResponse(200, [{ message: UNACQUIRED_MESSAGE }]);
    }
    if (url.endsWith('/actions/runs/50782904815')) {
      return makeResponse(200, {
        id: 50782904815,
        workflow_id: 999,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'failure',
        event: 'push',
        head_branch: 'main',
        head_repository: { full_name: 'ahmed-hassan19/cross-agent-review' },
        created_at: '2026-12-21T10:42:49Z',
      });
    }
    if (url.includes('/actions/workflows/999/runs?')) {
      return makeResponse(200, { workflow_runs: [{ id: 50782904815, event: 'push', head_branch: 'main', head_repository: { full_name: 'ahmed-hassan19/cross-agent-review' }, created_at: '2026-12-21T10:42:49Z' }] });
    }
    if (url.endsWith('/actions/runs/50782904815/rerun-failed-jobs') && init.method === 'POST') {
      return makeResponse(201, null);
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };

  const result = await runWorkflow({
    env: {
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'ahmed-hassan19/cross-agent-review',
      WORKFLOW_RUN_ID: '50782904815',
      WORKFLOW_RUN_ATTEMPT: '1',
      WORKFLOW_RUN_CONCLUSION: 'failure',
    },
    fetchImpl,
    log: () => {},
  });

  assert.equal(result.action, 'rerun');
  assert.equal(result.method, 'rerun-failed-jobs');
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/rerun-failed-jobs')));
});

test('runWorkflow skips when a newer run superseded the failed run or attempt already advanced', async () => {
  const makeFetch = (latestOverrides, recentRuns) => async (url, init) => {
    if (url.endsWith('/attempts/1/jobs?per_page=100')) {
      return makeResponse(200, { jobs: [makeJob()] });
    }
    if (url.endsWith('/check-runs/156713556945/annotations?per_page=100')) {
      return makeResponse(200, [{ message: UNACQUIRED_MESSAGE }]);
    }
    if (url.endsWith('/actions/runs/50782904815')) {
      return makeResponse(200, {
        id: 50782904815,
        workflow_id: 999,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'failure',
        event: 'push',
        head_branch: 'main',
        head_repository: { full_name: 'ahmed-hassan19/cross-agent-review' },
        created_at: '2026-12-21T10:42:49Z',
        ...latestOverrides,
      });
    }
    if (url.includes('/actions/workflows/999/runs?')) {
      return makeResponse(200, { workflow_runs: recentRuns });
    }
    throw new Error(`Should not POST on skip: ${init.method} ${url}`);
  };

  const baseEnv = {
    GH_TOKEN: 'test-token',
    GITHUB_REPOSITORY: 'ahmed-hassan19/cross-agent-review',
    WORKFLOW_RUN_ID: '50782904815',
    WORKFLOW_RUN_ATTEMPT: '1',
    WORKFLOW_RUN_CONCLUSION: 'failure',
  };

  const advanced = await runWorkflow({
    env: baseEnv,
    fetchImpl: makeFetch({ run_attempt: 2 }, []),
    log: () => {},
  });
  assert.equal(advanced.action, 'skip');
  assert.equal(advanced.reason, 'attempt_already_advanced');

  const superseded = await runWorkflow({
    env: baseEnv,
    fetchImpl: makeFetch({}, [
      {
        id: 50782999999,
        event: 'push',
        head_branch: 'main',
        head_repository: { full_name: 'ahmed-hassan19/cross-agent-review' },
        created_at: '2026-12-21T10:50:00Z',
      },
    ]),
    log: () => {},
  });
  assert.equal(superseded.action, 'skip');
  assert.equal(superseded.reason, 'superseded_by_newer_run');
});

test('runWorkflow falls back to single-job rerun when cancelled run rejects rerun-failed-jobs', async () => {
  const posts = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'POST') posts.push(url);
    if (url.endsWith('/attempts/1/jobs?per_page=100')) {
      return makeResponse(200, { jobs: [makeJob()] });
    }
    if (url.endsWith('/check-runs/156713556945/annotations?per_page=100')) {
      return makeResponse(200, [{ message: UNACQUIRED_MESSAGE }]);
    }
    if (url.endsWith('/actions/runs/50782904815')) {
      return makeResponse(200, {
        id: 50782904815,
        workflow_id: 999,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'cancelled',
        event: 'push',
        head_branch: 'main',
        head_repository: { full_name: 'ahmed-hassan19/cross-agent-review' },
        created_at: '2026-12-21T10:42:49Z',
      });
    }
    if (url.includes('/actions/workflows/999/runs?')) {
      return makeResponse(200, { workflow_runs: [] });
    }
    if (url.endsWith('/actions/runs/50782904815/rerun-failed-jobs')) {
      return makeResponse(422, { message: 'Run was cancelled' });
    }
    if (url.endsWith('/actions/jobs/156713556945/rerun')) {
      return makeResponse(201, null);
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };

  const result = await runWorkflow({
    env: {
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'ahmed-hassan19/cross-agent-review',
      WORKFLOW_RUN_ID: '50782904815',
      WORKFLOW_RUN_ATTEMPT: '1',
      WORKFLOW_RUN_CONCLUSION: 'cancelled',
    },
    fetchImpl,
    log: () => {},
  });

  assert.equal(result.action, 'rerun');
  assert.equal(result.method, 'rerun-job');
  assert.equal(posts.length, 2);
  assert.ok(posts[1].endsWith('/actions/jobs/156713556945/rerun'));
});

test('runWorkflow follows same-origin pagination and rejects cross-origin Link headers or invalid env', async () => {
  const fetchPaged = async (url, init) => {
    if (url === 'https://api.github.com/repos/ahmed-hassan19/cross-agent-review/actions/runs/50782904815/attempts/1/jobs?per_page=100') {
      return makeResponse(
        200,
        { jobs: [makeJob({ id: 2, name: 'test (ubuntu-latest, 22)', conclusion: 'success', runner_id: 42, runner_name: 'r', steps: [{}] })] },
        { link: '<https://api.github.com/repos/ahmed-hassan19/cross-agent-review/actions/runs/50782904815/attempts/1/jobs?per_page=100&page=2>; rel="next"' },
      );
    }
    if (url.endsWith('&page=2')) {
      return makeResponse(200, { jobs: [makeJob()] });
    }
    if (url.endsWith('/check-runs/156713556945/annotations?per_page=100')) {
      return makeResponse(200, [{ message: UNACQUIRED_MESSAGE }]);
    }
    if (url.endsWith('/actions/runs/50782904815')) {
      return makeResponse(200, {
        id: 50782904815,
        workflow_id: 999,
        run_attempt: 1,
        status: 'completed',
        conclusion: 'failure',
        event: 'push',
        head_branch: 'main',
        head_repository: { full_name: 'ahmed-hassan19/cross-agent-review' },
        created_at: '2026-12-21T10:42:49Z',
      });
    }
    if (url.includes('/actions/workflows/999/runs?')) {
      return makeResponse(200, { workflow_runs: [] });
    }
    if (url.endsWith('/rerun-failed-jobs') && init.method === 'POST') {
      return makeResponse(201, null);
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };

  const paged = await runWorkflow({
    env: {
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: 'ahmed-hassan19/cross-agent-review',
      WORKFLOW_RUN_ID: '50782904815',
      WORKFLOW_RUN_ATTEMPT: '1',
      WORKFLOW_RUN_CONCLUSION: 'failure',
    },
    fetchImpl: fetchPaged,
    log: () => {},
  });
  assert.equal(paged.action, 'rerun');

  await assert.rejects(
    runWorkflow({
      env: {
        GH_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'ahmed-hassan19/cross-agent-review',
        WORKFLOW_RUN_ID: '50782904815',
        WORKFLOW_RUN_ATTEMPT: '1',
        WORKFLOW_RUN_CONCLUSION: 'failure',
      },
      fetchImpl: async () =>
        makeResponse(
          200,
          { jobs: [] },
          { link: '<https://evil.example/jobs?page=2>; rel="next"' },
        ),
      log: () => {},
    }),
    /Refusing cross-origin pagination link/,
  );

  await assert.rejects(
    runWorkflow({
      env: {
        GH_TOKEN: 'test-token',
        GITHUB_REPOSITORY: '../bad',
        WORKFLOW_RUN_ID: '50782904815',
        WORKFLOW_RUN_ATTEMPT: '1',
        WORKFLOW_RUN_CONCLUSION: 'failure',
      },
      fetchImpl: fetchPaged,
      log: () => {},
    }),
    /Invalid GITHUB_REPOSITORY/,
  );
});
