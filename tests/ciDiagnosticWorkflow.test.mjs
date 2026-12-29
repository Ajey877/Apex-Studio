// Contract test for the Windows cold-start diagnostic in desktop-validation.yml.
//
// The defect this pins: the sixty-run diagnostic used to be conditioned on
// `runner.os == 'Windows'` alone. In GitHub Actions, when a step without
// `continue-on-error` fails, the remaining default-conditioned steps are skipped
// and the job ends as a failure. So the diagnostic never ran in exactly the
// situation it exists for - after the five-run gate had failed.
//
// The diagnostic has since moved out of routine PR validation: it now runs only
// on the nightly schedule and on manual dispatch, while the gating five-run
// acceptance still runs on every pull request. These assertions pin both halves
// of that - ordinary PR/push events skip the sixty runs, scheduled/manual
// events run them, and a failed five-run gate still does not suppress them.
//
// These assertions are about the workflow's control flow, not about any measured
// timing. They check the conditions and the flags that decide what runs, in what
// order, and which of them may fail the job.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import YAML from 'js-yaml';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workflow = YAML.load(
  readFileSync(path.join(root, '.github', 'workflows', 'desktop-validation.yml'), 'utf8'),
);

// YAML 1.1 parsers read the bare `on:` key as boolean true; accept either form.
const triggers = workflow.on ?? workflow[true] ?? workflow['on'];

const job = Object.values(workflow.jobs).find((candidate) =>
  (candidate.steps || []).some((step) => String(step.name).includes('Cold-start deadline')));

const step = (predicate) => {
  const found = job.steps.find(predicate);
  assert.ok(found, 'the desktop validation job must contain the step under test');
  return found;
};

const gate = step((s) => s.id === 'native-coexistence-gate');
const diagnostic = step((s) => s.id === 'native-diagnostic');
const diagnosticUpload = step((s) => String(s.name).includes('Upload cold-start diagnostic evidence'));
const gateUpload = step((s) => String(s.name).includes('coexistence evidence'));
const gateVerdict = step((s) => String(s.name) === 'Record the packaged acceptance verdict');
const diagnosticVerdict = step((s) => String(s.name).includes('Record the cold-start diagnostic verdict'));

const byId = Object.fromEntries(job.steps.filter((s) => s.id).map((s) => [s.id, s]));
const indexOf = (s) => job.steps.indexOf(s);

// Evaluates the workflow's own condition language for the operators it actually
// uses here (&&, ||, ==, parentheses, !cancelled(), always(), runner.os,
// github.event_name, steps.<id>.outcome), so the assertions exercise the real
// expression rather than a restatement of it. Returns the boolean value of the
// expression for one scenario. After substitution only string/boolean literals,
// ==, &&, || and parentheses remain, which evaluate with the same precedence
// GitHub Actions uses (&& binds tighter than ||; parentheses group first).
function evaluates(ifExpression, {
  cancelled, outcomes, runnerOs = 'Windows', eventName = 'pull_request',
}) {
  const flat = String(ifExpression)
    .replace(/steps\.([\w-]+)\.outcome/g, (_, id) => JSON.stringify(outcomes[id] ?? 'skipped'))
    .replace(/github\.event_name/g, JSON.stringify(eventName))
    .replace(/runner\.os/g, JSON.stringify(runnerOs))
    .replace(/!cancelled\(\)/g, String(!cancelled))
    .replace(/always\(\)/g, 'true')
    .replace(/success\(\)/g, 'true')
    .replace(/failure\(\)/g, 'false');
  // eslint-disable-next-line no-new-func -- `flat` is literals/operators only (see above).
  return Boolean(Function(`return (${flat});`)());
}

const PREREQUISITES_OK = {
  'windows-package-dir': 'success',
  'native-helper-build': 'success',
};

