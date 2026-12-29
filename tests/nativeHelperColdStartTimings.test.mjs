// Deterministic coverage for the native helper cold-start forensics that a
// real-time deadline miss is diagnosed from. No plug-in binary and no Electron:
// a stand-in helper speaks the real framed protocol over a stub child process,
// with delays injected at chosen stages, so the attribution is what is under test.
//
// Why this exists: the packaged Windows acceptance fails intermittently with
// "Native effect missed its real-time processing deadline" inside the first few
// blocks of playback. The worklet fails closed when a 1024-frame block fills
// while the previous block's result is still outstanding, so the real budget is
// one block period (21.33 ms at 48 kHz). Diagnosing that needs the budget split
// across helper start-up, serial-queue wait, request serialization, the helper
// round trip and frame parsing - and those spans must not be confusable with
// each other. Each test below injects a delay in exactly one place and asserts
// that only the corresponding span reports it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { NativeVst3Client, setNativeHelperSpawnForTests } from '../native/vst3/client.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function frame(json, pcm = Buffer.alloc(0)) {
  const body = Buffer.from(JSON.stringify(json), 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32LE(body.length, 0);
  header.writeUInt32LE(pcm.length, 4);
  return Buffer.concat([header, body, pcm]);
}

/**
 * A helper double whose handler may be async, so a delay can be injected at a
 * chosen stage. Like the real helper it answers on the dedicated protocol pipe
 * (the fourth stdio entry); stdout and stderr carry diagnostics only.
 */
function fakeHelper(handler, { stdinHighWaterMark } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  // Optional writable high-water mark so a test can force the raw
  // stdin.write() return value: 1 makes write() return false
  // (backpressure); a huge value guarantees true (may continue).
  child.stdin = new PassThrough(stdinHighWaterMark === undefined
    ? undefined : { highWaterMark: stdinHighWaterMark });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.protocol = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, child.protocol];
  child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', 0, null)); };
  child.stdin.on('finish', () => setImmediate(() => child.emit('close', 0, null)));
  let buffered = '';
  child.stdin.on('data', chunk => {
    buffered += chunk.toString('utf8');
    let index;
    while ((index = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      void Promise.resolve(handler(request)).then(response => {
        if (response === undefined) return;
        if (response instanceof Error) child.protocol.write(frame({ ok: false, error: response.message }));
        else child.protocol.write(frame({ ok: true, ...response }));
      });
    }
  });
  return child;
}

const openResponse = { plugin: { name: 'Fixture', classId: 'abcd', latencySamples: 0, parameters: [], controllerAvailable: false } };

