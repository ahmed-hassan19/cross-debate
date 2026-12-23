#!/usr/bin/env node

import { pathToFileURL } from 'node:url';

export const UNACQUIRED_ANNOTATION_SUBSTRING = 'the job was not acquired by runner of type hosted';
export const MAX_ATTEMPTS = 3;
const API_BASE = 'https://api.github.com';
const PASSING_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const ELIGIBLE_RUN_CONCLUSIONS = new Set(['failure', 'cancelled']);
const MAX_PAGES = 20;

export function isMacosJobName(name) {
  return /\bmacos-/i.test(String(name ?? ''));
}

export function isUnacquiredMacosJob(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.status !== 'completed') return false;
  if (!isMacosJobName(job.name)) return false;
  if (job.conclusion !== 'cancelled' && job.conclusion !== 'failure') return false;
  if (job.runner_id !== 0 && job.runner_id !== null && job.runner_id !== undefined) return false;
  if (job.runner_name) return false;
  return Array.isArray(job.steps) && job.steps.length === 0;
}

export function hasUnacquiredAnnotation(annotations) {
  if (!Array.isArray(annotations)) return false;
  return annotations.some((annotation) =>
    String(annotation?.message ?? '').toLowerCase().includes(UNACQUIRED_ANNOTATION_SUBSTRING),
  );
}

export function evaluateAttempt({
  attempt,
  conclusion,
  jobs,
  annotationsByJobId,
  maxAttempts = MAX_ATTEMPTS,
}) {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt >= maxAttempts) {
    return { shouldRerun: false, reason: 'attempt_limit_reached', candidateJobIds: [] };
  }
  if (!ELIGIBLE_RUN_CONCLUSIONS.has(conclusion)) {
    return { shouldRerun: false, reason: 'ineligible_conclusion', candidateJobIds: [] };
  }
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { shouldRerun: false, reason: 'no_jobs', candidateJobIds: [] };
  }

  const nonPassing = jobs.filter((job) => !PASSING_CONCLUSIONS.has(job?.conclusion));
  if (nonPassing.length === 0) {
    return { shouldRerun: false, reason: 'no_failed_jobs', candidateJobIds: [] };
  }

  for (const job of nonPassing) {
    if (!isUnacquiredMacosJob(job)) {
      return { shouldRerun: false, reason: 'non_unacquired_or_non_macos_failure', candidateJobIds: [] };
    }
    const annotations = annotationsByJobId?.get(job.id);
    if (!hasUnacquiredAnnotation(annotations)) {
      return { shouldRerun: false, reason: 'missing_unacquired_annotation', candidateJobIds: [] };
    }
  }

  return {
    shouldRerun: true,
    reason: 'all_failures_unacquired_macos',
    candidateJobIds: nonPassing.map((job) => job.id),
  };
}

export function hasNewerMatchingRun({ currentRun, recentRuns }) {
  if (!currentRun || !Array.isArray(recentRuns)) return false;
  const currentCreated = Date.parse(currentRun.created_at ?? '');
  const currentRepo = String(currentRun.head_repository?.full_name ?? '');

  return recentRuns.some((other) => {
    if (!other || other.id === currentRun.id) return false;
    if (other.event !== currentRun.event) return false;
    if (other.head_branch !== currentRun.head_branch) return false;
    if (String(other.head_repository?.full_name ?? '') !== currentRepo) return false;

    const otherCreated = Date.parse(other.created_at ?? '');
    if (Number.isFinite(currentCreated) && Number.isFinite(otherCreated)) {
      if (otherCreated !== currentCreated) return otherCreated > currentCreated;
    }
    return Number(other.id) > Number(currentRun.id);
  });
}

function parseNextLink(linkHeader, expectedOrigin) {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (!match) continue;
    const nextUrl = new URL(match[1]);
    if (nextUrl.origin !== expectedOrigin) {
      throw new Error(`Refusing cross-origin pagination link: ${nextUrl.origin}`);
    }
    return nextUrl.toString();
  }
  return null;
}

async function apiRequest(fetchImpl, token, url, { method = 'GET', allowStatuses = [] } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cross-agent-review-ci-rerun',
    },
  });

  if (response.ok || allowStatuses.includes(response.status)) {
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    return { status: response.status, ok: response.ok, data, link: response.headers?.get?.('link') ?? null };
  }

  const body = await response.text().catch(() => '');
  throw new Error(`GitHub API ${method} ${url} failed with HTTP ${response.status}: ${body.slice(0, 300)}`);
}

async function fetchPaginated(fetchImpl, token, initialUrl, extractItems) {
  const expectedOrigin = new URL(initialUrl).origin;
  const items = [];
  let nextUrl = initialUrl;

  for (let page = 0; nextUrl && page < MAX_PAGES; page += 1) {
    const { data, link } = await apiRequest(fetchImpl, token, nextUrl);
    items.push(...extractItems(data));
    nextUrl = parseNextLink(link, expectedOrigin);
  }

  if (nextUrl) {
    throw new Error(`Pagination exceeded ${MAX_PAGES} pages for ${initialUrl}`);
  }
  return items;
}