const scenarios = {
  'gate passed, everything ran': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'schedule',
    outcomes: { ...PREREQUISITES_OK },
  },
  'gate FAILED, prerequisites succeeded': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'schedule',
    outcomes: { ...PREREQUISITES_OK },
  },
  'packaging failed, so there is nothing to measure': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'schedule',
    outcomes: { 'windows-package-dir': 'failure', 'native-helper-build': 'success' },
  },
  'helper build failed, so there is nothing to measure': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'schedule',
    outcomes: { 'windows-package-dir': 'success', 'native-helper-build': 'failure' },
  },
  'run was cancelled': {
    cancelled: true,
    runnerOs: 'Windows',
    eventName: 'schedule',
    outcomes: { ...PREREQUISITES_OK },
  },
  'not Windows': {
    cancelled: false,
    runnerOs: 'Linux',
    eventName: 'schedule',
    outcomes: { ...PREREQUISITES_OK },
  },
  'pull request, prerequisites succeeded': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'pull_request',
    outcomes: { ...PREREQUISITES_OK },
  },
  'push, prerequisites succeeded': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'push',
    outcomes: { ...PREREQUISITES_OK },
  },
  'manual dispatch, prerequisites succeeded': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'workflow_dispatch',
    outcomes: { ...PREREQUISITES_OK },
  },
  'manual dispatch, gate FAILED, prerequisites succeeded': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'workflow_dispatch',
    outcomes: { ...PREREQUISITES_OK },
  },
  'schedule, diagnostic FAILED': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'schedule',
    outcomes: { ...PREREQUISITES_OK, 'native-diagnostic': 'failure' },
  },
  'manual dispatch, diagnostic FAILED': {
    cancelled: false,
    runnerOs: 'Windows',
    eventName: 'workflow_dispatch',
    outcomes: { ...PREREQUISITES_OK, 'native-diagnostic': 'failure' },
  },
};

function runsWhen(expression, scenario) {
  return evaluates(expression ?? 'true', scenario);
}

test('the diagnostic runs after a failed five-run gate, not only after a passing one', () => {
  assert.equal(
    runsWhen(diagnostic.if, scenarios['gate FAILED, prerequisites succeeded']),
    true,
    'a gate failure is exactly when the diagnostic evidence is needed',
  );
  assert.equal(
    runsWhen(diagnostic.if, scenarios['gate passed, everything ran']),
    true,
    'the diagnostic still runs on a passing gate',
  );
});

test('the diagnostic does not run when there is nothing to measure, or on a cancelled run', () => {
  for (const name of [
    'packaging failed, so there is nothing to measure',
    'helper build failed, so there is nothing to measure',
    'run was cancelled',
    'not Windows',
  ]) {
    assert.equal(runsWhen(diagnostic.if, scenarios[name]), false, `${name} must skip it`);
  }
});

test('the diagnostic does not rely on an implicit success() condition', () => {
  // This is the actual bug: a step with no `if`, or one that only tests the OS,
  // inherits GitHub Actions' default `success()` condition, so it is skipped as
  // soon as an earlier step fails - which is what happened when the gate failed.
  assert.ok(diagnostic.if, 'the diagnostic must state an explicit condition');
  assert.ok(
    /!cancelled\(\)|always\(\)/.test(String(diagnostic.if)),
    'the condition must opt out of the implicit success() requirement',
  );
  for (const s of [diagnostic, diagnosticUpload, diagnosticVerdict, gateVerdict]) {
    assert.ok(s.if, `${s.name} must not fall back to the implicit success() condition`);
  }
});

test('the diagnostic is non-gating and the gate is strict', () => {
  assert.equal(
    diagnostic['continue-on-error'],
    true,
    'a diagnostic miss must never decide the job verdict',
  );
  assert.notEqual(
    gate['continue-on-error'],
    true,
    'the five-run gate must be able to fail the job',
  );
  assert.equal(
    gate.env.APEX_NATIVE_MONITORING_CONTINUE_AFTER_FAILURE,
    undefined,
    'the gate stays fail-fast: it does not continue after a failed repetition',
  );
  assert.equal(gate.env.APEX_NATIVE_MONITORING_RUNS, '5', 'the gate stays at five repetitions');
});