test('helper start-up spans are stamped in order and report an injected cold load', async () => {
  // The plug-in load is the stage most often blamed for a cold-start miss, so it
  // has to be separately visible from process spawn and protocol bind.
  const coldMs = 120;
  let opened = false;
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') {
      if (!opened) { opened = true; await sleep(coldMs); }
      return openResponse;
    }
    return { frames: request.frames };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, mode: 'realtime', kind: 'effect' });
    const t = client.lifecycleTimings();
    assert.equal(client.pid, 4242, 'the helper pid must be recorded so a cold test cannot reuse a warm helper');
    for (const key of ['constructedAtMs', 'spawnedAtMs', 'protocolBoundAtMs', 'firstRequestWrittenAtMs',
      'firstResponseAtMs', 'openCompletedAtMs']) {
      assert.equal(typeof t[key], 'number', `${key} must be stamped`);
    }
    assert.ok(t.constructedAtMs <= t.spawnedAtMs, 'construction precedes spawn');
    assert.ok(t.spawnedAtMs <= t.protocolBoundAtMs, 'spawn precedes protocol bind');
    assert.ok(t.protocolBoundAtMs <= t.firstRequestWrittenAtMs, 'protocol bind precedes the first request');
    assert.ok(t.firstRequestWrittenAtMs <= t.firstResponseAtMs, 'the first request precedes its response');
    // The whole injected delay lands in the plug-in load, which is the first
    // request's round trip - not in spawn and not in the queue.
    assert.ok(t.firstRequestRoundTripMs >= coldMs - 5,
      `the injected ${coldMs} ms cold load must show in firstRequestRoundTripMs, got ${t.firstRequestRoundTripMs}`);
    assert.ok(t.constructedToOpenCompletedMs >= coldMs - 5,
      `total start-up must include the cold load, got ${t.constructedToOpenCompletedMs}`);
    assert.ok(t.spawnToProtocolBoundMs < coldMs,
      `process spawn/protocol bind must not absorb the plug-in load, got ${t.spawnToProtocolBoundMs}`);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('a slow first block is attributed to the helper round trip, not to queueing', async () => {
  // This is the discriminating measurement: a cold first block and a block stuck
  // behind another request look identical in a total, and only the split tells
  // them apart.
  const slowMs = 100;
  let processed = 0;
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') return openResponse;
    processed++;
    if (processed === 1) await sleep(slowMs);
    return { frames: request.frames };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const block = new Float32Array(2048);
    const cold = {};
    await client.processAudio(1024, block, [], 120, cold);
    const warm = {};
    await client.processAudio(1024, block, [], 120, warm);

    assert.ok(cold.helperRoundTripMs >= slowMs - 5,
      `the cold block's helper round trip must show the injected ${slowMs} ms, got ${cold.helperRoundTripMs}`);
    assert.ok(cold.queueWaitMs < slowMs / 2,
      `a lone request must not be reported as queue wait, got ${cold.queueWaitMs}`);
    assert.ok(warm.helperRoundTripMs < cold.helperRoundTripMs,
      `the warm block must be measurably faster (${warm.helperRoundTripMs} vs ${cold.helperRoundTripMs})`);
    assert.equal(cold.command, 'process', 'the span must name the command it measured');
    assert.ok(cold.requestBytes > 0, 'the serialized request size must be recorded');
    assert.ok(typeof cold.serializeMs === 'number', 'serialization cost must be recorded');
    assert.ok(typeof cold.frameParseMs === 'number', 'response frame parse cost must be recorded');
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('a block queued behind another request reports queue wait, not helper time', async () => {
  // The helper channel is strictly serial, so a parameter poll in flight when an
  // audio block arrives delays that block by the poll's whole duration. That has
  // to be visible as queue wait, otherwise a serialization problem reads as a
  // slow plug-in.
  const blockerMs = 120;
  let processed = 0;
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') return openResponse;
    processed++;
    if (processed === 1) await sleep(blockerMs);
    return { frames: request.frames };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const block = new Float32Array(2048);
    const first = {};
    const second = {};
    const blocker = client.processAudio(1024, block, [], 120, first);
    // Issued while the first is still in flight, so it must wait for the channel.
    const queued = client.processAudio(1024, block, [], 120, second);
    await Promise.all([blocker, queued]);

    assert.ok(second.queueWaitMs >= blockerMs - 10,
      `the queued block must report waiting for the channel, got ${second.queueWaitMs}`);
    assert.ok(second.helperRoundTripMs < blockerMs / 2,
      `the queued block's own helper time must exclude the blocker, got ${second.helperRoundTripMs}`);
    assert.ok(first.queueWaitMs < second.queueWaitMs,
      `the first request must not report the second's wait (${first.queueWaitMs} vs ${second.queueWaitMs})`);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('a helper that never answers is reported as a timeout, not as a slow block', async () => {
  // A cold helper that hangs must surface as a failure with the start-up stamps
  // intact, so a timeout is distinguishable from a merely slow block. The helper
  // answers nothing at all here, so no response stamp may exist anywhere.
  setNativeHelperSpawnForTests(() => fakeHelper(async () => {
    await sleep(10000);
    return { frames: 1024 };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 150 });
  try {
    const timings = {};
    await assert.rejects(client.processAudio(1024, new Float32Array(2048), [], 120, timings), /timed out/);
    assert.equal(typeof timings.writeAtMs, 'number', 'the request must have reached the helper');
    assert.equal(timings.responseAtMs, null, 'a timed-out request must not report a response');
    assert.equal(timings.helperRoundTripMs, null, 'a timed-out request must not report a round trip');
    assert.ok(timings.queueWaitMs >= 0, 'queue wait is still measured for a timed-out request');
    const t = client.lifecycleTimings();
    assert.equal(t.firstResponseAtMs, null, 'no response ever arrived');
    assert.equal(typeof t.firstRequestWrittenAtMs, 'number', 'the request was written before the timeout');
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('helper-reported spans are attributed separately from the main-process round trip', async () => {
  // A slow block blamed on "the helper" is not actionable. The helper reports its
  // own spans, so the round trip splits into pipe/scheduling, decode and the
  // plug-in's own process() - the distinction between an OS descheduling the helper
  // and a plug-in that is genuinely slow.
  const decodeMs = 1.5;
  // Injected stage durations. The helper below MEASURES what it actually spent in
  // each stage instead of echoing these constants back.
  const prepareMs = 20;
  const callbackMs = 35;
  const collectMs = 5;
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') return openResponse;
    const readAt = Date.now();
    // The fixture used to report the injected constant as its own instance
    // duration. That made the containment assertion below compare a fabricated
    // number with a genuinely measured one, which is not an invariant at all - it
    // held only while the injected sleep happened to dominate every other overhead
    // in the same direction. CI run 45204030419 caught it. Measuring for real makes
    // the containment causal: this window is strictly inside the client's round trip.
    const startedAtMs = performance.now();
    await sleep(prepareMs);
    const preparedAtMs = performance.now();
    await sleep(callbackMs);
    const callbackEndAtMs = performance.now();
    await sleep(collectMs);
    const endedAtMs = performance.now();
    return { frames: request.frames,
      helperRequestLineReadAtMs: readAt,
      helperDecodeMs: decodeMs,
      helperInstanceProcessMs: endedAtMs - startedAtMs,
      helperHostPrepareMs: preparedAtMs - startedAtMs,
      helperPluginCallbackMs: callbackEndAtMs - preparedAtMs,
      helperHostCollectMs: endedAtMs - callbackEndAtMs,
      helperProcessFrames: request.frames,
      helperProcessIsFlush: false,
      helperRepliedAtMs: Date.now() };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    // Every failure message below carries the raw stamps, so a recurrence says
    // which side of the comparison moved instead of only that it failed.
    const evidence = () => ` [helperInstanceProcessMs=${timings.helperInstanceProcessMs}`
      + ` helperRoundTripMs=${timings.helperRoundTripMs}`
      + ` writeAtMs=${timings.writeAtMs} responseAtMs=${timings.responseAtMs}`
      + ` helperRequestLineReadAtMs=${timings.helperRequestLineReadAtMs}`
      + ` helperRepliedAtMs=${timings.helperRepliedAtMs}]`;
    assert.equal(timings.helperDecodeMs, decodeMs, 'the decode span is reported verbatim');
    // The host/plug-in boundary. These are the fields that stop host cost being
    // read as plug-in execution. Each span must show at least its injected stage,
    // and the three must be distinguishable from one another.
    assert.ok(timings.helperHostPrepareMs >= prepareMs - 1,
      `host preparation is reported separately${evidence()}`);
    assert.ok(timings.helperPluginCallbackMs >= callbackMs - 1,
      `the plug-in callback is reported separately${evidence()}`);
    assert.ok(timings.helperHostCollectMs >= collectMs - 1,
      `host output collection is reported separately${evidence()}`);
    assert.ok(timings.helperPluginCallbackMs > timings.helperHostPrepareMs
      && timings.helperHostPrepareMs > timings.helperHostCollectMs,
      `the three spans stay distinguishable${evidence()}`);
    assert.equal(timings.helperProcessFrames, 1024, 'the processed frame count is carried through');
    assert.equal(timings.helperProcessIsFlush, false, 'an ordinary block is not flagged as a flush');
    assert.equal(timings.helperPluginProcessMs, undefined,
      'the retired coarse field is gone: it read as plug-in time but was host plus plug-in');
    assert.equal(typeof timings.pipeAndScheduleMs, 'number',
      'pipe plus scheduling is derived from two comparable wall clocks');
    // This is the assertion that catches a cross-process clock mismatch: mixing a
    // wall clock with a monotonic one yields an epoch-sized number, not a duration.
    assert.ok(Math.abs(timings.pipeAndScheduleMs) < 5000,
      `pipe plus scheduling must be a duration, not an epoch stamp; got ${timings.pipeAndScheduleMs}`);
    assert.equal(typeof timings.helperRequestLineReadAtMs, 'number');
    // The helper's own work must account for the bulk of the round trip, which is
    // exactly the attribution that was missing before.
    assert.ok(timings.helperRoundTripMs >= prepareMs + callbackMs + collectMs - 5,
      `the round trip must include the helper's instance time${evidence()}`);
    // Now a real invariant rather than a coincidence: the helper measures its own
    // window, which begins after the client writes and ends before the client reads
    // the response, so it is strictly contained. Both sides share one clock here.
    assert.ok(timings.helperInstanceProcessMs <= timings.helperRoundTripMs,
      `the instance total cannot exceed the round trip that contains it${evidence()}`);
    // The three sub-spans partition the total; they are never added to it.
    const subSpans = timings.helperHostPrepareMs + timings.helperPluginCallbackMs
      + timings.helperHostCollectMs;
    assert.equal(subSpans, timings.helperInstanceProcessMs,
      `prepare + callback + collect equals the instance total${evidence()}`);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('a helper that reports no spans leaves them null instead of inventing them', async () => {
  // An older or stub helper answers without the timing fields. Absence must stay
  // visibly absent - a fabricated zero would read as "the plug-in was instant".
  setNativeHelperSpawnForTests(() => fakeHelper(request => (
    request.command === 'open' ? openResponse : { frames: request.frames })));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    assert.equal(timings.helperInstanceProcessMs, null);
    assert.equal(timings.helperHostPrepareMs, null);
    assert.equal(timings.helperPluginCallbackMs, null);
    assert.equal(timings.helperHostCollectMs, null);
    assert.equal(timings.helperProcessFrames, null);
    assert.equal(timings.helperProcessIsFlush, null);
    assert.equal(timings.helperDecodeMs, null);
    // The substage/cycle instrumentation is additive: a helper that predates it
    // leaves every new field null too - null is "not measured", and a zero
    // would falsely read as "the stage was free".
    assert.equal(timings.helperCycleSupported, null);
    assert.equal(timings.helperDetailedTimingsEnabled, null,
      'an older helper never reporting the flag leaves it null, not false');
    assert.equal(timings.helperInstanceProcessCycles, null);
    assert.equal(timings.helperStageRequestPrepMs, null);
    assert.equal(timings.helperStageRequestPrepCpuMs, null);
    assert.equal(timings.helperStageRequestPrepCycles, null);
    assert.equal(timings.helperStageDecodeMs, null);
    assert.equal(timings.helperStageDecodeCycles, null);
    assert.equal(timings.helperStageContextCopyCpuMs, null);
    assert.equal(timings.helperPrepareStageSumMs, null);
    assert.equal(timings.helperCycleReadOverheadNs, null);
    assert.equal(timings.pipeAndScheduleMs, null);
    assert.equal(typeof timings.helperRoundTripMs, 'number', 'the main-process span is still measured');
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('omitting the timings argument leaves the protocol path unchanged', async () => {
  // The instrumentation is additive: production callers that pass no timings
  // object must get exactly the behaviour they had before.
  setNativeHelperSpawnForTests(() => fakeHelper(request => (
    request.command === 'open' ? openResponse : { frames: request.frames })));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    const opened = await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    assert.equal(opened.plugin.name, 'Fixture');
    const result = await client.processAudio(1024, new Float32Array(2048), [], 120);
    assert.equal(result.frames, 1024);
    assert.equal(typeof client.lifecycleTimings().openCompletedAtMs, 'number',
      'lifecycle stamps are collected regardless, they cost nothing per block');
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('substage and cycle fields pass through verbatim, never converted', async () => {
  // The client must copy the helper's substage and raw-cycle fields exactly.
  // Cycles in particular are counts: 123456789 must come back as 123456789,
  // not as a millisecond figure derived from it by any assumed frequency.
  setNativeHelperSpawnForTests(() => fakeHelper(request => {
    if (request.command === 'open') return openResponse;
    return { frames: request.frames,
      helperInstanceProcessMs: 10, helperHostPrepareMs: 6,
      helperPluginCallbackMs: 3, helperHostCollectMs: 1,
      helperProcessFrames: request.frames, helperProcessIsFlush: false,
      helperCycleSupported: true, helperDetailedTimingsEnabled: true,
      helperInstanceProcessCycles: 48151623, helperHostPrepareCycles: 23456789,
      helperPluginCallbackCycles: 1000000, helperHostCollectCycles: 7654321,
      helperStageRequestPrepMs: 0.4, helperStageDecodeMs: 2.5, helperStagePendingParamsMs: 0.1,
      helperStageApplyParamsMs: 0.2, helperStageContractChecksMs: 0.3,
      helperStageClearOutputsMs: 1.4, helperStageContextCopyMs: 1.5,
      helperStageRequestPrepCpuMs: 0.35, helperStageDecodeCpuMs: 2.25, helperStagePendingParamsCpuMs: 0.05,
      helperStageApplyParamsCpuMs: 0.15, helperStageContractChecksCpuMs: 0.25,
      helperStageClearOutputsCpuMs: 1.1, helperStageContextCopyCpuMs: 1.2,
      helperStageRequestPrepCycles: 777, helperStageDecodeCycles: 123456789, helperStagePendingParamsCycles: 111,
      helperStageApplyParamsCycles: 222, helperStageContractChecksCycles: 333,
      helperStageClearOutputsCycles: 444, helperStageContextCopyCycles: 555,
      helperPrepareStageSumMs: 5.7, helperCycleReadOverheadNs: 250,
      helperRepliedAtMs: Date.now() };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    assert.equal(timings.helperCycleSupported, true);
    assert.equal(timings.helperDetailedTimingsEnabled, true,
      'the per-block opt-in proof passes through verbatim');
    assert.equal(timings.helperStageRequestPrepMs, 0.4,
      'request preparation is reported separately from decode');
    assert.equal(timings.helperStageRequestPrepCpuMs, 0.35);
    assert.equal(timings.helperStageRequestPrepCycles, 777);
    assert.equal(timings.helperInstanceProcessCycles, 48151623);
    assert.equal(timings.helperHostPrepareCycles, 23456789);
    assert.equal(timings.helperStageDecodeMs, 2.5);
    assert.equal(timings.helperStageDecodeCpuMs, 2.25);
    assert.equal(timings.helperStageDecodeCycles, 123456789,
      'raw cycles pass through as counts, never converted to milliseconds');
    assert.equal(timings.helperStageContextCopyCycles, 555);
    assert.equal(timings.helperPrepareStageSumMs, 5.7);
    assert.equal(timings.helperCycleReadOverheadNs, 250);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('detailed timings are per-request opt-in: sent only by an enabled client', async () => {
  // Ordinary processing must never pay for substage/cycle measurement: a
  // default client's process requests carry no detailedTimings field at all
  // (absent = disabled, the backward-compatible helper default). Only a
  // client explicitly constructed with detailedTimings:true sends it.
  const seen = [];
  setNativeHelperSpawnForTests(() => fakeHelper(request => {
    seen.push(request);
    return request.command === 'open' ? openResponse : { frames: request.frames };
  }));
  const ordinary = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  const enabled = new NativeVst3Client('/fake/apex-vst3-host.exe',
    { timeoutMs: 5000, detailedTimings: true });
  try {
    await ordinary.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    await enabled.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    await ordinary.processAudio(1024, new Float32Array(2048), [], 120, {});
    await enabled.processAudio(1024, new Float32Array(2048), [], 120, {});
    await ordinary.process(1024, [], [], 120);
    await enabled.process(1024, [], [], 120);
    const processRequests = seen.filter(r => r.command === 'process');
    assert.equal(processRequests.length, 4);
    for (const request of processRequests.slice(0, 1).concat(processRequests[2])) {
      assert.ok(!('detailedTimings' in request),
        'an ordinary client must omit the opt-in field entirely');
    }
    for (const request of [processRequests[1], processRequests[3]]) {
      assert.equal(request.detailedTimings, true,
        'an explicitly enabled client must send the opt-in on audio and event paths');
    }
  } finally {
    await ordinary.dispose();
    await enabled.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('helper spawn env sets the detailed-timings opt-in explicitly, never ambient', async () => {
  // The helper gates its STARTUP cycle calibration on this spawn env var, so
  // it must be derived from the client's own opt-in flag - '1' or '0' -
  // overriding whatever this process inherited. Ambient leakage in either
  // direction would either tax ordinary helper startups with 1,001 cycle
  // reads or silently disable a diagnostic session's calibration.
  const spawnEnvs = [];
  setNativeHelperSpawnForTests((command, args, options) => {
    spawnEnvs.push(options?.env?.APEX_VST3_DETAILED_TIMINGS);
    return fakeHelper(request => (request.command === 'open' ? openResponse
      : { frames: request.frames, helperDetailedTimingsEnabled: request.detailedTimings === true }));
  });
  const ambientBefore = process.env.APEX_VST3_DETAILED_TIMINGS;
  process.env.APEX_VST3_DETAILED_TIMINGS = '1';  // ambient ON must not enable an ordinary client
  const ordinary = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  process.env.APEX_VST3_DETAILED_TIMINGS = '0';  // ambient OFF must not disable an enabled client
  const enabled = new NativeVst3Client('/fake/apex-vst3-host.exe',
    { timeoutMs: 5000, detailedTimings: true });
  try {
    assert.deepEqual(spawnEnvs, ['0', '1'],
      'spawn env must carry the client flag explicitly in both directions');
    await ordinary.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    await enabled.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const ordinaryTimings = {};
    const enabledTimings = {};
    await ordinary.processAudio(1024, new Float32Array(2048), [], 120, ordinaryTimings);
    await enabled.processAudio(1024, new Float32Array(2048), [], 120, enabledTimings);
    assert.equal(ordinaryTimings.helperDetailedTimingsEnabled, false,
      'ordinary blocks report detailed instrumentation disabled, not null');
    assert.equal(enabledTimings.helperDetailedTimingsEnabled, true,
      'diagnostic blocks report detailed instrumentation enabled');
  } finally {
    await ordinary.dispose();
    await enabled.dispose();
    setNativeHelperSpawnForTests(null);
    if (ambientBefore === undefined) delete process.env.APEX_VST3_DETAILED_TIMINGS;
    else process.env.APEX_VST3_DETAILED_TIMINGS = ambientBefore;
  }
});

test('input-path decomposition attributes long pre-character and long assembly time separately', async () => {
  // The stub plays the helper: it reports first-character-CONSUMED and
  // line-complete stamps (epoch, this process) plus monotonic assembly.
  // The response is delayed so the parent write callback has certainly
  // dispatched before derivation runs. Two shapes must land on different
  // legs: a long wait before first-character consumption vs a long
  // assembly after it - conflating them is the defect this instrumentation
  // exists to remove.
  let mode = 'long-pre-character';
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') return openResponse;
    await sleep(50);
    const now = Date.now();
    const firstChar = mode === 'long-pre-character' ? now + 4000 : now + 2;
    return { frames: request.frames,
      helperRequestLineReadAtMs: firstChar + 9.5,
      helperFirstCharConsumedAtEpochMs: firstChar,
      helperLineAssemblyMs: 9.5,
      helperRepliedAtMs: Date.now() };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe',
    { timeoutMs: 5000, detailedTimings: true });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    // Parent-side write measurements exist only in enabled mode.
    assert.equal(typeof timings.parentWriteCallMs, 'number');
    assert.ok(timings.parentWriteCallMs >= 0,
      'write-call duration is measured on one monotonic clock, never negative');
    assert.equal(typeof timings.writeCanContinue, 'boolean',
      'the raw stdin.write() return is recorded verbatim as writeCanContinue');
    assert.equal(typeof timings.writeCallbackDispatchedAtMs, 'number',
      'async write-callback dispatch is stamped');
    // Long pre-character: the wait lands on write-to-first-character, the
    // 9.5 ms assembly stays on its own leg, and together they account for
    // the unchanged pipeAndScheduleMs total (epoch tolerance).
    assert.ok(timings.helperWriteToFirstCharMs > 3000,
      `long pre-character wait must attribute to write-to-first-character, got ${timings.helperWriteToFirstCharMs}`);
    assert.equal(timings.helperLineAssemblyMs, 9.5,
      'long assembly stays on the assembly leg, verbatim');
    const accounted = timings.helperWriteToFirstCharMs + timings.helperLineAssemblyMs;
    assert.ok(Math.abs(accounted - timings.pipeAndScheduleMs) < 500,
      `legs must approximately partition pipeAndScheduleMs (${accounted} vs ${timings.pipeAndScheduleMs})`);
    // Callback dispatched (during the stub delay) before the fabricated
    // first-character consumption: valid ordering, positive interval.
    assert.equal(timings.writeCallbackBeforeFirstChar, true);
    assert.ok(timings.helperCallbackToFirstCharMs > 3000,
      'callback-to-first-character interval is recorded when ordering is valid');

    mode = 'long-assembly';
    const timings2 = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings2);
    assert.ok(timings2.helperWriteToFirstCharMs >= 0 && timings2.helperWriteToFirstCharMs < 2000,
      `short pre-character wait must not absorb the assembly time, got ${timings2.helperWriteToFirstCharMs}`);
    assert.equal(timings2.helperLineAssemblyMs, 9.5);
    assert.ok(timings2.helperRequestLineReadAtMs > timings2.helperFirstCharConsumedAtEpochMs,
      'complete-line stamp is ordered after first-character consumption');
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('write callback dispatched after first-character consumption leaves the interval null', async () => {
  // Node's write callback is asynchronous dispatch, not a pipe-flush
  // timestamp: when it fires after the helper consumed the first
  // character, no callback-to-first-character interval may be fabricated
  // (and never clamped to zero). The ordering is recorded as a boolean.
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') return openResponse;
    await sleep(50);
    const firstChar = Date.now() - 4000;  // consumed long before any callback could dispatch
    return { frames: request.frames,
      helperRequestLineReadAtMs: firstChar + 9.5,
      helperFirstCharConsumedAtEpochMs: firstChar,
      helperLineAssemblyMs: 9.5,
      helperRepliedAtMs: Date.now() };
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe',
    { timeoutMs: 5000, detailedTimings: true });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    assert.equal(timings.writeCallbackBeforeFirstChar, false,
      'callback-after-consumption ordering is recorded explicitly');
    assert.equal(timings.helperCallbackToFirstCharMs, null,
      'no negative or clamped-zero callback interval is fabricated');
    assert.equal(timings.helperWriteToFirstCharMs, null,
      'first-character before the pre-write stamp is invalid ordering, left null');
    assert.equal(timings.helperLineAssemblyMs, 9.5,
      'the monotonic assembly leg is unaffected by epoch ordering');
    assert.equal(timings.helperFirstCharConsumedAtEpochMs < timings.helperRequestLineReadAtMs, true);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('disabled clients produce null input-path fields and take no new write-path stamps', async () => {
  // Ordinary/five-run path: the real helper sends no first-character
  // fields unless detailedTimings was requested (emulated here), and the
  // client must not stamp write-call/callback measurements either. The
  // pre-existing pipeAndScheduleMs derivation is retained unchanged.
  setNativeHelperSpawnForTests(() => fakeHelper(async request => {
    if (request.command === 'open') return openResponse;
    await sleep(20);
    const response = { frames: request.frames, helperRequestLineReadAtMs: Date.now() };
    if (request.detailedTimings === true) {
      response.helperFirstCharConsumedAtEpochMs = Date.now();
      response.helperLineAssemblyMs = 1.25;
    }
    return response;
  }));
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe', { timeoutMs: 5000 });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    for (const field of ['helperFirstCharConsumedAtEpochMs', 'helperLineAssemblyMs',
      'helperWriteToFirstCharMs', 'parentWriteCallMs', 'writeReturnedAtMs',
      'writeCanContinue', 'writeCallbackDispatchedAtMs',
      'helperCallbackToFirstCharMs', 'writeCallbackBeforeFirstChar']) {
      assert.equal(timings[field], null, `${field} must stay null when detailed timings are off`);
    }
    assert.equal(typeof timings.pipeAndScheduleMs, 'number',
      'the pre-existing pipeAndScheduleMs derivation is unchanged');
    assert.equal(typeof timings.writeAtEpochMs, 'number',
      'the pre-existing pre-write stamp is retained unchanged');
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('stdin.write() returning false records writeCanContinue=false and derives no timestamp from it', async () => {
  // Node semantics: write() returns true while the internal buffer stays
  // below the high-water mark (caller may continue writing) and false on
  // backpressure (caller should wait for 'drain'). Neither value proves
  // delivery, flushing, or whether the chunk remains buffered. The stub
  // forces the false return at the write() boundary (a flowing
  // PassThrough can drain synchronously and report true despite a tiny
  // high-water mark; the false return is the interface under test, and
  // the chunk itself still reaches the helper). Every timestamp-derived
  // field must behave exactly as in the true case.
  setNativeHelperSpawnForTests(() => {
    const child = fakeHelper(async request => {
      if (request.command === 'open') return openResponse;
      await sleep(30);
      const firstChar = Date.now() - 5;
      return { frames: request.frames,
        helperRequestLineReadAtMs: firstChar + 9.5,
        helperFirstCharConsumedAtEpochMs: firstChar,
        helperLineAssemblyMs: 9.5,
        helperRepliedAtMs: Date.now() };
    });
    const writeThrough = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, callback) => { writeThrough(chunk, callback); return false; };
    return child;
  });
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe',
    { timeoutMs: 5000, detailedTimings: true });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    assert.equal(timings.writeCanContinue, false,
      'false (backpressure) is recorded verbatim, not interpreted as buffered or delivered');
    assert.equal(typeof timings.parentWriteCallMs, 'number',
      'parent write-call duration is still measured on the monotonic clock');
    assert.ok(timings.parentWriteCallMs >= 0);
    assert.equal(typeof timings.helperWriteToFirstCharMs, 'number',
      'write-to-first-character still derives from epoch stamps, never from the return value');
    assert.equal(timings.helperLineAssemblyMs, 9.5);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});

test('write callback not yet dispatched at response handling leaves callback fields null (not observed)', async () => {
  // Node's write callback fires asynchronously at dispatch. If the helper
  // response is handled first, the callback stamp, ordering bool and
  // interval must all stay null - meaning NOT OBSERVED, distinct from a
  // measured false - and a later dispatch must not mutate the settled
  // record. The audio request must never wait for the callback. The stub
  // withholds the callback until the test releases it, and uses a huge
  // high-water mark so the raw write() return is deterministically true.
  let heldCallback = null;
  setNativeHelperSpawnForTests(() => {
    const child = fakeHelper(async request => {
      if (request.command === 'open') return openResponse;
      await sleep(30);
      const firstChar = Date.now() - 5;
      return { frames: request.frames,
        helperRequestLineReadAtMs: firstChar + 9.5,
        helperFirstCharConsumedAtEpochMs: firstChar,
        helperLineAssemblyMs: 9.5,
        helperRepliedAtMs: Date.now() };
    }, { stdinHighWaterMark: 1 << 20 });
    const writeThrough = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, callback) => {
      heldCallback = callback;
      return writeThrough(chunk);
    };
    return child;
  });
  const client = new NativeVst3Client('/fake/apex-vst3-host.exe',
    { timeoutMs: 5000, detailedTimings: true });
  try {
    await client.open({ path: '/fake/plugin.vst3', classId: 'abcd' }, { sampleRate: 48000, kind: 'effect' });
    const timings = {};
    await client.processAudio(1024, new Float32Array(2048), [], 120, timings);
    assert.equal(timings.writeCanContinue, true,
      'raw write() return true (may continue writing) is recorded verbatim');
    assert.equal(typeof timings.helperWriteToFirstCharMs, 'number',
      'normal epoch derivation is unaffected by the withheld callback');
    assert.equal(timings.writeCallbackDispatchedAtMs, null,
      'callback not observed before response handling: dispatch stamp stays null');
    assert.equal(timings.writeCallbackBeforeFirstChar, null,
      'unobserved ordering is null, never an inferred true or false');
    assert.equal(timings.helperCallbackToFirstCharMs, null,
      'no callback interval is fabricated for an unobserved dispatch');
    assert.equal(typeof heldCallback, 'function',
      'the request resolved without waiting for the callback (dispatch still withheld)');
    heldCallback();
    await sleep(20);
    assert.equal(timings.writeCallbackDispatchedAtMs, null,
      'a late dispatch does not mutate the settled record');
    assert.equal(timings.writeCallbackBeforeFirstChar, null);
    assert.equal(timings.helperCallbackToFirstCharMs, null);
  } finally {
    await client.dispose();
    setNativeHelperSpawnForTests(null);
  }
});
