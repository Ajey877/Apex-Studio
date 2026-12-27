import { expect, test, type Locator, type Page } from '@playwright/test';

const APP_URL = 'http://localhost:3000';

/**
 * Phase 17 (review correction) — real-DOM history-grouping interaction test
 * for `ClipGainControl`, run in Chromium against the full production app
 * (same full-app pattern as `fullPatternPlaylist.spec.ts`: seeded project
 * persisted through the production persistence layer, reloaded, clip
 * selected in the real PlaylistArranger, real mouse/keyboard events, real
 * App undo button).
 *
 * The reviewed defect: pointer-up ended the playlist history interaction
 * while the slider stayed focused, so subsequent arrow-key steps each
 * created their own history entry. The correction tracks pointer and
 * keyboard as independent modalities sharing one start/end pair: pointer
 * ends on up/cancel, keyboard groups until blur.
 *
 * Each test seeds a project with one audio clip (unity gain), reloads, and
 * selects it. History entries are observed behaviorally through the real
 * Undo button: an interaction is one entry iff a single Undo reverts the
 * whole run and lands exactly on the pre-run value.
 */

async function seedAudioClipProject(page: Page): Promise<void> {
  // Seed from a stubbed blank page so no running app instance can autosave
  // over the record between persist and reload.
  await page.route(APP_URL, route =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><html><body></body></html>',
    }),
  );
  await page.goto(APP_URL);
  await page.evaluate(async () => {
    // @ts-ignore — Vite modules served directly by the dev server.
    const { createDefaultProjectState } = await import('/src/state/projectState.ts');
    // @ts-ignore
    const { serializeProjectState } = await import('/src/state/projectPersistence.ts');
    // @ts-ignore
    const persistence = await import('/src/audio/audioPersistence.ts');
    const { persistProjectStateRecord, persistAudioClip, deletePersistedProjectState } = persistence;
    // @ts-ignore
    const { audioBufferToWav } = await import('/src/audio/wavEncoder.ts');

    const state = createDefaultProjectState();
    const track = state.playlistTracks?.[0]
      ?? { id: 0, name: 'Track 1', color: '#10b981', volume: 1, pan: 0, mute: false, solo: false };
    state.playlistTracks = [track];
    state.playlistClips = [{
      id: 'p17-ui-clip',
      trackIndex: 0,
      startBar: 0,
      lengthBars: 4,
      type: 'audio',
      audioBufferId: 'p17-ui-buf',
      color: '#10b981',
      name: 'Gain UI Clip',
    }];
    const seedCtx = new OfflineAudioContext(1, 4800, 48000);
    const buffer = seedCtx.createBuffer(1, 4800, 48000);
    buffer.getChannelData(0).fill(0.5);
    await deletePersistedProjectState().catch(() => undefined);
    await persistAudioClip('p17-ui-buf', audioBufferToWav(buffer, 16));
    await persistProjectStateRecord(serializeProjectState(state));
  });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await page.goto(APP_URL);
}

async function selectSeededClip(page: Page): Promise<{ arranger: Locator; slider: Locator; undo: Locator }> {
  await page.locator('#nav-playlist').click();
  const arranger = page.locator('#fl-playlist-arranger');
  await expect(arranger).toBeVisible({ timeout: 30_000 });
  await arranger.locator('[data-clip-id="p17-ui-clip"]').click();
  const slider = arranger.locator('#selected-clip-gain');
  await expect(slider).toBeVisible({ timeout: 30_000 });
  const undo = arranger.getByRole('button', { name: 'Undo', exact: true });
  await expect(undo).toBeDisabled({ timeout: 30_000 });
  return { arranger, slider, undo };
}

const gainOf = async (slider: Locator): Promise<number> =>
  slider.evaluate(el => (el as HTMLInputElement).valueAsNumber);

const blurSlider = async (slider: Locator): Promise<void> => {
  await slider.evaluate(el => (el as HTMLElement).blur());
  await expect.poll(async () =>
    slider.evaluate(el => document.activeElement !== el),
  ).toBe(true);
};

async function expectGain(slider: Locator, expected: number): Promise<void> {
  await expect.poll(async () => gainOf(slider)).toBeCloseTo(expected, 6);
}

