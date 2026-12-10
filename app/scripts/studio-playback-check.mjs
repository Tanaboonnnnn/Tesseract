import assert from 'node:assert/strict';

/**
 * Test the real SVG player and transport in Chromium, not a wall-clock FPS benchmark.
 * Install page.clock before initial navigation so timers run normally during loading.
 * Synthetic RAF time below is independent of CDP latency, observer startup, or slow runners.
 */
export async function verifyStudioPlayback(page, board, movingPart) {
  const timeline = board.getByRole('slider');
  const selector = board.getByRole('combobox');
  const play = board.getByRole('button', {name:'Play', exact:true});
  const pause = board.getByRole('button', {name:'Pause', exact:true});
  const value = async () => Number(await timeline.inputValue());
  const seekTo = 150, frame = 16, windowMs = 48 * frame;
  const rates = {};
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
  try {
    async function playFrom(ms, rate) {
      await timeline.fill(String(ms));
      await selector.selectOption(String(rate));
      await play.click();
      await pause.waitFor(); // actual visible-player selection by IntersectionObserver
      await page.clock.runFor(frame); // first callback primes the clock, advancing 0 ms
    }

    for (const rate of [0.5, 1, 1.5, 2]) {
      await playFrom(seekTo, rate);
      await page.clock.runFor(windowMs);
      await pause.click(); // forces the otherwise throttled HUD to the exact paused phase
      const phase = await value();
      assert.equal(phase, seekTo + windowMs * rate, 'Incorrect scene phase after ' + rate + '×');
      await page.clock.runFor(20 * frame);
      assert.equal(await value(), phase, 'Paused player kept advancing at ' + rate + '×');
      rates[rate] = (phase - seekTo) / windowMs;
    }

    if (movingPart) {
      await playFrom(4000, 1); // within the external queue fixture's authored motion track
      const positions = [];
      for (let i = 0; i < 3; i++) {
        await page.clock.runFor(frame);
        positions.push(await movingPart.getAttribute('transform'));
      }
      assert(positions.every(Boolean) && new Set(positions).size === positions.length,
        'Timed model geometry must follow consecutive frames, not the 100 ms static-scene HUD: ' + positions.join(' | '));
      await pause.click();
      const stopped = await movingPart.getAttribute('transform');
      await page.clock.runFor(20 * frame);
      assert.equal(await movingPart.getAttribute('transform'), stopped, 'Paused model geometry kept moving');
    }
  } finally {
    await page.clock.resume();
  }
  return {rates, activeFrameWindowMs:windowMs, consecutiveGeometrySamples:movingPart ? 3 : null};
}