test('the diagnostic attempts all sixty and continues after individual failures', () => {
  assert.equal(diagnostic.env.APEX_NATIVE_MONITORING_RUNS, '60');
  assert.equal(diagnostic.env.APEX_NATIVE_MONITORING_CONTINUE_AFTER_FAILURE, '1');
});

test('detailed instrumentation is opted into only by the diagnostic step, and propagated explicitly', () => {
  // The substage/cycle measurements cost extra clock reads per block, so
  // they are opt-in for diagnostic sessions only. The nightly/manual
  // diagnostic step sets the flag; the five-run gate - and the job as a
  // whole - must not, or ordinary PR processing would pay for detail it
  // never asked for.
  assert.equal(diagnostic.env.APEX_VST3_DETAILED_TIMINGS, '1',
    'the scheduled/manual diagnostic explicitly enables detailed timings');
  assert.equal(gate.env.APEX_VST3_DETAILED_TIMINGS, undefined,
    'the five-run PR gate must not enable detailed timings');
  assert.equal((job.env || {}).APEX_VST3_DETAILED_TIMINGS, undefined,
    'no job-level env may leak the opt-in into the gate');

  // Each hop from workflow to helper is explicit, not inherited by accident:
  // script launch env ('1'/'0' by its own environment) -> desktop main reads
  // it into the service -> service forwards to session clients -> client
  // sends the per-request field.
  const read = (relative) => readFileSync(path.join(root, relative), 'utf8');
  assert.match(
    read('scripts/packaged-native-monitoring-acceptance.mjs'),
    /APEX_VST3_DETAILED_TIMINGS: process\.env\.APEX_VST3_DETAILED_TIMINGS === '1' \? '1' : '0'/,
    'the acceptance script must scope the flag explicitly into the app launch env',
  );
  assert.match(
    read('desktop-vst3.cjs'),
    /process\.env\.APEX_VST3_DETAILED_TIMINGS === '1'/,
    'the desktop main process must read the flag into the service construction',
  );
  assert.match(
    read('native/vst3/service.mjs'),
    /detailedTimings: this\.#detailedTimings/,
    'the service must forward the opt-in to session clients',
  );
  assert.match(
    read('native/vst3/client.mjs'),
    /message\.detailedTimings = true/,
    'the client must send the per-request opt-in field (helper defaults absent = disabled)',
  );
  assert.match(
    read('native/vst3/client.mjs'),
    /APEX_VST3_DETAILED_TIMINGS: this\.#detailedTimings \? '1' : '0'/,
    'the client must set the helper spawn env explicitly in both directions',
  );
  const host = read('native/vst3/host.cpp');
  assert.match(
    host,
    /measureCycleReadOverheadIfEnabled\(detailedTimingsEnabled, 1000\)/,
    'helper startup must use the gated calibration, not the unconditional benchmark',
  );
  assert.match(
    host,
    /detailedTimingsOptedIn\(std::getenv\("APEX_VST3_DETAILED_TIMINGS"\)\)/,
    'helper startup must read the explicit spawn opt-in',
  );
  assert.ok(
    !/g_apexCycleReadOverheadNs = measureCycleReadOverheadNs\(1000\)/.test(host),
    'the unconditional startup benchmark must not remain in host main()',
  );
  // Input-path decomposition: first-character-CONSUMED stamps in the helper
  // byte loop are gated on the same spawn opt-in, and the parent write-call
  // / callback measurements are gated on the client opt-in. The five-run
  // gate (no opt-in anywhere) therefore takes no new stamps and reports
  // nulls, while the nightly diagnostic records the split.
  assert.match(
    host,
    /detailedTimingsEnabled && !firstCharConsumedMonoMs\.has_value\(\)/,
    'first-character stamps must be gated on the detailed opt-in',
  );
  assert.match(
    host,
    /helperFirstCharConsumedAtEpochMs[\s\S]*helperLineAssemblyMs/,
    'the process reply must carry the first-character and assembly fields',
  );
  const client = read('native/vst3/client.mjs');
  assert.match(
    client,
    /stamp\.parentWriteCallMs = stamp\.writeReturnedAtMs - writtenAtMs/,
    'parent write-call duration must derive from one monotonic clock',
  );
  assert.match(
    client,
    /stamp\.writeCallbackDispatchedAtMs = performance\.now\(\)/,
    'write-callback dispatch must be stamped only in the callback',
  );
  assert.match(
    client,
    /writeCallbackBeforeFirstChar/,
    'callback ordering vs first-character consumption must be recorded, never clamped',
  );
  // Write-return semantics (corrected from PR #320): the raw stdin.write()
  // boolean is recorded verbatim as writeCanContinue - true = buffer below
  // the high-water mark (may continue writing), false = backpressure. It
  // proves nothing about delivery or buffering of the chunk.
  assert.match(
    client,
    /stamp\.writeCanContinue = writeCanContinue/,
    'the raw write() return must be recorded verbatim under its corrected name',
  );
  assert.doesNotMatch(
    client,
    /writeReturnedBuffered/,
    'the incorrect buffered interpretation of the write() return must not remain',
  );
  // Callback-ordering availability: dispatch is stamped only while the
  // request is still in flight, so a response handled first leaves the
  // callback fields null (not observed) and a late dispatch cannot mutate
  // the settled record. The audio request never awaits the callback.
  assert.match(
    client,
    /this\.#pending === pending/,
    'late write callbacks must not stamp a settled record',
  );
});