function parsePositiveInt(value, label) {
  const str = String(value ?? '').trim();
  if (!/^[1-9][0-9]*$/.test(str)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return Number.parseInt(str, 10);
}

export async function runWorkflow({ env = process.env, fetchImpl = fetch, log = console.log, apiBase = API_BASE } = {}) {
  const token = String(env.GH_TOKEN ?? '').trim();
  if (!token) throw new Error('Missing GH_TOKEN');

  const repo = String(env.GITHUB_REPOSITORY ?? '').trim();
  const [owner, repoName, extra] = repo.split('/');
  if (
    extra !== undefined ||
    !owner ||
    !repoName ||
    owner === '.' ||
    owner === '..' ||
    repoName === '.' ||
    repoName === '..' ||
    !/^[A-Za-z0-9_.-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repoName)
  ) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${JSON.stringify(repo)}`);
  }

  const runId = parsePositiveInt(env.WORKFLOW_RUN_ID, 'WORKFLOW_RUN_ID');
  const attempt = parsePositiveInt(env.WORKFLOW_RUN_ATTEMPT, 'WORKFLOW_RUN_ATTEMPT');
  const conclusion = String(env.WORKFLOW_RUN_CONCLUSION ?? '').trim();

  if (attempt >= MAX_ATTEMPTS) {
    log(`Skip run ${runId} (attempt ${attempt}): attempt_limit_reached`);
    return { action: 'skip', reason: 'attempt_limit_reached', candidateJobIds: [] };
  }
  if (!ELIGIBLE_RUN_CONCLUSIONS.has(conclusion)) {
    log(`Skip run ${runId} (attempt ${attempt}): ineligible_conclusion (${conclusion})`);
    return { action: 'skip', reason: 'ineligible_conclusion', candidateJobIds: [] };
  }

  const jobsUrl = `${apiBase}/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
  const jobs = await fetchPaginated(fetchImpl, token, jobsUrl, (data) => data?.jobs ?? []);

  const nonPassing = jobs.filter((job) => !PASSING_CONCLUSIONS.has(job?.conclusion));
  if (nonPassing.length === 0) {
    log(`Skip run ${runId} (attempt ${attempt}): no_failed_jobs`);
    return { action: 'skip', reason: 'no_failed_jobs', candidateJobIds: [] };
  }

  if (!nonPassing.every((job) => isUnacquiredMacosJob(job))) {
    log(`Skip run ${runId} (attempt ${attempt}): non_unacquired_or_non_macos_failure`);
    return { action: 'skip', reason: 'non_unacquired_or_non_macos_failure', candidateJobIds: [] };
  }

  const annotationsByJobId = new Map();
  for (const job of nonPassing) {
    const annUrl = `${apiBase}/repos/${repo}/check-runs/${job.id}/annotations?per_page=100`;
    const annotations = await fetchPaginated(fetchImpl, token, annUrl, (data) => (Array.isArray(data) ? data : []));
    annotationsByJobId.set(job.id, annotations);
  }

  const decision = evaluateAttempt({ attempt, conclusion, jobs, annotationsByJobId });
  if (!decision.shouldRerun) {
    log(`Skip run ${runId} (attempt ${attempt}): ${decision.reason}`);
    return { action: 'skip', ...decision };
  }

  const { data: latestRun } = await apiRequest(fetchImpl, token, `${apiBase}/repos/${repo}/actions/runs/${runId}`);
  if (latestRun?.run_attempt !== attempt || latestRun?.status !== 'completed') {
    log(`Skip run ${runId} (attempt ${attempt}): attempt_already_advanced (latest=${latestRun?.run_attempt}, status=${latestRun?.status})`);
    return { action: 'skip', reason: 'attempt_already_advanced', candidateJobIds: decision.candidateJobIds };
  }

  if (latestRun.workflow_id && latestRun.head_branch && latestRun.event) {
    const params = new URLSearchParams({
      event: String(latestRun.event),
      branch: String(latestRun.head_branch),
      per_page: '20',
    });
    const recentUrl = `${apiBase}/repos/${repo}/actions/workflows/${latestRun.workflow_id}/runs?${params}`;
    const { data: recentData } = await apiRequest(fetchImpl, token, recentUrl);
    if (hasNewerMatchingRun({ currentRun: latestRun, recentRuns: recentData?.workflow_runs ?? [] })) {
      log(`Skip run ${runId} (attempt ${attempt}): superseded_by_newer_run`);
      return { action: 'skip', reason: 'superseded_by_newer_run', candidateJobIds: decision.candidateJobIds };
    }
  }

  const rerunUrl = `${apiBase}/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`;
  const rerunRes = await apiRequest(fetchImpl, token, rerunUrl, {
    method: 'POST',
    allowStatuses: latestRun.conclusion === 'cancelled' ? [403, 422] : [],
  });

  if (rerunRes.ok) {
    log(`Triggered rerun-failed-jobs for run ${runId} (attempt ${attempt}, jobs=${decision.candidateJobIds.join(',')})`);
    return { action: 'rerun', method: 'rerun-failed-jobs', ...decision };
  }

  if (decision.candidateJobIds.length === 1) {
    const jobId = decision.candidateJobIds[0];
    await apiRequest(fetchImpl, token, `${apiBase}/repos/${repo}/actions/jobs/${jobId}/rerun`, { method: 'POST' });
    log(`Triggered single-job rerun for run ${runId} job ${jobId} (attempt ${attempt})`);
    return { action: 'rerun', method: 'rerun-job', ...decision };
  }

  throw new Error(`rerun-failed-jobs rejected with HTTP ${rerunRes.status} for cancelled run ${runId}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  runWorkflow().catch((err) => {
    console.error(err?.stack || String(err));
    process.exitCode = 1;
  });
}
