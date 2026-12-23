import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildBrief } from '../skills/cross-agent-review/scripts/lib/briefs.mjs';

const input = {
  BASE: 'base-ref', HEAD: 'head-sha', PR_TITLE: 'title sentinel',
  PR_BODY: 'body sentinel with literal {{HEAD}}', SPEC: 'spec sentinel',
  STANDARDS: 'standards sentinel', FINDINGS_JSON: '{"claim":"actionable finding"}',
  DEBATE_JSON: '{"verdict":"refute","evidence":"guard sentinel"}',
  TELEMETRY: 'telemetry sentinel', REVIEWER: 'identity sentinel',
};

test('main keeps PR and Spec context while substitution preserves literal input', () => {
  const brief = buildBrief('main', input);
  for (const field of ['PR_TITLE', 'PR_BODY', 'SPEC', 'STANDARDS']) assert.ok(brief.includes(input[field]));
  assert.ok(brief.includes('debate-review.findings.v1'));
  assert.ok(!brief.includes(input.TELEMETRY));
  assert.ok(!brief.includes(input.REVIEWER));
});

for (const role of ['debate', 'final']) {
  test(`${role} receives code references and arguments without unrelated context`, () => {
    const brief = buildBrief(role, input);
    for (const field of ['BASE', 'HEAD', 'STANDARDS', 'FINDINGS_JSON']) assert.ok(brief.includes(input[field]));
    if (role === 'final') assert.ok(brief.includes(input.DEBATE_JSON));
    for (const field of ['PR_TITLE', 'PR_BODY', 'SPEC', 'TELEMETRY', 'REVIEWER']) {
      assert.ok(!brief.includes(input[field]), `${field} must not reach ${role}`);
    }
    assert.ok(brief.includes(`debate-review.${role}.v1`));
  });
}

test('role input contracts reject missing required arguments', () => {
  assert.throws(() => buildBrief('debate', { BASE: 'base', HEAD: 'head', STANDARDS: 'none' }), /missing FINDINGS_JSON/);
  assert.throws(() => buildBrief('final', { BASE: 'base', HEAD: 'head', FINDINGS_JSON: '{}', DEBATE_JSON: '{}' }), /missing STANDARDS/);
  assert.throws(() => buildBrief('unknown', input), /unknown review brief role/);
});

test('packaged templates resolve inside the skill directory: the plan brief and the review schema and prompts', async () => {
  const { TEMPLATE_PATH } = await import('../skills/cross-agent-review/scripts/plan.mjs');
  const skill = new URL('../skills/cross-agent-review/', import.meta.url);
  assert.equal(TEMPLATE_PATH, fs.realpathSync(new URL('assets/review-brief.md', skill)));
  assert.ok(fs.existsSync(new URL('references/schema.md', skill)));
  for (const role of ['main', 'debate', 'final']) assert.ok(buildBrief(role, input).length > 0);
});

const blockingDefinition = [
  'Blocking requires an evidence-backed, reachable trigger and a material failure of current requirements or safety guarantees.',
  'A real defect that is rare in supported use and low in impact is non-blocking.',
  'Rarity alone never makes authorization bypass, sensitive-data exposure, incorrect financial operations, or irreversible data loss non-blocking.',
].join(' ');
const prose = value => value.replace(/\s+/g, ' ');

for (const role of ['main', 'debate', 'final']) {
  for (const empty of [false, true]) {
    test(`${role} receives the full blocking policy with ${empty ? 'empty' : 'populated'} findings`, () => {
      const brief = prose(buildBrief(role, empty ? {
        ...input, FINDINGS_JSON: '{"findings":[]}', DEBATE_JSON: '{"verdicts":[],"new_findings":[]}',
      } : input));
      assert.ok(brief.includes(blockingDefinition));
      assert.ok(brief.includes('Apply the blocking definition supplied in the schema below'));
      assert.equal(brief.split('Blocking requires').length - 1, 1, 'definition comes from the role schema once');
      assert.ok(!brief.includes('Blocking means it ships a defect'));
      assert.ok(!brief.includes('It materially affects one of the axes above'));
    });
  }
}

test('debate distinguishes severity, confidence, guards, and suggestion corrections', () => {
  const brief = prose(buildBrief('debate', input));
  for (const rule of [
    'Lower severity only when the remaining defect falls below the blocking bar.',
    'A confidence-only concession preserves justified severity while an evidence-backed trigger remains.',
    'A partially effective guard leaves the residual defect to assess under the same bar.',
    'fully guarded (cite the guard)',
    'no evidence-backed trigger remains (name the unsupported premise)',
    'preserve justified severity, and request `"suggestion": null`',
  ]) assert.ok(brief.includes(rule), rule);
  assert.ok(!brief.includes('That includes realistic but unverified state'));
  assert.ok(!brief.includes('a race, nil on a rare but reachable path'));
});