test.describe('Phase 17 — Clip gain history grouping (real app, Chromium)', () => {
  test.setTimeout(120_000);

  test('mouse-focused slider: arrow keys step 0.1 dB and form ONE undoable interaction closed by blur', async ({ page }) => {
    await seedAudioClipProject(page);
    const { slider, undo } = await selectSeededClip(page);
    await expectGain(slider, 0);

    // Focus WITH THE MOUSE: a real click at the slider centre. The click
    // itself is a pointer interaction (commits on release); record its
    // resulting value as the baseline the keyboard run must return to.
    await slider.click();
    await expect.poll(async () =>
      slider.evaluate(el => document.activeElement === el),
    ).toBe(true);
    const afterClick = await gainOf(slider);
    await expect(undo).toBeEnabled(); // pointer interaction committed on release

    // Multiple arrow presses: exactly +0.1 dB each, from the post-click value.
    for (let i = 1; i <= 3; i += 1) {
      await page.keyboard.press('ArrowRight');
      await expectGain(slider, afterClick + i * 0.1);
    }

    // Still focused: the keyboard interaction is open (grouped, uncommitted).
    // Blur closes it as exactly one entry: one Undo reverts all three steps
    // back to the post-click value, and a second Undo reverts the click.
    await blurSlider(slider);
    await expect(undo).toBeEnabled();
    await undo.click();
    await expectGain(slider, afterClick);
    await undo.click();
    await expectGain(slider, 0);
    await expect(undo).toBeDisabled();
  });

  test('keyboard-only run: focus alone records nothing, arrows group until blur, one Undo reverts all', async ({ page }) => {
    await seedAudioClipProject(page);
    const { slider, undo } = await selectSeededClip(page);

    await slider.focus();
    await expect(undo).toBeDisabled(); // focus alone must not open/commit an interaction

    for (let i = 1; i <= 3; i += 1) {
      await page.keyboard.press('ArrowRight');
      await expectGain(slider, i * 0.1);
    }
    await page.keyboard.press('ArrowLeft');
    await expectGain(slider, 0.2);

    await blurSlider(slider);
    await expect(undo).toBeEnabled();
    await undo.click();
    await expectGain(slider, 0);
    await expect(undo).toBeDisabled(); // exactly one entry was created
  });

  test('pointer drag: continuous adjustments group into one history entry on release', async ({ page }) => {
    await seedAudioClipProject(page);
    const { slider, undo } = await selectSeededClip(page);
    await expectGain(slider, 0);

    const box = await slider.boundingBox();
    expect(box).not.toBeNull();
    // 0 dB sits at (0 − (−60)) / 72 ≈ 83.3% of the track.
    const x0 = box!.x + box!.width * 0.8333;
    const y = box!.y + box!.height / 2;
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await expect.poll(async () =>
      slider.evaluate(el => document.activeElement === el),
    ).toBe(true);
    await page.mouse.move(x0 + 18, y, { steps: 6 });
    const duringDrag = await gainOf(slider);
    expect(duringDrag).toBeGreaterThan(0.5); // drag really changed the value
    await expect(undo).toBeDisabled(); // still inside the open interaction

    await page.mouse.up();
    await expect(undo).toBeEnabled(); // released: one grouped entry committed
    await undo.click();
    await expectGain(slider, 0);
    await expect(undo).toBeDisabled();
  });

  test('pointer cancellation: interaction ends and commits, never leaves history stuck active', async ({ page }) => {
    await seedAudioClipProject(page);
    const { slider, undo } = await selectSeededClip(page);
    await expectGain(slider, 0);

    const box = await slider.boundingBox();
    expect(box).not.toBeNull();
    const x0 = box!.x + box!.width * 0.8333;
    const y = box!.y + box!.height / 2;
    await page.mouse.move(x0, y);
    await page.mouse.down();
    await page.mouse.move(x0 + 15, y, { steps: 5 });
    const duringDrag = await gainOf(slider);
    expect(duringDrag).not.toBeCloseTo(0, 6); // value moved before the interrupt

    // Browser/OS interrupts the pointer stream (real DOM pointercancel).
    await slider.evaluate(el => {
      el.dispatchEvent(new PointerEvent('pointercancel', {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
      }));
    });
    await expect(undo).toBeEnabled({ timeout: 10_000 }); // ended + committed, not stuck
    await page.mouse.up(); // release the physical button; handlers are idempotent
    await blurSlider(slider);

    await undo.click();
    await expectGain(slider, 0);
    await expect(undo).toBeDisabled();

    // History is fully usable afterwards: a fresh keyboard adjustment
    // commits normally instead of being swallowed by a stuck interaction.
    await slider.focus();
    await page.keyboard.press('ArrowRight');
    await expectGain(slider, 0.1);
    await blurSlider(slider);
    await expect(undo).toBeEnabled();
    await undo.click();
    await expectGain(slider, 0);
    await expect(undo).toBeDisabled();
  });
});