test('no repetition is retried: the diagnostic never lowers or repeats a run count', () => {
  const diagnosticSteps = job.steps.filter(
    (s) => String(s.run || '').includes('test:native-monitoring-packaged'),
  );
  assert.equal(diagnosticSteps.length, 2, 'exactly one gate invocation and one diagnostic invocation');
  for (const s of diagnosticSteps) {
    assert.ok(!/--retr/i.test(String(s.run)), 'no retry flag may be passed');
    assert.ok(
      !/reroll|re-run|reattempt/i.test(String(s.run)),
      'no repetition may be re-rolled or counted twice',
    );
  }
  const counts = diagnosticSteps.map((s) => Number(s.env.APEX_NATIVE_MONITORING_RUNS));
  assert.deepEqual([...new Set(counts)].sort((a, b) => a - b), [5, 60]);
});

test('the gate and the diagnostic write to different evidence directories', () => {
  const gateDir = gate.env.APEX_NATIVE_MONITORING_EVIDENCE_DIR;
  const diagnosticDir = diagnostic.env.APEX_NATIVE_MONITORING_EVIDENCE_DIR;
  assert.ok(gateDir, 'the gate must name its evidence directory explicitly');
  assert.ok(diagnosticDir, 'the diagnostic must name its evidence directory explicitly');
  assert.notEqual(gateDir, diagnosticDir, 'the diagnostic must not overwrite the gate evidence');
  for (const dir of [gateDir, diagnosticDir]) {
    assert.ok(
      dir.startsWith('${{ github.workspace }}/'),
      `an absolute workspace path is required so the upload step can find it, got ${dir}`,
    );
  }
});

test('both evidence directories are uploaded, and the diagnostic upload happens after it runs', () => {
  for (const upload of [gateUpload, diagnosticUpload]) {
    assert.equal(
      String(upload.if).includes('always()'),
      true,
      `${upload.name} must upload even when a gate failed`,
    );
  }
  assert.equal(
    diagnosticUpload.with.path,
    'build/native-diagnostic-evidence',
    'the diagnostic upload must read the diagnostic directory',
  );
  assert.ok(
    indexOf(diagnosticUpload) > indexOf(diagnostic),
    'uploading before the diagnostic runs would leave its evidence on the runner',
  );
  assert.ok(
    indexOf(diagnostic) > indexOf(gate),
    'the diagnostic runs after the gate has already recorded its verdict',
  );
});

