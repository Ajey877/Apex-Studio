import { expect, test, type Page } from '@playwright/test';

const APP_URL = 'http://localhost:3000';

/**
 * Phase 15 — Real-Chromium Web Audio acceptance suite for sample-accurate automation.
 *
 * Uses production `audioEngine` served by Vite (`AudioClockTransport`,
 * `AutomationScheduler`, real `AudioContext` / `OfflineAudioContext`, real
 * `AudioParam` scheduling, and a test-only `AudioWorklet` parallel PCM tap).
 * No production engine code, Web Audio implementation, or browser timing engine
 * is mocked or polyfilled.
 */

function reportCiNotice(title: string, details: unknown): void {
  if (!process.env.GITHUB_ACTIONS) return;
  const message = JSON.stringify(details)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
  process.stdout.write(`::notice title=${title}::${message}\n`);
}

async function setupAutomationTestPage(page: Page) {
  const runtimeErrors: string[] = [];
  page.on('pageerror', err => runtimeErrors.push(`pageerror: ${String(err)}`));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      runtimeErrors.push(`console.error: ${msg.text()}`);
    }
  });

  // Prevent the full React UI tree from asynchronously overwriting engine state
  // while the production audio engine runs under direct browser inspection.
  await page.route(APP_URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body></body></html>',
    }),
  );
  await page.goto(APP_URL);

  return {
    getErrors: () => runtimeErrors.slice(),
  };
}

const WORKLET_TAP_SOURCE = `
  class ApexPhase15Tap extends AudioWorkletProcessor {
    process(inputs, outputs) {
      const input = inputs[0] || [];
      const output = outputs[0] || [];
      for (const ch of output) ch.fill(0);
      const leftIn = input[0];
      const rightIn = input[1] || leftIn;
      const left = (leftIn && leftIn.length ? leftIn : new Float32Array(128)).slice();
      const right = (rightIn && rightIn.length ? rightIn : new Float32Array(128)).slice();
      this.port.postMessage(
        { frame: currentFrame, left: left.buffer, right: right.buffer },
        [left.buffer, right.buffer],
      );
      return true;
    }
  }
  registerProcessor('apex-phase15-tap', ApexPhase15Tap);
`;

