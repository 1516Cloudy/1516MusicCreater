// Run with `node tests/capture.cjs` and the same Chrome/Playwright as e2e.cjs.
// The only input is a synthetic oscillator. No microphone permission is requested.
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createServer } = require('node:http');

async function test() {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--use-fake-device-for-media-stream'],
  });
  const source = readFileSync(path.join(__dirname, '../web/capture.mjs'));
  const server = createServer((req, res) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; media-src blob:; worker-src 'self'",
    );
    if (req.url === '/capture.mjs')
      return res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(source);
    if (req.url === '/')
      return res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end('<!doctype html><title>Recorder test</title>');
    res.writeHead(404).end();
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const stats = await page.evaluate(async () => {
      const { capture, decodeRecording, playbackBlob } = await import('./capture.mjs');
      const check = (ok, what) => {
        if (!ok) throw new Error(what);
      };
      const rejects = async (promise, match) => {
        try {
          await promise;
        } catch (err) {
          check(match.test(String(err)), `unexpected error ${err}`);
          return;
        }
        throw new Error('Expected error ' + match);
      };
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const context = new AudioContext();
      const sine = context.createOscillator();
      sine.frequency.value = 220;
      sine.start();
      let track;
      function voice() {
        const dest = context.createMediaStreamDestination();
        sine.connect(dest);
        track = dest.stream.getAudioTracks()[0];
        return dest.stream;
      }
      const mock = (getUserMedia) => {
        navigator.mediaDevices.getUserMedia = getUserMedia;
      };
      mock(async () => voice());
      const peaks = [];
      const stop = await capture((peak) => peaks.push(peak), new AbortController().signal);
      await wait(800);
      const result = stop();
      check(track.readyState === 'ended', 'still recording after stop');
      const pcm = await result;
      check((await stop()) === pcm, 'repeat stop');
      check(
        pcm instanceof Int16Array && pcm.length > 12000 && pcm.length < 28000,
        `bad length ${pcm.length}`,
      );
      check(
        peaks.length > 4 && Math.max(...peaks) > 0.8 && Math.max(...peaks) <= 1,
        `bad levels ${peaks}`,
      );
      // Separate real-time audio contexts can drop a block under load. Use
      // the median cycle length rather than counting across a discontinuity.
      const periods = [];
      let last = 0;
      for (let i = 1; i < pcm.length; i++) {
        if (pcm[i - 1] <= 0 && pcm[i] > 0) {
          periods.push(i - last);
          last = i;
        }
      }
      periods.sort((a, b) => a - b);
      const frequency = 24000 / periods[Math.floor(periods.length / 2)];
      check(
        periods.length > 80 && Math.abs(frequency - 220) < 3,
        `expected 220 Hz, got ${frequency} Hz`,
      );
      const wav = playbackBlob(pcm);
      check(wav.size === pcm.byteLength + 44 && wav.type === 'audio/wav', 'invalid WAV');
      const decoded = await decodeRecording(wav);
      check(
        decoded.length === pcm.length && pcm.every((v, i) => Math.abs(v - decoded[i]) <= 1),
        'WAV round trip',
      );
      // Reinterpret paired samples as 44.1 kHz stereo. Only the left channel carries signal.
      const stereo = new DataView(await playbackBlob(new Int16Array(88200)).arrayBuffer());
      stereo.setUint16(22, 2, true);
      stereo.setUint32(24, 44100, true);
      stereo.setUint32(28, 44100 * 4, true);
      stereo.setUint16(32, 4, true);
      for (let i = 0; i < 44100; i++) stereo.setInt16(44 + 4 * i, 20000, true);
      const mono = await decodeRecording(new Blob([stereo], { type: 'audio/wav' }));
      check(
        mono.length === 24000 && Math.abs(mono[12000] - 10000) <= 5,
        'stereo downmix or sample rate',
      );
      const encoded = new MediaRecorder(voice(), { mimeType: 'audio/webm;codecs=opus' });
      const compressed = new Promise((resolve) => {
        encoded.ondataavailable = (e) => resolve(e.data);
      });
      encoded.start();
      await wait(600);
      encoded.stop();
      const opus = await decodeRecording(await compressed);
      check(opus.length > 8500 && opus.length < 23000, 'Opus import');
      track.stop();
      const long = new DataView(await playbackBlob(new Int16Array(24000 * 31)).arrayBuffer());
      long.setUint32(24, 12000, true);
      long.setUint32(28, 24000, true);
      await rejects(decodeRecording(new Blob([long], { type: 'audio/wav' })), /60 秒/);
      await rejects(decodeRecording(new Blob(['invalid audio'])), /无法读取/);
      await rejects(decodeRecording({ size: 24 * 1024 * 1024 + 1 }), /24 MB/);
      await rejects(decodeRecording(playbackBlob(new Int16Array(24000))), /声音/);
      await rejects(decodeRecording(playbackBlob(pcm.slice(0, 2400))), /太短/);
      const abort = new AbortController();
      const cancel = await capture(undefined, abort.signal);
      abort.abort();
      check(track.readyState === 'ended', 'still recording after cancellation');
      await rejects(cancel(), /AbortError/);
      const hide = await capture();
      window.dispatchEvent(new Event('pagehide'));
      check(track.readyState === 'ended', 'still recording after leaving page');
      await rejects(hide(), /AbortError/);
      let grant;
      mock(
        () =>
          new Promise((resolve) => {
            grant = resolve;
          }),
      );
      const pending = new AbortController();
      const request = capture(undefined, pending.signal);
      pending.abort();
      await rejects(request, /AbortError/);
      grant(voice());
      await wait(0);
      check(track.readyState === 'ended', 'delayed permission kept microphone open');
      mock(async () => {
        throw new DOMException('Denied', 'NotAllowedError');
      });
      await rejects(capture(), /允许浏览器/);
      await context.close();
      return { frames: pcm.length, frequency, peak: Math.max(...peaks) };
    });
    assert.deepEqual(errors, []);
    console.log(
      'PASS simulated voice, stop, cancellation, file import, playback, and errors',
      stats,
    );
  } finally {
    server.close();
    await browser.close();
  }
}
test().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