test('the diagnostic never converts a failed gate into a pass', () => {
  // A job's conclusion reflects every step that ran without continue-on-error, so
  // the gate alone can fail the job and the diagnostic cannot undo that. Assert the
  // mechanism directly: no later step may reset, ignore or overwrite the gate.
  const after = job.steps.slice(indexOf(gate) + 1);
  for (const s of after) {
    const run = String(s.run || '');
    assert.ok(
      !/GITHUB_STEP_SUMMARY=|::set-output|exit 0\s*#/.test(run),
      `${s.name} must not rewrite the job verdict`,
    );
    if (s.name && String(s.name).includes('Cold-start')) {
      assert.equal(s['continue-on-error'], true);
    }
  }
  assert.equal(
    byId['native-coexistence-gate']['continue-on-error'] ?? false,
    false,
    'the gating step keeps the authority to fail the job',
  );
});

test('the diagnostic reports its real result, not the outcome continue-on-error forces', () => {
  // With continue-on-error, GitHub reports the step outcome as 'success' whether or
  // not the command succeeded. A run that failed 8 of 60 repetitions printed
  // 'success' for the diagnostic because the verdict step read `.outcome`. The step
  // has to publish the real result separately and the verdict step has to use it.
  assert.match(
    String(diagnostic.run),
    /GITHUB_OUTPUT/,
    'the diagnostic must publish its own result, because its outcome is forced to success',
  );
  assert.match(String(diagnostic.run), /result=PASS/);
  assert.match(String(diagnostic.run), /result=FAIL/);
  assert.match(
    String(diagnostic.run),
    /exit "\$status"/,
    'the real exit status must still propagate, so continue-on-error is what absorbs it',
  );
  assert.equal(diagnostic.shell, 'bash', 'the wrapper is bash, not the platform default shell');
  assert.match(
    String(diagnostic.run),
    /::error title=/,
    'a failure must publish its own reason: the job log is not readable from here and '
    + 'continue-on-error keeps the failure out of the job verdict',
  );
  const env = diagnosticVerdict.env || {};
  assert.ok(
    String(env.DIAGNOSTIC_RESULT || '').includes('native-diagnostic.outputs.result'),
    'the verdict step must read the published result, not only the outcome',
  );
  assert.match(
    String(diagnosticVerdict.run),
    /DIAGNOSTIC_RESULT/,
    'and must print it',
  );
});

test('both verdicts are recorded, and separately', () => {
  assert.ok(gateVerdict, 'the gating verdict is recorded');
  assert.ok(diagnosticVerdict, 'the diagnostic verdict is recorded separately');
  assert.equal(
    String(gateVerdict.if).includes('!cancelled()'),
    true,
    'the gating verdict must still be recorded when the gate itself failed',
  );
  const env = diagnosticVerdict.env || {};
  assert.ok(
    String(env.GATE_OUTCOME || '').includes('native-coexistence-gate.outcome'),
    'the diagnostic verdict step must report the gate outcome, not only its own',
  );
  assert.ok(
    String(env.DIAGNOSTIC_OUTCOME || '').includes('native-diagnostic.outcome'),
    'the diagnostic outcome is reported as its own value',
  );
  assert.ok(
    String(diagnosticVerdict.run).includes('never gates'),
    'the step states plainly that the diagnostic does not gate',
  );
});

test('the workflow is triggered nightly and by manual dispatch, in addition to pull requests and pushes', () => {
  assert.ok(triggers, 'the workflow must declare triggers');
  assert.ok(
    triggers.pull_request,
    'pull requests still trigger the workflow (the five-run gate runs on every PR)',
  );
  assert.ok(triggers.push, 'pushes still trigger the workflow');
  assert.ok(
    Array.isArray(triggers.schedule),
    'a schedule trigger must exist for the nightly diagnostic',
  );
  const crons = triggers.schedule.map((entry) => entry.cron);
  assert.ok(
    crons.includes('0 2 * * *'),
    `the nightly diagnostic must be scheduled daily at 02:00 UTC, got ${JSON.stringify(crons)}`,
  );
  assert.ok(
    'workflow_dispatch' in triggers,
    'manual workflow_dispatch execution must be available for the diagnostic',
  );
});