test('main reports a repeated mistake once and flags a fix that skips sibling callers', () => {
  const brief = prose(buildBrief('main', input));
  assert.ok(brief.includes('If the same mistake recurs, report it once at the first site'));
  assert.ok(brief.includes('recommend the fix in the shared function'));
  assert.ok(!brief.includes('defect at one location'));
  assert.ok(brief.includes('a sibling caller that a partial fix in this PR left broken (the incomplete fix is the defect)'));
  assert.ok(brief.includes('That finding is `non-blocking` unless the PR, spec, or a commit says the fix covers that caller'));
  assert.ok(brief.includes('when the behaviour belongs to its contract; otherwise name each caller to change'));
});

test('debate judges but never adds sibling-caller findings, and final does not withdraw them as predating the diff', () => {
  const debate = prose(buildBrief('debate', input));
  assert.ok(debate.includes('A sibling caller that a partial fix left broken is in scope even though its line predates the diff.'));
  assert.ok(debate.includes('Judge such a finding, but never add one to `new_findings`.'));
  const final = prose(buildBrief('final', input));
  assert.ok(final.includes('nor that a sibling caller left broken by a partial fix predates the diff'));
  assert.ok(final.includes('or an unchanged caller broken by a changed contract). It is discrete.'));
});

for (const role of ['main', 'final']) {
  test(`${role} keeps posted text free of restated code and stock contrasts`, () => {
    const brief = prose(buildBrief(role, input));
    assert.ok(brief.includes('the author knows the code, so do not restate it'));
    assert.ok(brief.includes('No not-X-but-Y contrasts, closing restatements, bold labels, or run-up phrases.'));
  });
}

test('final prompt and its schema keep downgrade disputes agreed and reserve contested for refutations', () => {
  const brief = prose(buildBrief('final', input));
  const prompt = brief.slice(0, brief.indexOf('## Schema'));
  const schema = brief.slice(brief.indexOf('## 3.'));
  for (const text of [prompt, schema]) {
    assert.ok(text.includes('an `F*` held against an evidenced refutation'));
    assert.ok(text.includes('Both remain eligible for posting under `--contested drop`'));
    assert.ok(text.includes('The final schema has no confidence field'));
    assert.ok(text.includes('no evidence-backed trigger remains'));
    assert.ok(text.includes('unsupported premise'));
    assert.ok(text.includes('`"suggestion": null`'));
  }
  assert.ok(brief.includes('Reject an invalid severity downgrade by keeping justified severity and `agreed`'));
  assert.ok(brief.includes('Accept a valid severity downgrade by changing `severity` and marking `agreed`'));
  assert.ok(schema.includes('An accepted severity downgrade changes severity; a rejected one keeps justified severity'));
  assert.ok(schema.includes('A wrong patch does not make a blocking defect non-blocking'));
  assert.ok(!brief.includes('If the challenge is wrong and you can show why, use `contested`'));
  assert.ok(!brief.includes('Accept a valid `downgrade` by changing `severity`'));
  assert.ok(!schema.includes('both models stand behind it'));
  assert.ok(!schema.includes('"confidence":'));
});

test('rendered code examples pass the three production validators together', async () => {
  const { validateFindings, validateDebate, validateFinal } = await import('../skills/cross-agent-review/scripts/lib/validate.mjs');
  const { extractJson } = await import('../skills/cross-agent-review/scripts/lib/reviewers/index.mjs');
  const example = role => extractJson(buildBrief(role, input).split('## Schema\n')[1]);
  const main = validateFindings(example('main'));
  const debate = validateDebate(example('debate'), main);
  const final = validateFinal(example('final'), main, debate);
  assert.match(main.head, /^[a-f0-9]{40}$/);
  assert.equal(debate.head, main.head);
  assert.equal(final.head, main.head);
  assert.equal(debate.new_findings.length, 1);
});

test('rendered plan examples use allowed axes, fresh IDs and a valid contest', async () => {
  const { buildBrief, newPlanRun } = await import('../skills/cross-agent-review/scripts/plan.mjs');
  const { validatePlanReview } = await import('../skills/cross-agent-review/scripts/lib/common.mjs');
  const run = newPlanRun({ cwd: '.', seat: 'codex', sessionId: 'test' });
  const render = round => buildBrief(run, round, 'Review this plan.', { implementer: 'codex' });
  const example = brief => JSON.parse(brief.match(/^\{\n[\s\S]*?^\}/m)[0]);
  const brief = render(1);
  const doc = example(brief);
  const axes = brief.match(/^Axes: (.*)\.$/m)[1].split(', ');
  assert.equal(new Set(axes).size, 7);
  for (const axis of axes) {
    doc.findings[0].axis = axis;
    const result = validatePlanReview(doc, { round: 1 });
    assert.ok(result.ok, result.errors.join(', '));
    assert.deepEqual(result.warnings, []);
  }

  run.rounds.push({ round: 1, review: { findings: [{ id: 'F2' }], assumptions: [{ id: 'A1' }] },
    verdict: { verdicts: [{ id: 'F2', verdict: 'discard' }] } });
  const second = render(2);
  const next = example(second);
  next.contests.push(JSON.parse(second.match(/`(\{.*\})`/m)[1]));
  const result = validatePlanReview(next, { round: 2, priorContestIds: ['F2'],
    usedFindingIds: new Set(['F1', 'F2']), usedAssumptionIds: new Set(['A1']) });
  assert.ok(result.ok, result.errors.join(', '));
  assert.deepEqual(result.warnings, []);
});
