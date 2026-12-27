import { expect, test, type Page } from '@playwright/test';

const APP_URL = 'http://localhost:3000';

/**
 * Phase 17 — Real-Chromium Web Audio acceptance suite for per-audio-clip gain.
 *
 * Uses the production `audioEngine` served by Vite (real `AudioContext` /
 * `OfflineAudioContext`, real `AudioParam` scheduling, and a test-only
 * `AudioWorklet` parallel PCM tap on the master bus). No production engine
 * code or Web Audio implementation is mocked or polyfilled. A constant-DC
 * sample buffer makes the rendered sample equal to the total gain at that
 * instant, so the −6 dB (0.501187…) and +6 dB (1.995262…) ratios are measured
 * on live Chromium scheduling output, complementing the Node
 * `phase17.clipGain.test.ts` harness (whose `web-audio-engine` exponential
 * ramps asymptote to a ~1e-4 floor that Chromium does not reproduce).
 */
const MINUS_6_DB = 0.5011872336272722;
const PLUS_6_DB = 1.9952623149688795;

function reportCiNotice(title: string, details: unknown): void {
  if (!process.env.GITHUB_ACTIONS) return;
  const message = JSON.stringify(details)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
  process.stdout.write(`::notice title=${title}::${message}\n`);
}

async function setupClipGainTestPage(page: Page) {
  const runtimeErrors: string[] = [];
  page.on('pageerror', err => runtimeErrors.push(`pageerror: ${String(err)}`));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      runtimeErrors.push(`console.error: ${msg.text()}`);
    }
  });

  // Keep the full React UI tree from asynchronously overwriting engine state
  // while the production audio engine runs under direct browser inspection.
  await page.route(APP_URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body></body></html>',
    }),
  );
  await page.goto(APP_URL);
  return { getErrors: () => runtimeErrors.slice() };
}

const WORKLET_TAP_SOURCE = `
  class ApexPhase17Tap extends AudioWorkletProcessor {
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
  registerProcessor('apex-phase17-tap', ApexPhase17Tap);
`;

