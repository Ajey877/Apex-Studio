import { expect, test } from '@playwright/test';

const APP_URL = 'http://localhost:3000';

/**
 * Phase 16B Stage 2 — Real-Chromium Web Audio regression verification for
 * Song-mode Playlist audio-clip loop seams.
 *
 * Captures live PCM from Chromium's real Web Audio graph (`grossBeatNode` pre-master
 * tap via AudioWorkletProcessor) and verifies:
 *   1. Real-time loop wrap equal-power crossfades (`sin-in` / `cos-out`) across
 *      multiple wraps stay continuous and NaN-free without double-2 ms attenuation dips.
 *   2. Silent-target pre-boundary fade-outs (`[W - F, W]`) silence completely at `W`
 *      with zero post-retirement PCM leakage.
 *   3. Pre-commit wrap cancellation immediately retires future incoming sources (zero
 *      future-cancel leakage), and Chromium's `AudioParam.cancelAndHoldAtTime` mid-fade
 *      recovery + consecutive reschedule executes with zero `NotSupportedError`,
 *      zero `InvalidStateError`, and zero `NaN` / zero-drop clicks.
 *   4. High-rate 1-step loop wrapping at `300 BPM` + `compRegions` at `loopStart`
 *      maintains `connectedInstances <= (2 + K_max) * audibleClipCount`.
 */

async function installSeamPage(page: import('@playwright/test').Page) {
  const runtimeErrors: string[] = [];
  page.on('pageerror', err => runtimeErrors.push(`pageerror: ${String(err)}`));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      runtimeErrors.push(`console.error: ${msg.text()}`);
    }
  });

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

