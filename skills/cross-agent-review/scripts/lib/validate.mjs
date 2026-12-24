// Contract checks for the three documents. The pipeline fails closed on any violation: a malformed
// document is never posted as if it were a review.

const SEVERITIES = new Set(['blocking', 'non-blocking']);
const AXES = new Set(['correctness', 'security', 'spec', 'standards', 'tests', 'docs', 'efficiency']);
const VERDICTS = new Set(['confirm', 'refute', 'downgrade']);
const STATUSES = new Set(['agreed', 'contested', 'withdrawn']);
const PRIOR_BLOCKER_STATUSES = new Set(['still_present', 'fixed', 'not_applicable']);

function problem(role, message) {
  return new Error(`${role}: ${message}`);
}

function isInt(n) {
  return Number.isInteger(n);
}

/** One finding object, shared by findings.v1 (F*), debate.v1 new_findings (D*), and final.v1. */
function checkFinding(role, f, index, { idPrefix, needStatus }) {
  const where = `finding[${index}]${f && f.id ? ` (${f.id})` : ''}`;
  if (!f || typeof f !== 'object') throw problem(role, `${where} is not an object`);
  if (typeof f.id !== 'string' || !new RegExp(`^${idPrefix}\\d+$`).test(f.id)) {
    throw problem(role, `${where} id must look like ${idPrefix}<n>`);
  }
  if (typeof f.file !== 'string' || f.file.length === 0) throw problem(role, `${where} has no file`);
  if (!isInt(f.line_start) || !isInt(f.line_end) || f.line_start < 1 || f.line_end < f.line_start) {
    throw problem(role, `${where} has bad line_start/line_end`);
  }
  if (!SEVERITIES.has(f.severity)) throw problem(role, `${where} severity must be blocking|non-blocking`);
  if (typeof f.claim !== 'string' || f.claim.length === 0) throw problem(role, `${where} has no claim`);
  if (needStatus) {
    if (!STATUSES.has(f.status)) throw problem(role, `${where} status must be agreed|contested|withdrawn`);
  } else {
    if (f.axis !== undefined && !AXES.has(f.axis)) throw problem(role, `${where} axis is not one of ${[...AXES].join('|')}`);
    if (f.confidence !== undefined && !(typeof f.confidence === 'number' && f.confidence >= 0 && f.confidence <= 1)) {
      throw problem(role, `${where} confidence must be a number in 0..1`);
    }
    if (f.suggestion !== undefined && typeof f.suggestion !== 'string') throw problem(role, `${where} suggestion must be a string`);
  }
}

function checkUniqueIds(role, list, label) {
  const seen = new Set();
  for (const item of list) {
    if (seen.has(item.id)) throw problem(role, `duplicate ${label} id ${item.id}`);
    seen.add(item.id);
  }
}

function validatePriorBlockers(role, doc, priorBlockerIds = []) {
  const expected = new Set(priorBlockerIds);
  if (expected.size === 0) {
    if (doc.prior_blockers === undefined) return;
    if (!Array.isArray(doc.prior_blockers)) throw problem(role, 'prior_blockers must be an array');
    for (const item of doc.prior_blockers) {
      throw problem(role, `prior_blockers references unknown prior blocker ${item?.id ?? '(missing id)'}`);
    }
    return;
  }
  if (!Array.isArray(doc.prior_blockers)) {
    throw problem(role, `prior_blockers must be an array covering ${[...expected].join(', ')}`);
  }
  const seen = new Set();
  doc.prior_blockers.forEach((item, i) => {
    const where = `prior_blockers[${i}]`;
    if (!item || typeof item !== 'object') throw problem(role, `${where} is not an object`);
    if (typeof item.id !== 'string' || item.id.length === 0) throw problem(role, `${where} has no id`);
    if (!expected.has(item.id)) throw problem(role, `${where} references unknown prior blocker ${item.id}`);
    if (seen.has(item.id)) throw problem(role, `duplicate prior_blockers id ${item.id}`);
    seen.add(item.id);
    if (!PRIOR_BLOCKER_STATUSES.has(item.status)) {
      throw problem(role, `${where} (${item.id}) status must be still_present|fixed|not_applicable`);
    }
    if (typeof item.evidence !== 'string' || item.evidence.trim().length === 0) {
      throw problem(role, `${where} (${item.id}) requires non-empty evidence`);
    }
  });
  for (const id of expected) {
    if (!seen.has(id)) throw problem(role, `prior blocker ${id} has no disposition in prior_blockers`);
  }
}