test.describe('Phase 17 — Per-Audio-Clip Gain (Chromium Web Audio)', () => {
  test.setTimeout(120_000);

  test('offline renderTimelineOffline applies −6 dB and +6 dB at the exact ratios, with absent gainDb at unity', async ({ page }) => {
    const guard = await setupClipGainTestPage(page);
    const res = await page.evaluate(async () => {
      // @ts-ignore — browser-side module served directly by Vite.
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      const SR = 48000;
      const seedCtx = new OfflineAudioContext(2, 8 * SR, SR);
      const dc = seedCtx.createBuffer(2, 8 * SR, SR);
      dc.getChannelData(0).fill(0.8);
      dc.getChannelData(1).fill(0.8);
      e.setSampleBuffer('p17-dc', dc);

      const mixer = [
        { id: 0, name: 'Master', color: '#fff', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];
      const ch: any = {
        id: 'ch-p17', name: 'Clip Source', color: '#10b981', instrumentType: 'sampler',
        sampleUrl: 'p17-dc', mixerTrackId: 1, volume: 1, pan: 0, pitch: 0, mute: false, solo: false,
        steps: [], notes: [], synthParams: e.getDefaultSynthParams(),
      };
      const clip = (gainDb?: number) => ({
        id: 'clip-gain', trackIndex: 0, startBar: 0, lengthBars: 1, type: 'audio',
        audioBufferId: 'p17-dc', channelId: 'ch-p17', color: '#10b981', name: 'Gain Clip', gainDb,
      });
      const mid = (buf: AudioBuffer) => buf.getChannelData(0)[Math.round(1.0 * buf.sampleRate)];

      const unity = await e.renderTimelineOffline([ch], [clip(0)], mixer, 120, 1, SR, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master');
      const absent = await e.renderTimelineOffline([ch], [clip()], mixer, 120, 1, SR, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master');
      const minus6 = await e.renderTimelineOffline([ch], [clip(-6)], mixer, 120, 1, SR, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master');
      const plus6 = await e.renderTimelineOffline([ch], [clip(6)], mixer, 120, 1, SR, false, 'song', undefined, undefined, undefined, 0, undefined, 'pre-master');

      return {
        unityMid: mid(unity),
        absentMid: mid(absent),
        minus6Ratio: mid(minus6) / mid(unity),
        plus6Ratio: mid(plus6) / mid(unity),
      };
    });
    reportCiNotice('Phase 17 offline ratios', res);
    expect(res.unityMid).toBeGreaterThan(0.1);
    expect(Math.abs(res.absentMid - res.unityMid)).toBeLessThan(1e-9);
    expect(Math.abs(res.minus6Ratio - MINUS_6_DB)).toBeLessThan(1e-4);
    expect(Math.abs(res.plus6Ratio - PLUS_6_DB)).toBeLessThan(1e-4);
    expect(guard.getErrors()).toEqual([]);
  });

  test('live playback applies clip gain, and a mid-playback edit ramps without restarting the source', async ({ page }) => {
    const guard = await setupClipGainTestPage(page);
    const res = await page.evaluate(async workletCode => {
      // @ts-ignore — browser-side module served directly by Vite.
      const { audioEngine: e } = await import('/src/audio/audioEngine.ts');
      // @ts-ignore
      const { DEFAULT_MASTERING_SUITE_STATE: masteringDefaults } = await import('/src/audio/masteringState.ts');

      e.init();
      const ctx: AudioContext = e.getContext();
      await ctx.resume();
      const SR = ctx.sampleRate;
      e.setMasteringState({ ...masteringDefaults, enabled: false });
      e.setMasterVolume(1);

      const blobUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(blobUrl);
      URL.revokeObjectURL(blobUrl);
      const tap = new AudioWorkletNode(ctx, 'apex-phase17-tap', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        channelCount: 2,
        channelCountMode: 'explicit',
      });
      const t0 = ctx.currentTime;
      let capturing = false;
      const blocks: Array<{ frame: number; left: Float32Array; right: Float32Array }> = [];
      tap.port.onmessage = (ev: MessageEvent) => {
        if (!capturing) return;
        blocks.push({
          frame: ev.data.frame,
          left: new Float32Array(ev.data.left),
          right: new Float32Array(ev.data.right),
        });
      };
      // @ts-ignore — production analyser tap point (same as phase15 spec).
      e.masterAnalyser.connect(tap);
      tap.connect(ctx.destination);

      const dc = ctx.createBuffer(2, Math.round(30 * SR), SR);
      dc.getChannelData(0).fill(0.5);
      dc.getChannelData(1).fill(0.5);
      e.setSampleBuffer('p17-live-dc', dc);
      e.setBpm(120);

      const mixer = [
        { id: 0, name: 'Master', color: '#fff', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
        { id: 1, name: 'Insert 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false, fxSlots: [], peakL: 0, peakR: 0 },
      ];
      const tracks = [{ id: 0, name: 'Track 1', color: '#00e5ff', volume: 1, pan: 0, mute: false, solo: false }];
      const clip: any = {
        id: 'live-clip', trackIndex: 0, startBar: 0, lengthBars: 4, type: 'audio',
        audioBufferId: 'p17-live-dc', color: '#00e5ff', name: 'Live Clip',
      };

      const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
      const assemble = () => {
        if (blocks.length === 0) return { startFrame: t0 * SR, left: new Float32Array(0) };
        const sorted = [...blocks].sort((a, b) => a.frame - b.frame);
        const startFrame = sorted[0].frame;
        const endFrame = sorted[sorted.length - 1].frame + sorted[sorted.length - 1].left.length;
        const left = new Float32Array(Math.max(0, endFrame - startFrame));
        for (const b of sorted) left.set(b.left, b.frame - startFrame);
        return { startFrame, left };
      };
      const rmsInWindow = (fromSec: number, toSec: number) => {
        const { startFrame, left } = assemble();
        const a = Math.max(0, Math.floor((t0 + fromSec) * SR) - startFrame);
        const b = Math.min(left.length, Math.floor((t0 + toSec) * SR) - startFrame);
        if (b <= a) return 0;
        let sum = 0;
        for (let i = a; i < b; i += 1) sum += left[i] * left[i];
        return Math.sqrt(sum / (b - a));
      };

      e.play([], [clip], 'song', undefined, mixer, undefined, tracks);
      const originFrame = (e as any).transport?.clockOrigin ?? 0;
      const playStart = Math.max(t0, originFrame);
      capturing = true;
      await wait(1100);
      const unityRms = rmsInWindow(playStart - t0 + 0.3, playStart - t0 + 1.0);

      const instancesBefore = [...((e as any).activeClipInstances?.values() ?? [])]
        .filter((i: any) => !i.retired && i.clipId === 'live-clip');
      const instanceIdsBefore = instancesBefore.map((i: any) => i.instanceId);

      e.synchronizePlaybackState({ clips: [{ ...clip, gainDb: -6 }] });
      const instancesAfter = [...((e as any).activeClipInstances?.values() ?? [])]
        .filter((i: any) => !i.retired && i.clipId === 'live-clip');
      const instanceIdsAfter = instancesAfter.map((i: any) => i.instanceId);

      await wait(800);
      const treatedRms = rmsInWindow(playStart - t0 + 1.3, playStart - t0 + 1.85);
      capturing = false;
      e.stop();
      tap.disconnect();

      return {
        unityRms,
        treatedRms,
        ratio: unityRms > 0 ? treatedRms / unityRms : 0,
        instanceIdsBefore,
        instanceIdsAfter,
      };
    }, WORKLET_TAP_SOURCE);
    reportCiNotice('Phase 17 live edit', res);
    expect(res.unityRms).toBeGreaterThan(0.05);
    expect(res.instanceIdsAfter).toEqual(res.instanceIdsBefore);
    expect(Math.abs(res.ratio - MINUS_6_DB)).toBeLessThan(2e-3);
    expect(guard.getErrors()).toEqual([]);
  });
});