test.describe('Phase 16B Stage 2 — Song Loop Clip Seams (Chromium Web Audio)', () => {
  test('continuous crossfade PCM, anti-attenuation, and silent-target post-retirement silence', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await installSeamPage(page);

    const res = await page.evaluate(async () => {
      // @ts-ignore — Vite serves TS modules directly in browser tests.
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore — Vite serves TS modules directly in browser tests.
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      const workletCode = `
        class ApexSeamTap extends AudioWorkletProcessor {
          process(inputs, outputs) {
            const input = inputs[0] || [];
            const output = outputs[0] || [];
            for (const ch of output) ch.fill(0);
            const leftIn = input[0];
            const rightIn = input[1] || leftIn;
            const left = (leftIn && leftIn.length ? leftIn : new Float32Array(128)).slice();
            const right = (rightIn && rightIn.length ? rightIn : new Float32Array(128)).slice();
            this.port.postMessage({ frame: currentFrame, left: left.buffer, right: right.buffer }, [left.buffer, right.buffer]);
            return true;
          }
        }
        registerProcessor('apex-seam-tap', ApexSeamTap);
      `;

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-seam-tap', {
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
      e.grossBeatNode.connect(tap);
      tap.connect(ctx.destination);

      const makeDcBuffer = (seconds: number, amp: number) => {
        const len = Math.floor(seconds * sr);
        const buf = ctx.createBuffer(2, len, sr);
        for (let c = 0; c < 2; c += 1) buf.getChannelData(c).fill(amp);
        return buf;
      };

      const assembleCaptured = () => {
        if (blocks.length === 0) return { startFrame: 0, left: new Float32Array(0) };
        const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
        const startFrame = sorted[0].frame;
        const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
        const left = new Float32Array(Math.max(0, endFrame - startFrame));
        for (const b of sorted) {
          left.set(b.left, b.frame - startFrame);
        }
        return { startFrame, left };
      };

      const probeRange = (data: Float32Array, startFrame: number, fromSec: number, toSec: number) => {
        const s = Math.max(0, Math.round(fromSec * sr) - startFrame);
        const end = Math.min(data.length, Math.round(toSec * sr) - startFrame);
        let hasNaN = false;
        let minAbs = Infinity;
        let maxAbs = 0;
        let maxStep = 0;
        let sumSq = 0;
        let count = 0;
        for (let i = s; i < end; i += 1) {
          const v = data[i];
          if (!Number.isFinite(v)) {
            hasNaN = true;
            continue;
          }
          const mag = Math.abs(v);
          if (mag < minAbs) minAbs = mag;
          if (mag > maxAbs) maxAbs = mag;
          sumSq += v * v;
          count += 1;
          if (i > s && Number.isFinite(data[i - 1])) {
            maxStep = Math.max(maxStep, Math.abs(v - data[i - 1]));
          }
        }
        return { hasNaN, minAbs, maxAbs, maxStep, rms: count > 0 ? Math.sqrt(sumSq / count) : 0, count };
      };

      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];

      // 1) Continuous 4-bar DC clip across 0.25-bar (0.25s at 240 BPM) loop -> 4+ chained wraps
      e.stop();
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.setMasterVolume(1);
      e.setBpm(240);
      e.setSampleBuffer('dc-cross', makeDcBuffer(12, 0.5));
      e.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 });

      const crossClip: any = {
        id: 'cr-cross',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 4,
        type: 'audio',
        color: '#00e5ff',
        name: 'Cross',
        audioBufferId: 'dc-cross',
      };

      blocks = [];
      capturing = true;
      e.play([], [crossClip], 'song', undefined, tracks);
      const crossOrigin = e.transport.clockOrigin;
      let peakConnected = 0;
      let peakBound = 0;
      while (ctx.currentTime < crossOrigin + 1.35) {
        const m = e.getSongLoopSeamMetrics();
        peakConnected = Math.max(peakConnected, m.connectedInstances);
        peakBound = Math.max(peakBound, m.conservativeConnectedBound);
        await new Promise(r => setTimeout(r, 20));
      }
      capturing = false;
      e.stop();

      const crossPcm = assembleCaptured();
      const wrapStats = [];
      for (let w = 1; w <= 4; w += 1) {
        const boundary = crossOrigin + w * 0.25;
        wrapStats.push(probeRange(crossPcm.left, crossPcm.startFrame, boundary - 0.005, boundary + 0.015));
      }
      const overallCrossHasNaN = wrapStats.some(s => s.hasNaN);

      // 2) Silent-target lane fade-out `[W - F, W]` + zero post-retirement leakage
      e.setSampleBuffer('dc-silent', makeDcBuffer(12, 0.5));
      e.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.5 }); // W = 0.50s
      const silentClip: any = {
        id: 'cr-silent',
        trackIndex: 0,
        startBar: 0.25, // plays [0.25, 0.50], fades [0.490, 0.500], retires <=0.502, re-enters only at 0.75
        lengthBars: 2,
        type: 'audio',
        color: '#00e5ff',
        name: 'Silent Target',
        audioBufferId: 'dc-silent',
      };
      blocks = [];
      capturing = true;
      e.play([], [silentClip], 'song', undefined, tracks);
      const silentOrigin = e.transport.clockOrigin;
      while (ctx.currentTime < silentOrigin + 0.58) {
        await new Promise(r => setTimeout(r, 20));
      }
      const postMetrics = e.getSongLoopSeamMetrics();
      capturing = false;
      e.stop();
      try { e.grossBeatNode.disconnect(tap); } catch {}
      try { tap.disconnect(); } catch {}

      const silentPcm = assembleCaptured();
      const preFade = probeRange(silentPcm.left, silentPcm.startFrame, silentOrigin + 0.27, silentOrigin + 0.45);
      const postRetire = probeRange(silentPcm.left, silentPcm.startFrame, silentOrigin + 0.505, silentOrigin + 0.575);

      return {
        overallCrossHasNaN,
        wrapStats,
        peakConnected,
        peakBound,
        preFade,
        postRetire,
        postMetrics,
      };
    });

    expect(guard.getErrors()).toEqual([]);
    expect(res.overallCrossHasNaN).toBe(false);
    expect(res.peakConnected).toBeLessThanOrEqual(res.peakBound);
    for (const stat of res.wrapStats) {
      expect(stat.count).toBeGreaterThan(100);
      expect(stat.minAbs).toBeGreaterThanOrEqual(0.45);
      expect(stat.maxStep).toBeLessThan(0.025);
    }
    expect(res.preFade.hasNaN).toBe(false);
    expect(res.preFade.rms).toBeGreaterThan(0.45);
    expect(res.postRetire.hasNaN).toBe(false);
    expect(res.postRetire.maxAbs).toBeLessThan(1e-4);
    expect(res.postMetrics.audibleInstances).toBe(0);
    expect(res.postMetrics.retiringInstances).toBe(0);
  });

  test('pre-commit cancel leaves zero future leakage, and Chromium cancelAndHoldAtTime mid-fade recovery + reschedule succeeds cleanly', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await installSeamPage(page);

    const res = await page.evaluate(async () => {
      // @ts-ignore — Vite serves TS modules directly in browser tests.
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore — Vite serves TS modules directly in browser tests.
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      const hasCancelAndHold = typeof (AudioParam.prototype as unknown as { cancelAndHoldAtTime?: unknown }).cancelAndHoldAtTime === 'function';

      const workletCode = `
        class ApexCancelTap extends AudioWorkletProcessor {
          process(inputs, outputs) {
            const input = inputs[0] || [];
            const output = outputs[0] || [];
            for (const ch of output) ch.fill(0);
            const leftIn = input[0];
            const left = (leftIn && leftIn.length ? leftIn : new Float32Array(128)).slice();
            this.port.postMessage({ frame: currentFrame, left: left.buffer }, [left.buffer]);
            return true;
          }
        }
        registerProcessor('apex-cancel-tap', ApexCancelTap);
      `;

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);

      const tap = new AudioWorkletNode(ctx, 'apex-cancel-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      let capturing = false;
      let blocks: Array<{ frame: number; left: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({ frame: ev.data.frame, left: new Float32Array(ev.data.left) });
      };
      e.grossBeatNode.connect(tap);
      tap.connect(ctx.destination);

      const buf = ctx.createBuffer(2, sr * 12, sr);
      for (let c = 0; c < 2; c += 1) buf.getChannelData(c).fill(0.5);
      e.setSampleBuffer('dc-cancel', buf);

      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];

      // 1a) Pre-commit wrap cancellation immediately retires future incoming instance
      e.stop();
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.setMasterVolume(1);
      e.setBpm(60);
      e.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 });
      const clip1: any = {
        id: 'pre-cancel',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 2,
        type: 'audio',
        color: '#00e5ff',
        name: 'PreCancel',
        audioBufferId: 'dc-cancel',
      };
      e.play([], [clip1], 'song', undefined, tracks);
      let cancelledPreCommit = false;
      const preDeadline = Date.now() + 2500;
      while (Date.now() < preDeadline) {
        const m = e.getSongLoopSeamMetrics();
        if (m.pendingWrapCount > 0) {
          e.setPlaylistLoop(undefined);
          cancelledPreCommit = e.getSongLoopSeamMetrics().pendingWrapCount === 0;
          break;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      const afterPreCancelMetrics = e.getSongLoopSeamMetrics();
      e.stop();

      // 1b) Pre-commit wrap cancellation PCM leakage check:
      // Clip plays [0, 0.125) bars = [0, 0.50s) at 60 BPM, then goes silent before W=1.00s.
      // Cancel pending wrap when pendingWrapCount > 0 (~0.65s), keep rendering past W=1.00s to 1.25s,
      // and prove zero audible leakage in real Chromium PCM across cancelled incoming start time W!
      e.setBpm(60);
      e.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.25 });
      const preLeakClip: any = {
        id: 'pre-cancel-pcm',
        trackIndex: 0,
        startBar: 0,
        lengthBars: 0.125,
        type: 'audio',
        color: '#00e5ff',
        name: 'PreCancelPcm',
        audioBufferId: 'dc-cancel',
      };
      blocks = [];
      capturing = true;
      e.play([], [preLeakClip], 'song', undefined, tracks);
      const preLeakOrigin = e.transport.clockOrigin;
      const preLeakW = preLeakOrigin + 1.00;
      let cancelledLeakWrap = false;
      while (ctx.currentTime < preLeakOrigin + 1.25) {
        if (!cancelledLeakWrap && e.getSongLoopSeamMetrics().pendingWrapCount > 0) {
          e.setPlaylistLoop(undefined);
          cancelledLeakWrap = e.getSongLoopSeamMetrics().pendingWrapCount === 0;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      capturing = false;
      e.stop();
      let preLeakPass0Rms = 0;
      let preLeakWindow = { count: 0, hasNaN: false, maxAbs: 0, rms: 0 };
      {
        const sorted = blocks.slice().sort((a, b) => a.frame - b.frame);
        if (sorted.length > 0) {
          const startFrame = sorted[0].frame;
          const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
          const left = new Float32Array(Math.max(0, endFrame - startFrame));
          for (const b of sorted) left.set(b.left, b.frame - startFrame);
          const p0S = Math.max(0, Math.round((preLeakOrigin + 0.05) * sr) - startFrame);
          const p0E = Math.min(left.length, Math.round((preLeakOrigin + 0.45) * sr) - startFrame);
          let p0Sq = 0;
          for (let i = p0S; i < p0E; i += 1) p0Sq += left[i] * left[i];
          preLeakPass0Rms = p0E > p0S ? Math.sqrt(p0Sq / (p0E - p0S)) : 0;

          const wS = Math.max(0, Math.round((preLeakW - 0.02) * sr) - startFrame);
          const wE = Math.min(left.length, Math.round((preLeakW + 0.20) * sr) - startFrame);
          let sq = 0;
          let maxAbs = 0;
          let hasNaN = false;
          let count = 0;
          for (let i = wS; i < wE; i += 1) {
            const v = left[i];
            if (!Number.isFinite(v)) {
              hasNaN = true;
              continue;
            }
            maxAbs = Math.max(maxAbs, Math.abs(v));
            sq += v * v;
            count += 1;
          }
          preLeakWindow = { count, hasNaN, maxAbs, rms: count > 0 ? Math.sqrt(sq / count) : 0 };
        }
      }

      // 2) Live Chromium cancelAndHoldAtTime mid-fade cancellation + immediate reschedule on production graph.
      // Driven via real Chromium OfflineAudioContext.suspend(boundary - 5 ms) against a production
      // AudioEngine (isOfflineRendering === false) so Chromium's Blink AudioParam.cancelAndHoldAtTime,
      // linearRampToValueAtTime, and setValueCurveAtTime execute deterministically mid-fade without
      // 10 ms real-time VM audio-buffer IPC drift.
      let midFadeResult = { capturedMidFade: false, hasNaN: false, minAbs: 0, maxStep: 0, rampKindAfterResched: '', incomingRampKind: '' };
      {
        // @ts-ignore — Vite serves TS modules directly in browser tests.
        const { audioDeviceManager } = await import('/src/audio/audioDeviceManager.ts');
        const OrigAudioCtx = (window as any).AudioContext;
        const offSr = 44100;
        const offDuration = 0.70;
        const offCtx = new OfflineAudioContext(2, Math.round(offSr * offDuration), offSr);
        const origOffResume = offCtx.resume.bind(offCtx);
        let renderingStarted = false;
        (offCtx as any).resume = () => (renderingStarted ? origOffResume() : Promise.resolve());

        let offlineEngine: any = null;
        try {
          (window as any).AudioContext = function () {
            return offCtx;
          };
          offlineEngine = new (e.constructor as new () => typeof e)();
          offlineEngine.init();
          (window as any).AudioContext = OrigAudioCtx;
          await offlineEngine.prepareMasteringLimiter(offlineEngine.masteringProcessor);
          offlineEngine.setMasteringState({ ...masteringDefaults, enabled: false });
          offlineEngine.setMasterVolume(1);

          const offDc = offCtx.createBuffer(2, Math.round(6 * offSr), offSr);
          for (let c = 0; c < 2; c += 1) offDc.getChannelData(c).fill(0.5);
          offlineEngine.setSampleBuffer('dc-cancel', offDc);
          offlineEngine.setBpm(240); // 1 bar = 1.0s
          offlineEngine.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 0.5 }); // W = 0.50s
          const silentClip: any = {
            id: 'mid-fade-clip',
            trackIndex: 0,
            startBar: 0.05,
            lengthBars: 4,
            type: 'audio',
            color: '#00e5ff',
            name: 'MidFade',
            audioBufferId: 'dc-cancel',
          };

          offlineEngine.play([], [silentClip], 'song', undefined, tracks);
          const origin = offlineEngine.transport.clockOrigin;
          const boundary = origin + 0.50;
          const midFadeTriggerTime = boundary - 0.005;
          const checkpoints = [0.08, 0.16, 0.24, 0.32, 0.40, 0.46, midFadeTriggerTime];
          let nextIdx = 0;
          let suspension: Promise<void> | null = offCtx.suspend(checkpoints[nextIdx]);
          renderingStarted = true;
          const rendering = offCtx.startRendering();
          while (suspension) {
            await suspension;
            const t = checkpoints[nextIdx];
            if (Math.abs(t - midFadeTriggerTime) < 1e-4) {
              const incomingRestore: any = { ...silentClip, startBar: 0 };
              offlineEngine.synchronizePlaybackState({ clips: [incomingRestore] });
              const active = [...offlineEngine.activeClipInstances.values()].filter(
                (i: any) => !i.retired && i.clipId === 'mid-fade-clip',
              );
              const outgoing = active.find((i: any) => i.startAudioTime < boundary - 1e-4);
              const incoming = active.find((i: any) => Math.abs(i.startAudioTime - boundary) < 1e-4);
              midFadeResult.capturedMidFade = true;
              midFadeResult.rampKindAfterResched = outgoing?.activeRamp?.kind ?? '';
              midFadeResult.incomingRampKind = incoming?.activeRamp?.kind ?? '';
            } else {
              offlineEngine.transport?.schedule?.();
            }
            nextIdx += 1;
            suspension = nextIdx < checkpoints.length ? offCtx.suspend(checkpoints[nextIdx]) : null;
            await origOffResume();
          }
          const rendered = await rendering;
          offlineEngine.stop();

          const left = rendered.getChannelData(0);
          const s = Math.max(0, Math.round((boundary - 0.015) * offSr));
          const end = Math.min(left.length, Math.round((boundary + 0.020) * offSr));
          let hasNaN = false;
          let minAbs = Infinity;
          let maxStep = 0;
          for (let i = s; i < end; i += 1) {
            if (!Number.isFinite(left[i])) {
              hasNaN = true;
              continue;
            }
            minAbs = Math.min(minAbs, Math.abs(left[i]));
            if (i > s && Number.isFinite(left[i - 1])) {
              maxStep = Math.max(maxStep, Math.abs(left[i] - left[i - 1]));
            }
          }
          midFadeResult.hasNaN = hasNaN;
          midFadeResult.minAbs = Number.isFinite(minAbs) ? minAbs : 0;
          midFadeResult.maxStep = maxStep;
        } finally {
          (window as any).AudioContext = OrigAudioCtx;
          try { offlineEngine?.stop?.(); } catch {}
          try { offlineEngine?.disposeMasterMeasurementTap?.(); } catch {}
          try { audioDeviceManager.bindAudioContext(ctx); } catch {}
        }
      }

      try { e.grossBeatNode.disconnect(tap); } catch {}
      try { tap.disconnect(); } catch {}

      return {
        hasCancelAndHold,
        cancelledPreCommit,
        afterPreCancelMetrics,
        cancelledLeakWrap,
        preLeakPass0Rms,
        preLeakWindow,
        midFadeResult,
      };
    });

    expect(guard.getErrors()).toEqual([]);
    expect(res.hasCancelAndHold).toBe(true);
    expect(res.cancelledPreCommit).toBe(true);
    expect(res.afterPreCancelMetrics.pendingWrapCount).toBe(0);
    expect(res.afterPreCancelMetrics.connectedInstances).toBe(1);
    expect(res.cancelledLeakWrap).toBe(true);
    expect(res.preLeakPass0Rms).toBeGreaterThan(0.45);
    expect(res.preLeakWindow.count).toBeGreaterThan(2000);
    expect(res.preLeakWindow.hasNaN).toBe(false);
    expect(res.preLeakWindow.maxAbs).toBeLessThan(1e-4);
    expect(res.preLeakWindow.rms).toBeLessThan(1e-4);
    expect(res.midFadeResult.capturedMidFade).toBe(true);
    expect(res.midFadeResult.hasNaN).toBe(false);
    expect(res.midFadeResult.minAbs).toBeGreaterThan(0.25);
    expect(res.midFadeResult.maxStep).toBeLessThan(0.025);
    expect(res.midFadeResult.rampKindAfterResched).toBe('cos-out');
    expect(res.midFadeResult.incomingRampKind).toBe('sin-in');
  });

  test('300 BPM 1-step loop + compRegions at loopStart respects bounded node retention without Web Audio errors', async ({ page }) => {
    test.setTimeout(120_000);
    const guard = await installSeamPage(page);

    const res = await page.evaluate(async () => {
      // @ts-ignore — Vite serves TS modules directly in browser tests.
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore — Vite serves TS modules directly in browser tests.
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const sr = ctx.sampleRate;

      const makeTone = (freq: number) => {
        const buf = ctx.createBuffer(2, sr * 10, sr);
        for (let c = 0; c < 2; c += 1) {
          const d = buf.getChannelData(c);
          for (let i = 0; i < d.length; i += 1) d[i] = 0.25 * Math.sin((2 * Math.PI * freq * i) / sr);
        }
        return buf;
      };

      e.stop();
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.setMasterVolume(1);
      e.setBpm(300); // 1 step = 0.050s => K_max = 3
      e.setSampleBuffer('b1', makeTone(220));
      e.setSampleBuffer('b2', makeTone(440));
      e.setPlaylistLoop({ enabled: true, startBar: 0, endBar: 1 / 16 });

      const compRegions = [
        { id: 'r1', startBar: 0, lengthBars: 0.03, takeIndex: 0, crossfadeBars: 0.01 },
        { id: 'r2', startBar: 0.03, lengthBars: 1.97, takeIndex: 1, crossfadeBars: 0 },
      ];
      const clips: any[] = [
        { id: 's1', trackIndex: 0, startBar: 0, lengthBars: 2, type: 'audio', color: '#00e5ff', name: 'S1', audioBufferId: 'b1' },
        { id: 'comp-a', trackIndex: 1, startBar: 0, lengthBars: 2, type: 'audio', color: '#00e5ff', name: 'CA', audioBufferId: 'b1', takeGroupId: 'cg', takeIndex: 0, activeTakeIndex: 0, compRegions },
        { id: 'comp-b', trackIndex: 1, startBar: 0, lengthBars: 2, type: 'audio', color: '#00e5ff', name: 'CB', audioBufferId: 'b2', takeGroupId: 'cg', takeIndex: 1, activeTakeIndex: 0, compRegions },
      ];
      const tracks: any[] = [
        { id: 0, name: 'Master', color: '#3b82f6', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 2, name: 'Insert 2', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];

      e.play([], clips, 'song', undefined, tracks);
      const origin = e.transport.clockOrigin;
      let peakConnected = 0;
      let peakAudible = 0;
      let peakFuture = 0;
      let peakRetiring = 0;
      let maxBound = 0;
      let overBoundCount = 0;

      while (ctx.currentTime < origin + 2.1) {
        const m = e.getSongLoopSeamMetrics();
        peakConnected = Math.max(peakConnected, m.connectedInstances);
        peakAudible = Math.max(peakAudible, m.audibleInstances);
        peakFuture = Math.max(peakFuture, m.futureInstances);
        peakRetiring = Math.max(peakRetiring, m.retiringInstances);
        maxBound = Math.max(maxBound, m.conservativeConnectedBound);
        if (m.conservativeConnectedBound > 0 && m.connectedInstances > m.conservativeConnectedBound) {
          overBoundCount += 1;
        }
        await new Promise(r => setTimeout(r, 20));
      }

      const wrapsObserved = Math.floor((ctx.currentTime - origin) / 0.050);
      e.stop();
      const afterStop = e.getSongLoopSeamMetrics();

      return {
        wrapsObserved,
        peakConnected,
        peakAudible,
        peakFuture,
        peakRetiring,
        maxBound,
        overBoundCount,
        afterStop,
      };
    });

    expect(guard.getErrors()).toEqual([]);
    expect(res.wrapsObserved).toBeGreaterThanOrEqual(35);
    expect(res.overBoundCount).toBe(0);
    expect(res.peakConnected).toBeLessThanOrEqual(res.maxBound);
    expect(res.afterStop.connectedInstances).toBe(0);
    expect(res.afterStop.retiringInstances).toBe(0);
  });
});