test('pull-request and push events run the five-run gate but skip the sixty-run diagnostic', () => {
  for (const name of ['pull request, prerequisites succeeded', 'push, prerequisites succeeded']) {
    assert.equal(
      runsWhen(gate.if, scenarios[name]),
      true,
      `${name} must still run the gating five-run acceptance`,
    );
    assert.equal(
      runsWhen(diagnostic.if, scenarios[name]),
      false,
      `${name} must skip the sixty-run diagnostic: ordinary PR validation no longer pays for it`,
    );
    assert.equal(
      runsWhen(diagnosticUpload.if, scenarios[name]),
      false,
      `${name} must not upload diagnostic evidence that was never produced`,
    );
    assert.equal(
      runsWhen(diagnosticVerdict.if, scenarios[name]),
      false,
      `${name} must not record a diagnostic verdict for a diagnostic that did not run`,
    );
  }
  assert.equal(
    gate.env.APEX_NATIVE_MONITORING_RUNS,
    '5',
    'the gate that remains on every PR stays at five repetitions',
  );
});

test('scheduled and manual events run the sixty-run diagnostic', () => {
  for (const name of ['gate passed, everything ran', 'manual dispatch, prerequisites succeeded']) {
    assert.equal(
      runsWhen(diagnostic.if, scenarios[name]),
      true,
      `${name} must run the diagnostic`,
    );
    assert.equal(
      runsWhen(diagnosticUpload.if, scenarios[name]),
      true,
      `${name} must upload the diagnostic evidence afterwards`,
    );
  }
  // Pin the mechanism in words as well as by evaluation: the event whitelist.
  assert.match(String(diagnostic.if), /github\.event_name == 'schedule'/);
  assert.match(String(diagnostic.if), /github\.event_name == 'workflow_dispatch'/);
});

test('a failed five-run gate does not suppress the scheduled or manual diagnostic', () => {
  assert.equal(
    runsWhen(diagnostic.if, scenarios['gate FAILED, prerequisites succeeded']),
    true,
    'on the nightly schedule a gate failure still leaves the diagnostic evidence to collect',
  );
  assert.equal(
    runsWhen(diagnostic.if, scenarios['manual dispatch, gate FAILED, prerequisites succeeded']),
    true,
    'on manual dispatch a gate failure still leaves the diagnostic evidence to collect',
  );
  // The proviso: without the packaged executable or the native helper there is
  // nothing to measure, even on schedule/manual events.
  for (const name of [
    'packaging failed, so there is nothing to measure',
    'helper build failed, so there is nothing to measure',
  ]) {
    assert.equal(
      runsWhen(diagnostic.if, scenarios[name]),
      false,
      `${name} must skip the diagnostic even on schedule/manual events`,
    );
  }
});

test('diagnostic artifacts are still uploaded when the diagnostic itself fails', () => {
  for (const name of ['schedule, diagnostic FAILED', 'manual dispatch, diagnostic FAILED']) {
    assert.equal(
      runsWhen(diagnosticUpload.if, scenarios[name]),
      true,
      `${name}: the evidence upload must run despite the diagnostic failure`,
    );
    assert.equal(
      runsWhen(diagnosticVerdict.if, scenarios[name]),
      true,
      `${name}: the verdict must still be recorded despite the diagnostic failure`,
    );
  }
  assert.ok(
    String(diagnosticUpload.if).includes('always()'),
    'the upload opts out of the implicit success() condition so a failed diagnostic still uploads',
  );
  assert.ok(
    !/native-diagnostic\.outcome/.test(String(diagnosticUpload.if)),
    'the upload must not be conditioned on the diagnostic outcome (continue-on-error forces it)',
  );
});