/** debate-review.findings.v1 */
export function validateFindings(doc, role = 'main', { priorBlockerIds = [] } = {}) {
  if (!doc || doc.schema !== 'debate-review.findings.v1') throw problem(role, 'expected schema debate-review.findings.v1');
  if (!['approve', 'needs-attention'].includes(doc.verdict)) throw problem(role, 'verdict must be approve|needs-attention');
  if (!Array.isArray(doc.findings)) throw problem(role, 'findings must be an array');
  doc.findings.forEach((f, i) => checkFinding(role, f, i, { idPrefix: 'F', needStatus: false }));
  checkUniqueIds(role, doc.findings, 'finding');
  validatePriorBlockers(role, doc, priorBlockerIds);
  return doc;
}

/**
 * debate-review.debate.v1. checked against the findings it answers.
 * Every finding needs an explicit verdict; silence is not independent confirmation.
 */
export function validateDebate(doc, findings, role = 'debate', { priorBlockerIds = [] } = {}) {
  if (!doc || doc.schema !== 'debate-review.debate.v1') throw problem(role, 'expected schema debate-review.debate.v1');
  if (!Array.isArray(doc.verdicts)) throw problem(role, 'verdicts must be an array');
  if (doc.new_findings === undefined) doc.new_findings = [];
  if (!Array.isArray(doc.new_findings)) throw problem(role, 'new_findings must be an array');

  const known = new Set(findings.findings.map(f => f.id));
  const answered = new Set();
  doc.verdicts.forEach((v, i) => {
    if (!v || typeof v.id !== 'string') throw problem(role, `verdict[${i}] has no id`);
    if (!known.has(v.id)) throw problem(role, `verdict[${i}] answers unknown finding ${v.id}`);
    if (answered.has(v.id)) throw problem(role, `finding ${v.id} has more than one verdict`);
    if (!VERDICTS.has(v.verdict)) throw problem(role, `verdict for ${v.id} must be confirm|refute|downgrade`);
    if (v.severity != null && !SEVERITIES.has(v.severity)) throw problem(role, `verdict for ${v.id} severity must be blocking|non-blocking`);
    answered.add(v.id);
  });
  for (const id of known) {
    if (!answered.has(id)) throw problem(role, `finding ${id} has no debate verdict`);
  }

  doc.new_findings.forEach((f, i) => checkFinding(role, f, i, { idPrefix: 'D', needStatus: false }));
  checkUniqueIds(role, doc.new_findings, 'new finding');
  validatePriorBlockers(role, doc, priorBlockerIds);
  return doc;
}

/** debate-review.final.v1. every F* and D* must come back with a status; nothing may appear from nowhere. */
export function validateFinal(doc, findings, debate, role = 'final', { priorBlockerIds = [] } = {}) {
  if (!doc || doc.schema !== 'debate-review.final.v1') throw problem(role, 'expected schema debate-review.final.v1');
  if (!Array.isArray(doc.findings)) throw problem(role, 'findings must be an array');

  doc.findings.forEach((f, i) => checkFinding(role, f, i, { idPrefix: '[FD]', needStatus: true }));
  checkUniqueIds(role, doc.findings, 'final finding');

  const expected = new Set([...findings.findings.map(f => f.id), ...debate.new_findings.map(f => f.id)]);
  const returned = new Set(doc.findings.map(f => f.id));
  for (const id of expected) if (!returned.has(id)) throw problem(role, `finding ${id} was dropped silently`);
  for (const id of returned) if (!expected.has(id)) throw problem(role, `finding ${id} appeared from nowhere`);

  for (const f of doc.findings) {
    if (f.id.startsWith('D') && f.status === 'contested') {
      throw problem(role, `${f.id}: a D* finding cannot be contested, only agreed or withdrawn`);
    }
  }
  validatePriorBlockers(role, doc, priorBlockerIds);
  return doc;
}