test.describe('Phase 15 — Sample-Accurate Automation (Chromium Web Audio)', () => {
  test('1. sample-accurate live mixer_vol automation ramps smoothly within sixteenth steps and matches offline export', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await setupAutomationTestPage(page);

    const res = await page.evaluate(async workletCode => {
      // @ts-ignore — browser-side module served directly by Vite.
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-phase15-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      let capturing = false;
      let blocks: Array<{ frame: number; left: Float32Array; right: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({
          frame: ev.data.frame,
          left: new Float32Array(ev.data.left),
          right: new Float32Array(ev.data.right),
        });
      };
      e.masterAnalyser.connect(tap);
      tap.connect(ctx.destination);

      const assembleCaptured = () => {
        if (blocks.length === 0) return { startFrame: 0, left: new Float32Array(0), right: new Float32Array(0) };
        const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
        const startFrame = sorted[0].frame;
        const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
        const left = new Float32Array(Math.max(0, endFrame - startFrame));
        const right = new Float32Array(left.length);
        for (const b of sorted) {
          left.set(b.left, b.frame - startFrame);
          right.set(b.right, b.frame - startFrame);
        }
        return { startFrame, left, right };
      };

      const makeStereoDc = (seconds: number, amp: number) => {
        const len = Math.floor(seconds * sr);
        const buf = ctx.createBuffer(2, len, sr);
        for (let ch = 0; ch < 2; ch += 1) buf.getChannelData(ch).fill(amp);
        return buf;
      };

      const bpm = 120;
      const bars = 1;
      const barSec = (60 / bpm) * 4; // 2.0s
      const stepSec = barSec / 16; // 0.125s
      const dcAmp = 0.5;
      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];

      // Multi-segment curve: up-ramp [0..0.5 bar] (0.1 -> 0.8), down-ramp [0.5..1.0 bar] (0.8 -> 0.2)
      const curveValueAtSec = (tSec: number) => {
        const x = Math.max(0, Math.min(1, tSec / barSec));
        if (x <= 0.5) return 0.1 + ((0.8 - 0.1) * x) / 0.5;
        return 0.8 + ((0.2 - 0.8) * (x - 0.5)) / 0.5;
      };
      // mixerVolumeFromNormalized(y) = y * 1.25
      const expectedDcAtSec = (tSec: number) => dcAmp * curveValueAtSec(tSec) * 1.25;

      // Keep audio clip 2 bars (4.0s) so AudioClockTransport song-end lookahead (at 3.90s)
      // does not stop the carrier before bar 0 (2.0s) finishes; automation curve spans 1 bar (2.0s).
      const dcClip: any = {
        id: 'p15-dc-1',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        color: '#10b981',
        name: 'Continuous DC',
        audioBufferId: 'p15-dc-buf-1',
        fadeInBars: 0,
        fadeOutBars: 0,
      };
      const autoClip: any = {
        id: 'p15-auto-1',
        trackIndex: 1,
        startBar: 0,
        lengthBars: bars,
        type: 'automation',
        color: '#f59e0b',
        name: 'Mixer Vol Ramp',
        automationTarget: { type: 'mixer_vol', targetId: 1 },
        automationPoints: [
          { x: 0, y: 0.1 },
          { x: 0.5, y: 0.8 },
          { x: 1.0, y: 0.2 },
        ],
      };

      e.stop();
      e.setPlaylistLoop({ enabled: false, startBar: 0, endBar: 4 });
      e.setBpm(bpm);
      e.setMasterVolume(1);
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.sampleBuffers = new Map();
      e.setSampleBuffer('p15-dc-buf-1', makeStereoDc(4.5, dcAmp));

      blocks = [];
      capturing = true;
      const playFrame = Math.round(ctx.currentTime * sr);
      e.play([], [dcClip, autoClip], 'song', undefined, tracks);
      const originSec = e.transport.clockOrigin;
      const originFrame = Math.round(originSec * sr);
      const limiterStatus = e.getMasteringLimiterStatus();
      const limiterLatencyFrames = limiterStatus.active ? limiterStatus.latencySamples : 0;

      while (ctx.currentTime < originSec + barSec + 0.15) {
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      e.stop();

      const livePcm = assembleCaptured();
      const exported: AudioBuffer = await e.renderTimelineOffline(
        [],
        [dcClip, autoClip],
        tracks,
        bpm,
        bars,
        sr,
        true,
        'song',
        undefined,
        undefined,
        undefined,
        barSec,
        undefined,
        'master',
      );
      const exportL = exported.getChannelData(0);

      // Align live capture against transport clock origin (±4 ms refinement)
      const expectedOffset = originFrame - livePcm.startFrame + limiterLatencyFrames;
      const searchFrames = Math.round(0.004 * sr);
      const winStart = Math.round(0.05 * sr);
      const winEnd = Math.min(exportL.length - Math.round(0.05 * sr), livePcm.left.length - expectedOffset - searchFrames - 1);
      let bestOffset = expectedOffset;
      let bestErr = Infinity;
      for (let cand = expectedOffset - searchFrames; cand <= expectedOffset + searchFrames; cand += 1) {
        let sumSq = 0;
        let n = 0;
        for (let i = winStart; i < winEnd; i += 8) {
          const d = exportL[i] - (livePcm.left[cand + i] ?? 0);
          sumSq += d * d;
          n += 1;
        }
        if (n > 0 && sumSq < bestErr) {
          bestErr = sumSq;
          bestOffset = cand;
        }
      }
      const residualFromExpectedMs = ((bestOffset - expectedOffset) / sr) * 1000;

      // Live vs offline parity + continuity over steady window [0.02s, 1.98s]
      const parityStart = Math.round(0.02 * sr);
      const parityEnd = Math.min(Math.round(1.98 * sr), exportL.length, livePcm.left.length - bestOffset);
      let finite = true;
      let sumDiffSq = 0;
      let maxDiff = 0;
      let maxAdjacentStep = 0;
      let liveSumSq = 0;
      let exportSumSq = 0;
      let activeSamples = 0;
      let maxAnalyticalErr = 0;
      for (let i = parityStart; i < parityEnd; i += 1) {
        const a = exportL[i];
        const b = livePcm.left[bestOffset + i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          finite = false;
          continue;
        }
        const d = a - b;
        sumDiffSq += d * d;
        liveSumSq += b * b;
        exportSumSq += a * a;
        maxDiff = Math.max(maxDiff, Math.abs(d));
        if (Math.abs(b) > 1e-3) activeSamples += 1;
        if (i > parityStart && Number.isFinite(livePcm.left[bestOffset + i - 1])) {
          maxAdjacentStep = Math.max(maxAdjacentStep, Math.abs(b - livePcm.left[bestOffset + i - 1]));
        }
        maxAnalyticalErr = Math.max(maxAnalyticalErr, Math.abs(b - expectedDcAtSec(i / sr)));
      }
      const parityCount = Math.max(1, parityEnd - parityStart);
      const liveRms = Math.sqrt(liveSumSq / parityCount);
      const exportRms = Math.sqrt(exportSumSq / parityCount);
      const rmsError = Math.sqrt(sumDiffSq / parityCount);

      // Sub-step quarter progression check inside single 16th-note steps
      const inspectSteps = (samples: Float32Array, originIdx: number, stepIndices: number[], direction: 'up' | 'down') => {
        const rows = [];
        for (const stepIdx of stepIndices) {
          const s0 = originIdx + Math.round(stepIdx * stepSec * sr);
          const qLen = Math.floor((stepSec * sr) / 4);
          const means: number[] = [];
          for (let q = 0; q < 4; q += 1) {
            let sum = 0;
            const start = s0 + q * qLen;
            for (let k = 0; k < qLen; k += 1) sum += samples[start + k];
            means.push(sum / qLen);
          }
          const d01 = means[1] - means[0];
          const d23 = means[3] - means[2];
          const lateStepRatio = Math.abs(d01) > 1e-9 ? d23 / d01 : 0;
          let maxStepErr = 0;
          const stepEnd = s0 + qLen * 4;
          for (let i = s0; i < stepEnd; i += 1) {
            const tSec = (i - originIdx) / sr;
            maxStepErr = Math.max(maxStepErr, Math.abs(samples[i] - expectedDcAtSec(tSec)));
          }
          const strictlyMonotonic = direction === 'up'
            ? means[0] < means[1] && means[1] < means[2] && means[2] < means[3]
            : means[0] > means[1] && means[1] > means[2] && means[2] > means[3];
          rows.push({ stepIdx, means, lateStepRatio, maxStepErr, strictlyMonotonic });
        }
        return rows;
      };

      const upStepChecks = inspectSteps(livePcm.left, bestOffset, [2, 3, 4, 5], 'up');
      const downStepChecks = inspectSteps(livePcm.left, bestOffset, [10, 11, 12, 13], 'down');

      // Negative control in real Chromium: simulate pre-Phase-15 per-step staircase
      // (one GainNode.setTargetAtTime(val, stepTime, 0.02) per 16th step) captured
      // through the exact same AudioWorklet tap.
      const scGain = ctx.createGain();
      const scSrc = ctx.createBufferSource();
      scSrc.buffer = makeStereoDc(barSec + 0.3, dcAmp);
      scSrc.connect(scGain);
      try { e.masterAnalyser.disconnect(tap); } catch {}
      scGain.connect(tap);

      blocks = [];
      const scStart = ctx.currentTime + 0.04;
      scGain.gain.setValueAtTime(curveValueAtSec(0) * 1.25, scStart);
      for (let step = 0; step < 16; step += 1) {
        const t = scStart + step * stepSec;
        scGain.gain.setTargetAtTime(curveValueAtSec(step * stepSec) * 1.25, t, 0.02);
      }
      scSrc.start(scStart);
      scSrc.stop(scStart + barSec + 0.1);
      capturing = true;
      while (ctx.currentTime < scStart + barSec + 0.15) {
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      try { scSrc.disconnect(); scGain.disconnect(); } catch {}
      try { tap.disconnect(); } catch {}

      const scPcm = assembleCaptured();
      const scOriginIdx = Math.round(scStart * sr) - scPcm.startFrame;
      const staircaseUpChecks = inspectSteps(scPcm.left, scOriginIdx, [2, 3, 4, 5], 'up');

      return {
        sampleRate: sr,
        playFrame,
        originFrame,
        expectedOffset,
        bestOffset,
        residualFromExpectedMs,
        finite,
        activeFraction: activeSamples / parityCount,
        liveRms,
        exportRms,
        rmsError,
        maxDiff,
        maxAdjacentStep,
        maxAnalyticalErr,
        upStepChecks,
        downStepChecks,
        staircaseUpChecks,
      };
    }, WORKLET_TAP_SOURCE);

    expect(guard.getErrors(), 'Unexpected browser runtime errors').toEqual([]);
    expect(res.finite).toBe(true);
    expect(res.activeFraction).toBeGreaterThan(0.99);
    expect(res.liveRms).toBeGreaterThan(0.18);
    expect(res.exportRms).toBeGreaterThan(0.18);
    expect(Math.abs(res.residualFromExpectedMs)).toBeLessThanOrEqual(4.0);
    expect(res.rmsError).toBeLessThan(0.005);
    expect(res.maxDiff).toBeLessThan(0.015);
    expect(res.maxAdjacentStep).toBeLessThan(0.002);
    expect(res.maxAnalyticalErr).toBeLessThan(0.004);

    for (const s of res.upStepChecks) {
      expect(s.strictlyMonotonic, `Up step ${s.stepIdx} quarter means not strictly increasing`).toBe(true);
      expect(s.lateStepRatio, `Up step ${s.stepIdx} lateStepRatio`).toBeGreaterThanOrEqual(0.85);
      expect(s.lateStepRatio, `Up step ${s.stepIdx} lateStepRatio`).toBeLessThanOrEqual(1.15);
      expect(s.maxStepErr, `Up step ${s.stepIdx} error vs analytical`).toBeLessThan(0.004);
    }
    for (const s of res.downStepChecks) {
      expect(s.strictlyMonotonic, `Down step ${s.stepIdx} quarter means not strictly decreasing`).toBe(true);
      expect(s.lateStepRatio, `Down step ${s.stepIdx} lateStepRatio`).toBeGreaterThanOrEqual(0.85);
      expect(s.lateStepRatio, `Down step ${s.stepIdx} lateStepRatio`).toBeLessThanOrEqual(1.15);
      expect(s.maxStepErr, `Down step ${s.stepIdx} error vs analytical`).toBeLessThan(0.004);
    }

    // Negative control: old per-step staircase settles flat inside steps and fails linearity/tracking checks
    const maxStaircaseRatio = Math.max(...res.staircaseUpChecks.map(s => s.lateStepRatio));
    const maxStaircaseErr = Math.max(...res.staircaseUpChecks.map(s => s.maxStepErr));
    expect(maxStaircaseRatio).toBeLessThan(0.25);
    expect(maxStaircaseErr).toBeGreaterThan(0.02);

    const summary = {
      sr: res.sampleRate,
      residualMs: Number(res.residualFromExpectedMs.toFixed(3)),
      liveRms: Number(res.liveRms.toFixed(5)),
      exportRms: Number(res.exportRms.toFixed(5)),
      rmsError: Number(res.rmsError.toFixed(6)),
      maxDiff: Number(res.maxDiff.toFixed(6)),
      maxAdjacentStep: Number(res.maxAdjacentStep.toFixed(6)),
      maxAnalyticalErr: Number(res.maxAnalyticalErr.toFixed(6)),
      upLateRatios: res.upStepChecks.map(s => Number(s.lateStepRatio.toFixed(3))),
      downLateRatios: res.downStepChecks.map(s => Number(s.lateStepRatio.toFixed(3))),
      staircaseControl: {
        maxLateRatio: Number(maxStaircaseRatio.toFixed(3)),
        maxStepErr: Number(maxStaircaseErr.toFixed(5)),
      },
    };
    console.log('[phase15-test1]', summary);
    reportCiNotice('phase15-test1-live-parity', summary);
  });

  test('2a. mid-ramp seek cancels future ramps and re-anchors cleanly at fractional steps without obsolete ramp leakage', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await setupAutomationTestPage(page);

    const res = await page.evaluate(async workletCode => {
      // @ts-ignore
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-phase15-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      let capturing = false;
      const blocks: Array<{ frame: number; left: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({ frame: ev.data.frame, left: new Float32Array(ev.data.left) });
      };
      e.masterAnalyser.connect(tap);
      tap.connect(ctx.destination);

      const makeStereoDc = (seconds: number, amp: number) => {
        const len = Math.floor(seconds * sr);
        const buf = ctx.createBuffer(2, len, sr);
        for (let ch = 0; ch < 2; ch += 1) buf.getChannelData(ch).fill(amp);
        return buf;
      };

      const bpm = 120;
      const dcAmp = 0.5;
      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];
      // [0..1s] up 0.1->0.8 (+0.4375/s); [1..3s] down 0.8->0.1 (-0.21875/s); [3..4s] flat 0.1 (0.0625 DC)
      const dcClip: any = {
        id: 'p15-seek-dc',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 4,
        type: 'audio',
        color: '#10b981',
        name: 'Long DC',
        audioBufferId: 'p15-seek-buf',
        fadeInBars: 0,
        fadeOutBars: 0,
      };
      const autoClip: any = {
        id: 'p15-seek-auto',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 2,
        type: 'automation',
        color: '#f59e0b',
        name: 'Up Down Flat',
        automationTarget: { type: 'mixer_vol', targetId: 1 },
        automationPoints: [
          { x: 0, y: 0.1 },
          { x: 0.25, y: 0.8 },
          { x: 0.75, y: 0.1 },
          { x: 1.0, y: 0.1 },
        ],
      };

      e.stop();
      e.setPlaylistLoop({ enabled: false, startBar: 0, endBar: 4 });
      e.setBpm(bpm);
      e.setMasterVolume(1);
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.sampleBuffers = new Map();
      e.setSampleBuffer('p15-seek-buf', makeStereoDc(10, dcAmp));

      capturing = true;
      e.play([], [dcClip, autoClip], 'song', undefined, tracks);
      const originSec = e.transport.clockOrigin;

      while (ctx.currentTime < originSec + 0.42) {
        await new Promise(r => setTimeout(r, 15));
      }
      const seek1TargetSec = 1.5625; // step 12.5 on falling segment (expected y = 0.603125 -> DC = 0.376953)
      const seek1AudioTime = ctx.currentTime;
      e.seek(seek1TargetSec);

      while (ctx.currentTime < seek1AudioTime + 0.62) {
        await new Promise(r => setTimeout(r, 15));
      }
      const seek2TargetSec = 3.1875; // step 25.5 on flat segment (expected y = 0.1 -> DC = 0.0625)
      const seek2AudioTime = ctx.currentTime;
      e.seek(seek2TargetSec);

      while (ctx.currentTime < seek2AudioTime + 0.48) {
        await new Promise(r => setTimeout(r, 15));
      }
      capturing = false;
      e.stop();
      try { tap.disconnect(); } catch {}

      const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
      const startFrame = sorted[0].frame;
      const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
      const pcm = new Float32Array(endFrame - startFrame);
      for (const b of sorted) pcm.set(b.left, b.frame - startFrame);

      const analyzeLinearWindow = (fromSec: number, toSec: number, expectedStartVal?: number, expectedSlope?: number) => {
        const s = Math.max(0, Math.round(fromSec * sr) - startFrame);
        const end = Math.min(pcm.length, Math.round(toSec * sr) - startFrame);
        let finite = true;
        let minVal = Infinity;
        let maxVal = -Infinity;
        let maxAbs = 0;
        let maxAdjacentStep = 0;
        let sum = 0;
        let sumT = 0;
        let sumTV = 0;
        let sumTT = 0;
        let sumErrSq = 0;
        const n = Math.max(1, end - s);
        for (let i = s; i < end; i += 1) {
          const v = pcm[i];
          if (!Number.isFinite(v)) {
            finite = false;
            continue;
          }
          const t = (i - s) / sr;
          minVal = Math.min(minVal, v);
          maxVal = Math.max(maxVal, v);
          maxAbs = Math.max(maxAbs, Math.abs(v));
          sum += v;
          sumT += t;
          sumTV += t * v;
          sumTT += t * t;
          if (i > s && Number.isFinite(pcm[i - 1])) {
            maxAdjacentStep = Math.max(maxAdjacentStep, Math.abs(v - pcm[i - 1]));
          }
          if (expectedStartVal !== undefined && expectedSlope !== undefined) {
            const d = v - (expectedStartVal + expectedSlope * t);
            sumErrSq += d * d;
          }
        }
        const mean = sum / n;
        const meanT = sumT / n;
        const slope = (sumTV - n * meanT * mean) / Math.max(1e-12, sumTT - n * meanT * meanT);
        const startMean = (() => {
          const span = Math.min(n, Math.round(0.02 * sr));
          let acc = 0;
          for (let i = 0; i < span; i += 1) acc += pcm[s + i];
          return acc / Math.max(1, span);
        })();
        const endMean = (() => {
          const span = Math.min(n, Math.round(0.02 * sr));
          let acc = 0;
          for (let i = 0; i < span; i += 1) acc += pcm[end - span + i];
          return acc / Math.max(1, span);
        })();
        let sumVarSq = 0;
        for (let i = s; i < end; i += 1) {
          const d = pcm[i] - mean;
          sumVarSq += d * d;
        }
        return {
          count: end - s,
          finite,
          minVal,
          maxVal,
          maxAbs,
          mean,
          stdDev: Math.sqrt(sumVarSq / n),
          startMean,
          endMean,
          slope,
          maxAdjacentStep,
          rmsVsLine: expectedStartVal !== undefined ? Math.sqrt(sumErrSq / n) : null,
        };
      };

      const preSeek = analyzeLinearWindow(originSec + 0.05, seek1AudioTime - 0.015);
      // Seek 1 expected line from seek1AudioTime + 0.08s onward (past 5ms post-seek lead + 25ms timer + 2ms fade):
      const postSeek1Delay = 0.08;
      const expectedSeek1ValAtStart = dcAmp * (0.8 - 0.7 * ((seek1TargetSec + postSeek1Delay - 0.005 - 1.0) / 2.0)) * 1.25;
      const postSeek1 = analyzeLinearWindow(
        seek1AudioTime + postSeek1Delay,
        seek1AudioTime + 0.56,
        expectedSeek1ValAtStart,
        -0.21875,
      );
      const postSeek2 = analyzeLinearWindow(
        seek2AudioTime + 0.06,
        seek2AudioTime + 0.42,
        0.0625,
        0,
      );

      // Verify exact transition window across seek1 contains zero NaN/Infinity,
      // and right after the 2ms anti-click retrigger fade-in (0.0001 -> 1.0) the
      // signal immediately sits at the rebased step-12.5 level (~0.377).
      const seek1Seam = analyzeLinearWindow(seek1AudioTime - 0.02, seek1AudioTime + 0.06);
      const seek1PostFade = analyzeLinearWindow(seek1AudioTime + 0.006, seek1AudioTime + 0.06);

      return {
        sampleRate: sr,
        preSeek,
        seek1Seam,
        seek1PostFade,
        postSeek1,
        postSeek2,
        expectedSeek1ValAtStart,
      };
    }, WORKLET_TAP_SOURCE);

    expect(guard.getErrors(), 'Unexpected browser runtime errors').toEqual([]);
    expect(res.preSeek.finite).toBe(true);
    expect(res.preSeek.slope).toBeGreaterThan(0.35);
    expect(res.preSeek.slope).toBeLessThan(0.52);
    expect(res.preSeek.maxAdjacentStep).toBeLessThan(0.002);

    expect(res.seek1Seam.finite).toBe(true);
    expect(res.seek1PostFade.finite).toBe(true);
    expect(res.seek1PostFade.minVal).toBeGreaterThan(0.25);

    // Post-seek 1: re-anchored on falling ramp at step 12.5 with zero obsolete upward leakage
    expect(res.postSeek1.finite).toBe(true);
    expect(res.postSeek1.minVal).toBeGreaterThan(0.18);
    expect(Math.abs(res.postSeek1.startMean - res.expectedSeek1ValAtStart)).toBeLessThan(0.025);
    expect(res.postSeek1.slope).toBeLessThan(-0.17);
    expect(res.postSeek1.slope).toBeGreaterThan(-0.27);
    expect(res.postSeek1.endMean).toBeLessThan(res.postSeek1.startMean - 0.08);
    expect(res.postSeek1.rmsVsLine!).toBeLessThan(0.015);
    expect(res.postSeek1.maxAdjacentStep).toBeLessThan(0.002);

    // Post-seek 2: re-anchored on flat 0.0625 hold with zero downward ramp leakage
    expect(res.postSeek2.finite).toBe(true);
    expect(res.postSeek2.minVal).toBeGreaterThan(0.045);
    expect(Math.abs(res.postSeek2.mean - 0.0625)).toBeLessThan(0.008);
    expect(res.postSeek2.stdDev).toBeLessThan(0.003);
    expect(Math.abs(res.postSeek2.slope)).toBeLessThan(0.015);
    expect(res.postSeek2.rmsVsLine!).toBeLessThan(0.006);

    const summary = {
      sr: res.sampleRate,
      preSeekSlope: Number(res.preSeek.slope.toFixed(4)),
      postSeek1Start: Number(res.postSeek1.startMean.toFixed(4)),
      postSeek1Expected: Number(res.expectedSeek1ValAtStart.toFixed(4)),
      postSeek1End: Number(res.postSeek1.endMean.toFixed(4)),
      postSeek1Slope: Number(res.postSeek1.slope.toFixed(4)),
      postSeek1RmsErr: Number(res.postSeek1.rmsVsLine!.toFixed(5)),
      postSeek2Mean: Number(res.postSeek2.mean.toFixed(5)),
      postSeek2Std: Number(res.postSeek2.stdDev.toFixed(5)),
    };
    console.log('[phase15-test2a]', summary);
    reportCiNotice('phase15-test2a-seek-cancel', summary);
  });

  test('2b. pause/resume holds and rebases mid-ramp automation; live setBpm re-times remaining ramp cleanly', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await setupAutomationTestPage(page);

    const res = await page.evaluate(async workletCode => {
      // @ts-ignore
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-phase15-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      let capturing = false;
      let blocks: Array<{ frame: number; left: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({ frame: ev.data.frame, left: new Float32Array(ev.data.left) });
      };
      e.masterAnalyser.connect(tap);
      tap.connect(ctx.destination);

      const assemble = () => {
        const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
        const startFrame = sorted[0].frame;
        const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
        const pcm = new Float32Array(endFrame - startFrame);
        for (const b of sorted) pcm.set(b.left, b.frame - startFrame);
        return { startFrame, pcm };
      };

      const windowStats = (pcm: Float32Array, startFrame: number, fromSec: number, toSec: number) => {
        const s = Math.max(0, Math.round(fromSec * sr) - startFrame);
        const end = Math.min(pcm.length, Math.round(toSec * sr) - startFrame);
        let finite = true;
        let sum = 0;
        let sumSq = 0;
        let sumT = 0;
        let sumTV = 0;
        let sumTT = 0;
        let maxAdjacentStep = 0;
        const n = Math.max(1, end - s);
        for (let i = s; i < end; i += 1) {
          const v = pcm[i];
          if (!Number.isFinite(v)) {
            finite = false;
            continue;
          }
          const t = (i - s) / sr;
          sum += v;
          sumSq += v * v;
          sumT += t;
          sumTV += t * v;
          sumTT += t * t;
          if (i > s && Number.isFinite(pcm[i - 1])) {
            maxAdjacentStep = Math.max(maxAdjacentStep, Math.abs(v - pcm[i - 1]));
          }
        }
        const mean = sum / n;
        const meanT = sumT / n;
        const slope = (sumTV - n * meanT * mean) / Math.max(1e-12, sumTT - n * meanT * meanT);
        const headSpan = Math.min(n, Math.round(0.02 * sr));
        let headAcc = 0;
        let tailAcc = 0;
        for (let i = 0; i < headSpan; i += 1) {
          headAcc += pcm[s + i];
          tailAcc += pcm[end - headSpan + i];
        }
        return {
          count: end - s,
          finite,
          mean,
          rms: Math.sqrt(sumSq / n),
          slope,
          headMean: headAcc / Math.max(1, headSpan),
          tailMean: tailAcc / Math.max(1, headSpan),
          maxAdjacentStep,
        };
      };

      const makeStereoDc = (seconds: number, amp: number) => {
        const len = Math.floor(seconds * sr);
        const buf = ctx.createBuffer(2, len, sr);
        for (let ch = 0; ch < 2; ch += 1) buf.getChannelData(ch).fill(amp);
        return buf;
      };

      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];
      const dcClip: any = {
        id: 'p15-pt-dc',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        color: '#10b981',
        name: 'DC',
        audioBufferId: 'p15-pt-buf',
        fadeInBars: 0,
        fadeOutBars: 0,
      };
      // Ramp 0.1 -> 0.8 across 1 bar (at 120 BPM: 2.0s => slope 0.5*0.7*1.25/2.0 = 0.21875/s)
      const autoClip: any = {
        id: 'p15-pt-auto',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 1,
        type: 'automation',
        color: '#f59e0b',
        name: 'Linear Up',
        automationTarget: { type: 'mixer_vol', targetId: 1 },
        automationPoints: [
          { x: 0, y: 0.1 },
          { x: 1, y: 0.8 },
        ],
      };

      // --- Part A: Pause & Resume mid-ramp ---
      e.stop();
      e.setPlaylistLoop({ enabled: false, startBar: 0, endBar: 4 });
      e.setBpm(120);
      e.setMasterVolume(1);
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.sampleBuffers = new Map();
      e.setSampleBuffer('p15-pt-buf', makeStereoDc(6, 0.5));

      blocks = [];
      capturing = true;
      e.play([], [dcClip, autoClip], 'song', undefined, tracks);
      const originA = e.transport.clockOrigin;
      while (ctx.currentTime < originA + 0.55) {
        await new Promise(r => setTimeout(r, 15));
      }
      const pauseTime = ctx.currentTime;
      e.pause();
      // Copy numeric fields immediately; transport.getState() returns a live state reference mutated by later stop().
      const pausedTimelineSteps = e.transport.getState().timelineSteps;

      while (ctx.currentTime < pauseTime + 0.25) {
        await new Promise(r => setTimeout(r, 15));
      }
      const resumeCallTime = ctx.currentTime;
      e.play([], [dcClip, autoClip], 'song', undefined, tracks);
      // clockOrigin on resume is extrapolated back to timeline t=0; getClockSegments()[0].audioStartSeconds
      // is the exact audio-clock timestamp when the resumed segment begins advancing (+START_LEAD_SECONDS).
      const resumeFirstAudioTime = e.transport.getClockSegments()[0]?.audioStartSeconds ?? (resumeCallTime + 0.03);

      while (ctx.currentTime < resumeFirstAudioTime + 0.50) {
        await new Promise(r => setTimeout(r, 15));
      }
      capturing = false;
      e.stop();

      const pcmA = assemble();
      const prePause = windowStats(pcmA.pcm, pcmA.startFrame, originA + 0.05, pauseTime - 0.015);
      const pausedWin = windowStats(pcmA.pcm, pcmA.startFrame, pauseTime + 0.03, resumeCallTime - 0.01);
      // During START_LEAD_SECONDS ([resumeCallTime+0.006, resumeFirstAudioTime-0.002]), clip re-triggers at pinned paused level
      const resumeHoldWin = windowStats(pcmA.pcm, pcmA.startFrame, resumeCallTime + 0.006, resumeFirstAudioTime - 0.002);
      const postResumeRamp = windowStats(pcmA.pcm, pcmA.startFrame, resumeFirstAudioTime + 0.02, resumeFirstAudioTime + 0.46);

      // --- Part B: Live setBpm(120 -> 240) mid-ramp ---
      e.stop();
      e.setBpm(120);
      blocks = [];
      capturing = true;
      e.play([], [dcClip, autoClip], 'song', undefined, tracks);
      const originB = e.transport.clockOrigin;
      while (ctx.currentTime < originB + 0.50) {
        await new Promise(r => setTimeout(r, 15));
      }
      const tempoChangeTime = ctx.currentTime;
      e.setBpm(240);

      // Remaining 1.50s @ 120 BPM becomes 0.75s @ 240 BPM, finishing around tempoChangeTime + 0.75s
      while (ctx.currentTime < tempoChangeTime + 1.15) {
        await new Promise(r => setTimeout(r, 15));
      }
      capturing = false;
      e.stop();
      try { tap.disconnect(); } catch {}

      const pcmB = assemble();
      const preTempoWin = windowStats(pcmB.pcm, pcmB.startFrame, originB + 0.05, tempoChangeTime - 0.02);
      const tempoSeamWin = windowStats(pcmB.pcm, pcmB.startFrame, tempoChangeTime - 0.02, tempoChangeTime + 0.14);
      // After 100ms transport lookahead settles (<=0.125s), the remaining ramp runs at 240 BPM (+0.4375/s) until ~+0.81s.
      const postTempoRamp = windowStats(pcmB.pcm, pcmB.startFrame, tempoChangeTime + 0.14, tempoChangeTime + 0.66);
      const postTempoPlateau = windowStats(pcmB.pcm, pcmB.startFrame, tempoChangeTime + 0.90, tempoChangeTime + 1.08);

      return {
        sampleRate: sr,
        pausedTimelineSteps,
        prePause,
        pausedWin,
        resumeHoldWin,
        postResumeRamp,
        preTempoWin,
        tempoSeamWin,
        postTempoRamp,
        postTempoPlateau,
      };
    }, WORKLET_TAP_SOURCE);

    expect(guard.getErrors(), 'Unexpected browser runtime errors').toEqual([]);

    // Part A: Pause/Resume
    expect(res.prePause.finite).toBe(true);
    expect(res.prePause.slope).toBeGreaterThan(0.16);
    expect(res.prePause.slope).toBeLessThan(0.28);
    expect(res.pausedTimelineSteps).toBeGreaterThan(3.5);
    expect(res.pausedWin.finite).toBe(true);
    expect(res.pausedWin.rms).toBeLessThan(0.002);

    // Resume must NOT snap back to step 0 (0.0625); it resumes from the paused tail level (~0.18+)
    expect(res.resumeHoldWin.finite).toBe(true);
    expect(Math.abs(res.resumeHoldWin.mean - res.prePause.tailMean)).toBeLessThan(0.03);
    expect(res.resumeHoldWin.mean).toBeGreaterThan(0.14);
    expect(res.postResumeRamp.finite).toBe(true);
    expect(Math.abs(res.postResumeRamp.headMean - res.prePause.tailMean)).toBeLessThan(0.035);
    expect(res.postResumeRamp.slope).toBeGreaterThan(0.16);
    expect(res.postResumeRamp.slope).toBeLessThan(0.28);
    expect(res.postResumeRamp.maxAdjacentStep).toBeLessThan(0.002);

    // Part B: Live setBpm(120 -> 240)
    expect(res.preTempoWin.finite).toBe(true);
    expect(res.preTempoWin.slope).toBeGreaterThan(0.16);
    expect(res.preTempoWin.slope).toBeLessThan(0.28);
    expect(res.tempoSeamWin.finite).toBe(true);
    expect(res.tempoSeamWin.maxAdjacentStep).toBeLessThan(0.003);
    expect(res.postTempoRamp.finite).toBe(true);
    // Doubled BPM doubles slope: 0.21875 -> 0.4375 / s
    expect(res.postTempoRamp.slope).toBeGreaterThan(0.35);
    expect(res.postTempoRamp.slope).toBeLessThan(0.54);
    const tempoSlopeRatio = res.postTempoRamp.slope / res.preTempoWin.slope;
    expect(tempoSlopeRatio).toBeGreaterThan(1.65);
    expect(tempoSlopeRatio).toBeLessThan(2.35);
    // Reaches top value y=0.8 (DC 0.5000) early because remaining time halved
    expect(res.postTempoPlateau.finite).toBe(true);
    expect(res.postTempoPlateau.mean).toBeGreaterThan(0.48);

    const summary = {
      sr: res.sampleRate,
      pausedSteps: Number(res.pausedTimelineSteps.toFixed(3)),
      prePauseTail: Number(res.prePause.tailMean.toFixed(4)),
      resumeHoldMean: Number(res.resumeHoldWin.mean.toFixed(4)),
      postResumeHead: Number(res.postResumeRamp.headMean.toFixed(4)),
      postResumeSlope: Number(res.postResumeRamp.slope.toFixed(4)),
      preTempoSlope: Number(res.preTempoWin.slope.toFixed(4)),
      postTempoSlope: Number(res.postTempoRamp.slope.toFixed(4)),
      tempoSlopeRatio: Number(tempoSlopeRatio.toFixed(3)),
      postTempoPlateau: Number(res.postTempoPlateau.mean.toFixed(4)),
    };
    console.log('[phase15-test2b]', summary);
    reportCiNotice('phase15-test2b-pause-tempo', summary);
  });

  test('3. Song-mode loops repeat automation cleanly across 3+ consecutive wraps without stale pre-wrap ramps', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await setupAutomationTestPage(page);

    const res = await page.evaluate(async workletCode => {
      // @ts-ignore
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-phase15-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      let capturing = false;
      let blocks: Array<{ frame: number; left: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({ frame: ev.data.frame, left: new Float32Array(ev.data.left) });
      };
      e.masterAnalyser.connect(tap);
      tap.connect(ctx.destination);

      const assemble = () => {
        const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
        const startFrame = sorted[0].frame;
        const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
        const pcm = new Float32Array(endFrame - startFrame);
        for (const b of sorted) pcm.set(b.left, b.frame - startFrame);
        return { startFrame, pcm };
      };

      const makeStereoDc = (seconds: number, amp: number) => {
        const len = Math.floor(seconds * sr);
        const buf = ctx.createBuffer(2, len, sr);
        for (let ch = 0; ch < 2; ch += 1) buf.getChannelData(ch).fill(amp);
        return buf;
      };

      const bpm = 240; // 1 bar = 1.0s, 0.5 bar = 0.5s (8 steps @ 0.0625s/step)
      const loopLenSec = 0.5;
      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];
      const dcClip: any = {
        id: 'p15-loop-dc',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 4,
        type: 'audio',
        color: '#10b981',
        name: 'Loop Carrier',
        audioBufferId: 'p15-loop-buf',
        fadeInBars: 0,
        fadeOutBars: 0,
      };

      const inspectPasses = (pcm: Float32Array, startFrame: number, originSec: number, passCount: number) => {
        const passFrames = Math.round(loopLenSec * sr);
        const interiorMargin = Math.round(0.02 * sr);
        const passes = [];
        const p0Start = Math.round(originSec * sr) - startFrame;

        for (let p = 0; p < passCount; p += 1) {
          const base = p0Start + p * passFrames;
          let finite = true;
          let minVal = Infinity;
          let maxVal = -Infinity;
          let maxStep = 0;
          let diffSq = 0;
          let dot = 0;
          let aa = 0;
          let bb = 0;
          let cnt = 0;
          for (let i = interiorMargin; i < passFrames - interiorMargin; i += 1) {
            const v = pcm[base + i];
            const v0 = pcm[p0Start + i];
            if (!Number.isFinite(v) || !Number.isFinite(v0)) {
              finite = false;
              continue;
            }
            minVal = Math.min(minVal, v);
            maxVal = Math.max(maxVal, v);
            if (i > interiorMargin && Number.isFinite(pcm[base + i - 1])) {
              maxStep = Math.max(maxStep, Math.abs(v - pcm[base + i - 1]));
            }
            const d = v - v0;
            diffSq += d * d;
            dot += v * v0;
            aa += v0 * v0;
            bb += v * v;
            cnt += 1;
          }
          // Sample mid-pass and post-start region [0.02..0.06s] inside this pass
          const earlyStart = base + Math.round(0.02 * sr);
          const earlyEnd = base + Math.round(0.06 * sr);
          let earlySum = 0;
          for (let i = earlyStart; i < earlyEnd; i += 1) earlySum += pcm[i];
          const midStart = base + Math.round(0.23 * sr);
          const midEnd = base + Math.round(0.27 * sr);
          let midSum = 0;
          for (let i = midStart; i < midEnd; i += 1) midSum += pcm[i];
          passes.push({
            pass: p,
            finite,
            minVal,
            maxVal,
            maxStep,
            earlyMean: earlySum / Math.max(1, earlyEnd - earlyStart),
            midMean: midSum / Math.max(1, midEnd - midStart),
            rmsDiffVsPass0: Math.sqrt(diffSq / Math.max(1, cnt)),
            corrVsPass0: dot / Math.sqrt(Math.max(1e-30, aa * bb)),
          });
        }
        return passes;
      };

      // Scenario A: Continuous symmetric triangle curve [0.15 -> 0.85 -> 0.15] over [0, 0.5) bar
      const triangleClip: any = {
        id: 'p15-loop-tri',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 0.5,
        type: 'automation',
        color: '#f59e0b',
        name: 'Loop Triangle',
        automationTarget: { type: 'mixer_vol', targetId: 1 },
        automationPoints: [
          { x: 0, y: 0.15 },
          { x: 0.5, y: 0.85 },
          { x: 1.0, y: 0.15 },
        ],
      };

      e.stop();
      e.setBpm(bpm);
      e.setMasterVolume(1);
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.sampleBuffers = new Map();
      e.setSampleBuffer('p15-loop-buf', makeStereoDc(8, 0.5));
      e.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.5 });

      blocks = [];
      capturing = true;
      e.play([], [dcClip, triangleClip], 'song', undefined, tracks);
      const originA = e.transport.clockOrigin;
      while (ctx.currentTime < originA + 2.20) {
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      e.stop();

      const pcmA = assemble();
      const passesA = inspectPasses(pcmA.pcm, pcmA.startFrame, originA, 4);
      const wrapSeamsA = [1, 2, 3].map(w => {
        const center = Math.round((originA + w * loopLenSec) * sr) - pcmA.startFrame;
        const half = Math.round(0.015 * sr);
        let finite = true;
        let minAbs = Infinity;
        let maxStep = 0;
        for (let i = center - half; i <= center + half; i += 1) {
          const v = pcmA.pcm[i];
          if (!Number.isFinite(v)) { finite = false; continue; }
          minAbs = Math.min(minAbs, Math.abs(v));
          if (i > center - half && Number.isFinite(pcmA.pcm[i - 1])) {
            maxStep = Math.max(maxStep, Math.abs(v - pcmA.pcm[i - 1]));
          }
        }
        return { wrap: w, finite, minAbs, maxStep };
      });

      // Scenario B: Over-loop 1-bar ramp 0.1 -> 0.9 while loop ends at 0.5 bar.
      // Only [0, 0.5) bar (0.1 -> 0.5 => DC 0.0625 -> 0.3125) may ever render;
      // stale pre-wrap ramps > 0.5 (DC > 0.3125 -> 0.5625) must never leak across W.
      const overLoopClip: any = {
        id: 'p15-loop-over',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 1.0,
        type: 'automation',
        color: '#ef4444',
        name: 'Over-loop Ramp',
        automationTarget: { type: 'mixer_vol', targetId: 1 },
        automationPoints: [
          { x: 0, y: 0.1 },
          { x: 1.0, y: 0.9 },
        ],
      };

      blocks = [];
      capturing = true;
      e.play([], [dcClip, overLoopClip], 'song', undefined, tracks);
      const originB = e.transport.clockOrigin;
      while (ctx.currentTime < originB + 2.20) {
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      e.stop();
      try { tap.disconnect(); } catch {}

      const pcmB = assemble();
      const passesB = inspectPasses(pcmB.pcm, pcmB.startFrame, originB, 4);

      return { sampleRate: sr, passesA, wrapSeamsA, passesB };
    }, WORKLET_TAP_SOURCE);

    expect(guard.getErrors(), 'Unexpected browser runtime errors').toEqual([]);

    // Scenario A: 4 identical triangle passes across 3+ consecutive wraps
    expect(res.passesA).toHaveLength(4);
    for (const p of res.passesA) {
      expect(p.finite).toBe(true);
      expect(p.minVal).toBeGreaterThan(0.075);
      expect(p.maxVal).toBeGreaterThan(0.49); // peak ~0.53125
      expect(p.midMean).toBeGreaterThan(0.49);
      expect(p.earlyMean).toBeLessThan(0.20);
      expect(p.maxStep).toBeLessThan(0.004);
      expect(p.rmsDiffVsPass0).toBeLessThan(0.015);
      expect(p.corrVsPass0).toBeGreaterThan(0.995);
    }
    for (const seam of res.wrapSeamsA) {
      expect(seam.finite).toBe(true);
      expect(seam.minAbs).toBeGreaterThan(0.06);
      expect(seam.maxStep).toBeLessThan(0.005);
    }

    // Scenario B: over-loop clip clamped strictly at W across all 4 passes (never climbs above 0.3125 toward 0.5625)
    expect(res.passesB).toHaveLength(4);
    for (const p of res.passesB) {
      expect(p.finite).toBe(true);
      expect(p.maxVal).toBeLessThan(0.335); // max at W is 0.3125; un-clamped leakage would climb to 0.5625
      expect(p.earlyMean).toBeLessThan(0.11); // immediately resets to y=0.1 (0.0625..0.0925) after wrap
      expect(p.rmsDiffVsPass0).toBeLessThan(0.015);
      expect(p.corrVsPass0).toBeGreaterThan(0.99);
    }

    const summary = {
      sr: res.sampleRate,
      triangleRmsDiffs: res.passesA.map(p => Number(p.rmsDiffVsPass0.toFixed(5))),
      triangleCorrs: res.passesA.map(p => Number(p.corrVsPass0.toFixed(5))),
      wrapMaxSteps: res.wrapSeamsA.map(w => Number(w.maxStep.toFixed(5))),
      overLoopMaxVals: res.passesB.map(p => Number(p.maxVal.toFixed(4))),
      overLoopEarlyMeans: res.passesB.map(p => Number(p.earlyMean.toFixed(4))),
    };
    console.log('[phase15-test3]', summary);
    reportCiNotice('phase15-test3-song-loops', summary);
  });

  test('4. fx_param LimiterEffect ceiling automation preserves passband unity, limits hot peaks, releases smoothly, and cancels cleanly', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await setupAutomationTestPage(page);

    const res = await page.evaluate(async workletCode => {
      // @ts-ignore
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-phase15-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      let capturing = false;
      let blocks: Array<{ frame: number; left: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({ frame: ev.data.frame, left: new Float32Array(ev.data.left) });
      };
      e.masterAnalyser.connect(tap);
      tap.connect(ctx.destination);

      const assemble = () => {
        const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
        const startFrame = sorted[0].frame;
        const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
        const pcm = new Float32Array(endFrame - startFrame);
        for (const b of sorted) pcm.set(b.left, b.frame - startFrame);
        return { startFrame, pcm };
      };

      const makeStereoSine = (seconds: number, amp: number, freqHz: number) => {
        const len = Math.floor(seconds * sr);
        const buf = ctx.createBuffer(2, len, sr);
        const L = buf.getChannelData(0);
        const R = buf.getChannelData(1);
        for (let i = 0; i < len; i += 1) {
          const s = amp * Math.sin((2 * Math.PI * freqHz * i) / sr);
          L[i] = s;
          R[i] = s;
        }
        return buf;
      };

      const measureRange = (data: Float32Array, startOffset: number, fromSec: number, toSec: number) => {
        const s = Math.max(0, startOffset + Math.round(fromSec * sr));
        const end = Math.min(data.length, startOffset + Math.round(toSec * sr));
        let finite = true;
        let peak = 0;
        let sumSq = 0;
        let count = 0;
        for (let i = s; i < end; i += 1) {
          const v = data[i];
          if (!Number.isFinite(v)) {
            finite = false;
            continue;
          }
          peak = Math.max(peak, Math.abs(v));
          sumSq += v * v;
          count += 1;
        }
        return { finite, peak, rms: count > 0 ? Math.sqrt(sumSq / count) : 0, count };
      };

      const bpm = 120;
      const barSec = 2.0;
      const tracksWithLimiter = (initialCeilingDb: number): any[] => [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        {
          id: 1,
          name: 'Limiter Bus',
          color: '#10b981',
          volume: 1, // MixerTrack.volume is direct linear gain (1.0 = 0 dB unity)
          pan: 0,
          mute: false,
          solo: false,
          fxSlots: [
            {
              id: 'fx-limiter',
              type: 'limiter',
              name: 'Limiter',
              enabled: true,
              mix: 1,
              params: { ceiling: initialCeilingDb, release: 0.02, drive: 0, mix: 1 },
            },
          ],
          peakL: 0,
          peakR: 0,
        },
      ];
      const tracksBypassed: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Dry Bus', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];

      // --- Part A: Passband unity at 0 dB ceiling & live/offline sub-threshold sweep parity ---
      // Keep carrier clips 2 bars (4.0s) so song-end lookahead (~3.90s) never cuts bar 0 (0..2.0s).
      const quietClip: any = {
        id: 'p15-lim-quiet-audio',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        color: '#10b981',
        name: 'Quiet 1kHz',
        audioBufferId: 'p15-lim-quiet-buf',
        fadeInBars: 0,
        fadeOutBars: 0,
      };
      const passbandAuto: any = {
        id: 'p15-lim-passband-auto',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 1,
        type: 'automation',
        color: '#f59e0b',
        name: 'Ceiling Sweep Passband',
        automationTarget: { type: 'fx_param', targetId: '1/fx-limiter', paramName: 'ceiling' },
        automationPoints: [
          { x: 0, y: 1.0 },    // [0..0.5s]: steady 0 dB (passband unity 0.15)
          { x: 0.25, y: 1.0 }, // [0.5..1.25s]: 0 dB -> -12 dB
          { x: 0.625, y: 0.0 }, // [1.25..2.0s]: -12 dB -> -3 dB
          { x: 1.0, y: 0.75 },
        ],
      };

      e.stop();
      e.setPlaylistLoop({ enabled: false, startBar: 0, endBar: 4 });
      e.setBpm(bpm);
      e.setMasterVolume(1);
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.sampleBuffers = new Map();
      e.setSampleBuffer('p15-lim-quiet-buf', makeStereoSine(4.5, 0.08, 1000));
      const passbandTracks = tracksWithLimiter(0);

      blocks = [];
      capturing = true;
      e.play([], [quietClip, passbandAuto], 'song', undefined, passbandTracks);
      const originA = e.transport.clockOrigin;
      while (ctx.currentTime < originA + barSec + 0.12) {
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      e.stop();
      const pcmA = assemble();
      const originIdxA = Math.round(originA * sr) - pcmA.startFrame;
      const exportedPassband: AudioBuffer = await e.renderTimelineOffline(
        [],
        [quietClip, passbandAuto],
        passbandTracks,
        bpm,
        1,
        sr,
        true,
        'song',
        undefined,
        undefined,
        undefined,
        barSec,
        undefined,
        'master',
      );
      const exportPassbandL = exportedPassband.getChannelData(0);
      const passbandQuarters = [
        measureRange(pcmA.pcm, originIdxA, 0.06, 0.46),
        measureRange(pcmA.pcm, originIdxA, 0.54, 0.96),
        measureRange(pcmA.pcm, originIdxA, 1.04, 1.46),
        measureRange(pcmA.pcm, originIdxA, 1.54, 1.94),
      ];
      const offlinePassbandQuarters = [
        measureRange(exportPassbandL, 0, 0.06, 0.46),
        measureRange(exportPassbandL, 0, 0.54, 0.96),
        measureRange(exportPassbandL, 0, 1.04, 1.46),
        measureRange(exportPassbandL, 0, 1.54, 1.94),
      ];

      // --- Part B: Hot signal (0.85 sine ~ -1.41 dBFS) limited at -12 dB -> smooth release to 0 dB + offline parity + negative control ---
      const hotClip: any = {
        id: 'p15-lim-hot-audio',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        color: '#10b981',
        name: 'Hot 1kHz',
        audioBufferId: 'p15-lim-hot-buf',
        fadeInBars: 0,
        fadeOutBars: 0,
      };
      const releaseAuto: any = {
        id: 'p15-lim-release-auto',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 1,
        type: 'automation',
        color: '#f59e0b',
        name: 'Ceiling -12 to 0dB',
        automationTarget: { type: 'fx_param', targetId: '1/fx-limiter', paramName: 'ceiling' },
        automationPoints: [
          { x: 0, y: 0.0 },    // [0..0.5s]: -12 dB (0.2512)
          { x: 0.25, y: 0.0 }, // [0.5..1.5s]: -12 dB -> 0 dB
          { x: 0.75, y: 1.0 }, // [1.5..2.0s]: 0 dB (1.0)
          { x: 1.0, y: 1.0 },
        ],
      };

      e.stop();
      e.setSampleBuffer('p15-lim-hot-buf', makeStereoSine(4.5, 0.85, 1000));
      const hotTracks = tracksWithLimiter(-12);

      blocks = [];
      capturing = true;
      e.play([], [hotClip, releaseAuto], 'song', undefined, hotTracks);
      const originB = e.transport.clockOrigin;
      while (ctx.currentTime < originB + barSec + 0.12) {
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      e.stop();

      const pcmB = assemble();
      const rawOriginIdxB = Math.round(originB * sr) - pcmB.startFrame;
      const exportedHot: AudioBuffer = await e.renderTimelineOffline(
        [],
        [hotClip, releaseAuto],
        hotTracks,
        bpm,
        1,
        sr,
        true,
        'song',
        undefined,
        undefined,
        undefined,
        barSec,
        undefined,
        'master',
      );
      const exportHotL = exportedHot.getChannelData(0);

      // Align live capture against transport origin (±4 ms envelope refinement)
      const searchB = Math.round(0.004 * sr);
      const envProbeHop = Math.round(0.005 * sr);
      let originIdxB = rawOriginIdxB;
      let bestEnvErrB = Infinity;
      for (let cand = rawOriginIdxB - searchB; cand <= rawOriginIdxB + searchB; cand += 4) {
        let diffSq = 0;
        for (let f = Math.round(0.45 * sr); f + envProbeHop <= Math.round(1.55 * sr); f += envProbeHop) {
          let lSq = 0;
          let eSq = 0;
          for (let k = 0; k < envProbeHop; k += 4) {
            const lv = pcmB.pcm[cand + f + k] ?? 0;
            const ev = exportHotL[f + k] ?? 0;
            lSq += lv * lv;
            eSq += ev * ev;
          }
          const d = Math.sqrt(lSq) - Math.sqrt(eSq);
          diffSq += d * d;
        }
        if (diffSq < bestEnvErrB) {
          bestEnvErrB = diffSq;
          originIdxB = cand;
        }
      }
      const residualMsB = ((originIdxB - rawOriginIdxB) / sr) * 1000;

      // Negative control: exact same hot signal without LimiterEffect
      const exportedUnclamped: AudioBuffer = await e.renderTimelineOffline(
        [],
        [hotClip],
        tracksBypassed,
        bpm,
        1,
        sr,
        true,
        'song',
        undefined,
        undefined,
        undefined,
        barSec,
        undefined,
        'master',
      );

      const liveClamped = measureRange(pcmB.pcm, originIdxB, 0.08, 0.48);
      const liveOpen = measureRange(pcmB.pcm, originIdxB, 1.60, 1.94);
      const exportClamped = measureRange(exportHotL, 0, 0.08, 0.48);
      const exportOpen = measureRange(exportHotL, 0, 1.60, 1.94);
      const unclampedWindow = measureRange(exportedUnclamped.getChannelData(0), 0, 0.08, 0.48);

      // 8 consecutive 100 ms release-ramp windows from 0.55s to 1.35s
      const rampWindows = [];
      for (let w = 0; w < 8; w += 1) {
        const fromSec = 0.55 + w * 0.10;
        const toSec = fromSec + 0.10;
        // Expected linear ceiling at the end of the window
        const fracAtEnd = (toSec - 0.50) / 1.0;
        const ceilingDbAtEnd = -12 + 12 * Math.min(1, Math.max(0, fracAtEnd));
        const ceilingLinAtEnd = Math.pow(10, ceilingDbAtEnd / 20);
        const liveWin = measureRange(pcmB.pcm, originIdxB, fromSec, toSec);
        const expWin = measureRange(exportHotL, 0, fromSec, toSec);
        rampWindows.push({
          fromSec,
          toSec,
          ceilingLinAtEnd,
          livePeak: liveWin.peak,
          exportPeak: expWin.peak,
          liveRms: liveWin.rms,
          exportRms: expWin.rms,
          finite: liveWin.finite && expWin.finite,
        });
      }

      // Live vs offline 10 ms RMS envelope parity across [0.08s, 1.94s]
      const envHop = Math.round(0.01 * sr);
      let envDot = 0, envAA = 0, envBB = 0, envDiffSq = 0, envCount = 0;
      for (let f = Math.round(0.08 * sr); f + envHop <= Math.round(1.94 * sr); f += envHop) {
        let liveSq = 0, expSq = 0;
        for (let k = 0; k < envHop; k += 1) {
          const lv = pcmB.pcm[originIdxB + f + k] ?? 0;
          const ev = exportHotL[f + k] ?? 0;
          liveSq += lv * lv;
          expSq += ev * ev;
        }
        const lr = Math.sqrt(liveSq / envHop);
        const er = Math.sqrt(expSq / envHop);
        envDot += lr * er;
        envAA += lr * lr;
        envBB += er * er;
        const d = lr - er;
        envDiffSq += d * d;
        envCount += 1;
      }

      // --- Part C: Mid-ramp cancellation & re-anchoring on LimiterEffect ceiling ---
      // [0..1s] ramps -12 dB -> 0 dB; [1..3s] holds -12 dB (0.2512)
      // Seeking at ~0.35s into 1.50s must immediately hold -12 dB without pre-seek upward ceiling leakage.
      const hotLongClip: any = {
        id: 'p15-lim-long-audio',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        color: '#10b981',
        name: 'Long Hot 1kHz',
        audioBufferId: 'p15-lim-long-buf',
        fadeInBars: 0,
        fadeOutBars: 0,
      };
      const cancelAuto: any = {
        id: 'p15-lim-cancel-auto',
        trackIndex: 1,
        startBar: 0,
        lengthBars: 2,
        type: 'automation',
        color: '#f59e0b',
        name: 'Limiter Cancel Test',
        automationTarget: { type: 'fx_param', targetId: '1/fx-limiter', paramName: 'ceiling' },
        automationPoints: [
          { x: 0, y: 0.0 },
          { x: 0.25, y: 1.0 },
          { x: 0.26, y: 0.0 },
          { x: 1.0, y: 0.0 },
        ],
      };

      e.stop();
      e.setSampleBuffer('p15-lim-long-buf', makeStereoSine(6.0, 0.85, 1000));
      blocks = [];
      capturing = true;
      e.play([], [hotLongClip, cancelAuto], 'song', undefined, tracksWithLimiter(-12));
      const originC = e.transport.clockOrigin;
      while (ctx.currentTime < originC + 0.35) {
        await new Promise(r => setTimeout(r, 15));
      }
      const seekTimeC = ctx.currentTime;
      e.seek(1.50);
      while (ctx.currentTime < seekTimeC + 0.70) {
        await new Promise(r => setTimeout(r, 15));
      }
      capturing = false;
      e.stop();
      try { tap.disconnect(); } catch {}

      const pcmC = assemble();
      const preSeekRising = measureRange(pcmC.pcm, -pcmC.startFrame, originC + 0.24, seekTimeC - 0.01);
      const postSeekSubWindows = [];
      for (let w = 0; w < 6; w += 1) {
        postSeekSubWindows.push(
          measureRange(pcmC.pcm, -pcmC.startFrame, seekTimeC + 0.06 + w * 0.10, seekTimeC + 0.16 + w * 0.10),
        );
      }

      return {
        sampleRate: sr,
        residualMsB,
        passbandQuarters,
        offlinePassbandQuarters,
        expectedUnityRms: 0.08 / Math.SQRT2,
        liveClamped,
        liveOpen,
        exportClamped,
        exportOpen,
        unclampedWindow,
        rampWindows,
        envCorr: envDot / Math.sqrt(Math.max(1e-30, envAA * envBB)),
        envRmsDiff: Math.sqrt(envDiffSq / Math.max(1, envCount)),
        preSeekRising,
        postSeekSubWindows,
      };
    }, WORKLET_TAP_SOURCE);

    expect(guard.getErrors(), 'Unexpected browser runtime errors').toEqual([]);

    // Part A: Exact passband unity at 0 dB ceiling (Quarter 0: 0.08 sine RMS ≈ 0.05657)
    // plus sub-threshold sweep parity across 0 -> -12 -> -3 dB matching offline LimiterEffect
    expect(res.passbandQuarters[0].finite).toBe(true);
    expect(res.passbandQuarters[0].peak).toBeLessThanOrEqual(0.088);
    expect(Math.abs(res.passbandQuarters[0].rms - res.expectedUnityRms)).toBeLessThan(0.003);
    for (let i = 0; i < res.passbandQuarters.length; i += 1) {
      const liveQ = res.passbandQuarters[i];
      const offQ = res.offlinePassbandQuarters[i];
      expect(liveQ.finite).toBe(true);
      expect(offQ.finite).toBe(true);
      expect(liveQ.peak, `Sub-threshold quarter ${i} exceeded -12 dB ceiling`).toBeLessThanOrEqual(0.2512);
      expect(Math.abs(liveQ.rms - offQ.rms), `Passband quarter ${i} live/offline RMS mismatch`).toBeLessThan(0.004);
      expect(Math.abs(liveQ.peak - offQ.peak), `Passband quarter ${i} live/offline peak mismatch`).toBeLessThan(0.012);
    }

    // Part B: Brickwall limiting at -12 dB (linear 0.2512 + tiny 4x oversampling margin) & open 0 dB
    expect(res.liveClamped.finite).toBe(true);
    expect(res.liveClamped.peak).toBeLessThanOrEqual(0.285);
    expect(res.liveClamped.rms).toBeGreaterThan(0.14);
    expect(res.exportClamped.peak).toBeLessThanOrEqual(0.285);
    expect(Math.abs(res.liveClamped.peak - res.exportClamped.peak)).toBeLessThan(0.025);

    expect(res.liveOpen.finite).toBe(true);
    expect(res.liveOpen.peak).toBeGreaterThan(0.80);
    expect(res.liveOpen.peak).toBeLessThan(0.90);
    expect(res.exportOpen.peak).toBeGreaterThan(0.80);
    expect(Math.abs(res.liveOpen.peak - res.exportOpen.peak)).toBeLessThan(0.025);

    // Negative control: un-limited signal stays near 0.85, failing the <= 0.285 ceiling bound
    expect(res.unclampedWindow.peak).toBeGreaterThan(0.80);

    // Smooth ceiling release progression across 8 consecutive 100 ms windows
    for (let i = 0; i < res.rampWindows.length; i += 1) {
      const w = res.rampWindows[i];
      expect(w.finite).toBe(true);
      expect(w.livePeak, `Ramp window ${i} exceeded ceiling + margin`).toBeLessThanOrEqual(w.ceilingLinAtEnd + 0.035);
      if (i > 0) {
        expect(w.livePeak, `Ramp window ${i} failed smooth rise`).toBeGreaterThanOrEqual(res.rampWindows[i - 1].livePeak - 0.005);
      }
    }
    expect(res.rampWindows[res.rampWindows.length - 1].livePeak - res.rampWindows[0].livePeak).toBeGreaterThan(0.45);
    expect(res.envCorr).toBeGreaterThan(0.99);
    expect(res.envRmsDiff).toBeLessThan(0.025);

    // Part C: Mid-ramp cancellation & re-anchoring holds -12 dB without pre-seek upward ceiling leakage
    expect(res.preSeekRising.finite).toBe(true);
    expect(res.preSeekRising.peak).toBeGreaterThan(0.31);
    for (const w of res.postSeekSubWindows) {
      expect(w.finite).toBe(true);
      expect(w.rms).toBeGreaterThan(0.14);
      expect(w.peak).toBeLessThanOrEqual(0.285);
    }

    const summary = {
      sr: res.sampleRate,
      residualMsB: Number(res.residualMsB.toFixed(3)),
      passbandLiveRms: res.passbandQuarters.map(q => Number(q.rms.toFixed(5))),
      passbandOffRms: res.offlinePassbandQuarters.map(q => Number(q.rms.toFixed(5))),
      passbandLivePeaks: res.passbandQuarters.map(q => Number(q.peak.toFixed(4))),
      expectedUnityRms: Number(res.expectedUnityRms.toFixed(5)),
      liveClampedPeak: Number(res.liveClamped.peak.toFixed(4)),
      exportClampedPeak: Number(res.exportClamped.peak.toFixed(4)),
      unclampedControlPeak: Number(res.unclampedWindow.peak.toFixed(4)),
      liveOpenPeak: Number(res.liveOpen.peak.toFixed(4)),
      rampLivePeaks: res.rampWindows.map(w => Number(w.livePeak.toFixed(3))),
      envCorr: Number(res.envCorr.toFixed(5)),
      envRmsDiff: Number(res.envRmsDiff.toFixed(5)),
      preSeekRisingPeak: Number(res.preSeekRising.peak.toFixed(4)),
      postSeekMaxPeak: Number(Math.max(...res.postSeekSubWindows.map(w => w.peak)).toFixed(4)),
    };
    console.log('[phase15-test4]', summary);
    reportCiNotice('phase15-test4-limiter-fx', summary);
  });
});
