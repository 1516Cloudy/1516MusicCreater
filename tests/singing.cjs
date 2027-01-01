// Run node tests/singing.cjs [local app URL] with Playwright Core and Chrome.
// Optional full synthesis: set VOICE_PACK_DIR and VOICE_WAV (an authorized 3–10 s
// Mandarin reading of the transcript below). SONG_WAV saves the new-lyrics mix.
// All model API calls are intercepted. The microphone is a Web Audio oscillator.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { readFile, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');

const url = new URL(process.argv[2] || 'http://127.0.0.1:1521/');
const { VOICE_PACK_DIR, VOICE_WAV, SONG_WAV } = process.env;
const reading = '海风吹过山谷\n云彩落在窗前';
const transcript = '海风吹过山谷，云彩落在窗前。';
const newLyrics = '今天我想去看大海\n你听到我的声音了吗';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const key = `test-${randomUUID()}`;
const service = new URL('./mock/v1', url).href;

// Stream large local fixtures directly into a disposable profile. The app still
// validates each model's length and SHA-256 before running real ONNX inference.
async function loadPack(page, directory) {
  const names = ['tokens.txt', 'encoder.int8.onnx', 'decoder.int8.onnx', 'vocos_24khz.onnx'];
  const server = createServer((req, res) => {
    const name = req.url.slice(1);
    if (req.method !== 'GET' || !names.includes(name)) return res.writeHead(404).end();
    res.setHeader('Access-Control-Allow-Origin', url.origin);
    createReadStream(path.join(directory, name))
      .on('error', () => res.destroy())
      .pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/`;
  const route = (r) =>
    r.request().method() === 'GET' && names.includes(r.request().url().slice(base.length))
      ? r.continue()
      : r.abort();
  try {
    await page.route(base + '**', route);
    await page.evaluate(
      async ({ names, base }) => {
        const { installed } = await import('./voice-pack.mjs');
        await installed();
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('music1516.voice-pack.v1');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          for (const name of names) {
            const bytes = await (await fetch(base + name)).arrayBuffer();
            await new Promise((resolve, reject) => {
              const tx = db.transaction('weights', 'readwrite');
              tx.oncomplete = () => resolve();
              tx.onabort = () => reject(tx.error);
              tx.objectStore('weights').put(bytes, name);
            });
          }
        } finally {
          db.close();
        }
      },
      { names, base },
    );
  } finally {
    await page.unroute(base + '**', route);
    server.close();
  }
}

async function microphone(page) {
  await page.evaluate(() => {
    window.tracks = [];
    navigator.mediaDevices.getUserMedia = async () => {
      const context = new AudioContext();
      const source = context.createOscillator();
      const output = context.createMediaStreamDestination();
      source.frequency.value = 175;
      source.connect(output);
      source.start();
      await context.resume();
      window.tracks.push(output.stream.getAudioTracks()[0]);
      window.addEventListener('pagehide', () => context.close(), { once: true });
      return output.stream;
    };
  });
  await page.click('#songMode');
  await page.click('#readMode');
  await page.click('#recordVoice');
  assert.match(await page.textContent('#voiceError'), /有权|授权/);
  assert.equal(await page.evaluate(() => window.tracks.length), 0);
  await page.check('#voiceConsent');
  await page.click('#recordVoice');
  await page.waitForFunction(() => document.getElementById('voiceLevel').value > 0);
  await page.click('#cancelRecord');
  assert.ok(await page.isHidden('#take'));
  await page.click('#recordVoice');
  await page.waitForFunction(() =>
    /停止.*[1-9]\./.test(document.getElementById('recordLabel').textContent),
  );
  await page.click('#recordVoice');
  await page.locator('#take').waitFor();
  assert.deepEqual(await page.evaluate(() => window.tracks.map((t) => t.readyState)), [
    'ended',
    'ended',
  ]);
  await page.click('#previewTake');
  await page.waitForFunction(() => document.getElementById('previewTake').textContent === '暂停');
  await page.uncheck('#voiceConsent');
  assert.ok(await page.isHidden('#take'));
  await page.check('#voiceConsent');
  console.log('PASS consent, simulated microphone, cancel, stop, preview and discard');
}

async function importWav(page) {
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#importVoice'),
  ]);
  if (VOICE_WAV) await picker.setFiles(VOICE_WAV);
  else {
    const bytes = await page.evaluate(async () => {
      const { playbackBlob } = await import('./capture.mjs');
      const samples = Int16Array.from(
        { length: 96000 },
        (_, i) => 8000 * Math.sin((2 * Math.PI * 180 * i) / 24000),
      );
      return Array.from(new Uint8Array(await playbackBlob(samples).arrayBuffer()));
    });
    await picker.setFiles({ name: 'test.wav', mimeType: 'audio/wav', buffer: Buffer.from(bytes) });
  }
  await page.locator('#take:visible, #voiceError:visible').first().waitFor();
  assert.ok(await page.isHidden('#voiceError'), await page.textContent('#voiceError'));
  assert.equal(await page.inputValue('#voiceFile'), '');
}

async function generate(page, name, mode) {
  await page.fill('#songName', name);
  await page.click('#generate');
  await page.waitForFunction(
    (name) =>
      !document.getElementById('generate').disabled &&
      (!document.getElementById('error').hidden ||
        document.getElementById('trackName').textContent === name),
    name,
    { timeout: 240000 },
  );
  assert.ok(await page.isHidden('#error'), await page.textContent('#error'));
  assert.ok((await page.textContent('#trackSource')).includes(mode));
  await page.waitForFunction(
    () =>
      !document.querySelector('audio').paused && document.querySelector('audio').duration === 15,
  );
  await page.click('#play');
}

async function exportsFor(page, lyrics) {
  const lines = lyrics.split('\n');
  assert.deepEqual(await page.locator('#lyricView button').allTextContents(), lines);
  await page.click('#export');
  async function download(id) {
    const [file] = await Promise.all([page.waitForEvent('download'), page.click('#' + id)]);
    return readFile(await file.path());
  }
  const wav = await download('wav'),
    midi = await download('midi'),
    score = JSON.parse(await download('json'));
  await page.click('#download [data-close]');
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.length, 44 + 15 * 24000 * 4);
  const playback = await page.evaluate(async () => {
    const bytes = await (await fetch(document.querySelector('audio').src)).arrayBuffer();
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  });
  assert.equal(hash(wav), Buffer.from(playback).toString('hex'));
  assert.equal(midi.toString('ascii', 0, 4), 'MThd');
  assert.ok(midi.includes(Buffer.from('Voice')));
  for (const char of lyrics.replace('\n', '')) assert.ok(midi.includes(Buffer.from(char)));
  assert.equal(score.lyrics, lyrics);
  assert.equal(score.lines.length, 2);
  assert.ok(score.lines[0] > 0 && score.lines[0] < score.lines[1] && score.lines[1] < 15000);
  assert.ok(score.melody.length > 0 && !score.score);
  for (const i of [1, 0]) {
    await page.locator('#lyricView button').nth(i).click();
    assert.equal(await page.textContent('#lyricView .active'), lines[i]);
    assert.ok(
      Math.abs(
        (await page.locator('audio').evaluate((a) => a.currentTime)) * 1000 - score.lines[i],
      ) < 2,
    );
  }
  return { wav, midi, score };
}

async function run() {
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'Use a local test server');
  if (VOICE_PACK_DIR) assert.ok(VOICE_WAV, 'Full synthesis requires VOICE_WAV');
  if (SONG_WAV) assert.ok(VOICE_PACK_DIR, 'SONG_WAV requires VOICE_PACK_DIR');
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--use-fake-device-for-media-stream'],
  });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    const issues = [],
      requests = [];
    page.on('pageerror', (e) => issues.push(e.message));
    let example;
    await page.context().route('**/*', async (route) => {
      const req = route.request(),
        address = new URL(req.url());
      if (req.method() === 'GET' && req.url() === service + '/models')
        return route.fulfill({ json: { data: [{ id: 'singing-test' }] } });
      if (req.method() === 'POST' && req.url() === service + '/chat/completions') {
        requests.push(req.postDataJSON());
        const content = requests.length === 1 ? reading : JSON.stringify(example);
        return route.fulfill({ json: { choices: [{ message: { content } }] } });
      }
      if (
        req.method() === 'GET' &&
        address.origin === url.origin &&
        !address.search &&
        !req.headers().authorization
      )
        return route.continue();
      issues.push(`Blocked unexpected ${req.method()} ${address.pathname}`);
      return route.abort();
    });
    const scores = page.waitForResponse(new URL('./examples.json', url).href);
    await page.goto(url.href);
    [example] = await (await scores).json();
    await microphone(page);
    await importWav(page);
    await page.click('#pro');
    await page.click('[data-sec="15"]');
    await page.fill('#prompt', '晴天海岸');
    await page.click('.settings-btn');
    await page.selectOption('#engine', 'api');
    await page.fill('#base', service);
    await page.fill('#key', key);
    await page.locator('#modelSelect option[value="singing-test"]').waitFor({ state: 'attached' });
    await page.click('#modelForm .primary');
    await page.click('#writeLyrics');
    await page.waitForFunction((text) => document.getElementById('lyrics').value === text, reading);
    await generate(page, '窗前的云', '朗读演唱');
    let lyrics = reading,
      name = '窗前的云';
    let mix = await exportsFor(page, lyrics);
    assert.equal(requests.length, 2);
    assert.match(requests[1].messages[0].content, /6、6/);
    for (const req of requests) {
      assert.deepEqual(Object.keys(req).sort(), ['messages', 'model', 'stream']);
      assert.ok(JSON.stringify(req).length < 3000);
      assert.doesNotMatch(JSON.stringify(req), /海风吹过|落在窗前|voice|pcm|audio/i);
    }
    console.log(
      'PASS import, mocked AI lyrics and score, reading-to-song, WAV, MIDI, JSON and clickable lyrics',
    );
    if (VOICE_PACK_DIR) {
      await loadPack(page, VOICE_PACK_DIR);
      await page.reload();
      await page.click('#pro');
      await page.click('[data-sec="15"]');
      await page.click('#songMode');
      await page.locator('#deletePack').waitFor();
      await page.check('#voiceConsent');
    } else await page.click('#cloneMode');
    assert.ok(await page.isHidden('#take'));
    await page.fill('#transcript', transcript);
    await importWav(page);
    await page.fill('#lyrics', newLyrics);
    if (VOICE_PACK_DIR) {
      name = '想去看大海';
      lyrics = newLyrics;
      await page.selectOption('#range', 'high');
      await generate(page, name, '音色演唱');
      mix = await exportsFor(page, lyrics);
      if (SONG_WAV) await writeFile(SONG_WAV, mix.wav);
      await page.click('#deletePack');
      await page.locator('#getPack').waitFor();
      console.log(
        'PASS local ONNX inference with different lyrics, synchronized export and model removal',
      );
    } else {
      await page.click('#generate');
      assert.match(await page.textContent('#error'), /音色包/);
      console.log(
        'PASS missing pack prevents silent fallback. Set VOICE_PACK_DIR and VOICE_WAV to run ONNX.',
      );
    }
    await page.reload();
    await page.waitForFunction(() => document.querySelector('audio').duration === 15);
    assert.equal(await page.textContent('#trackName'), name);
    assert.ok(await page.isHidden('#take'));
    assert.ok(!(await page.isChecked('#voiceConsent')));
    const reloaded = await exportsFor(page, lyrics);
    assert.equal(hash(reloaded.wav), hash(mix.wav));
    assert.equal(hash(reloaded.midi), hash(mix.midi));
    assert.deepEqual(reloaded.score, mix.score);
    await page.click('#libraryTab');
    await page.fill('#search', lyrics.split('\n')[1]);
    assert.deepEqual(await page.locator('#tracks .title').allTextContents(), [name]);
    await page.click('#tracks .reuse');
    assert.equal(await page.inputValue('#lyrics'), lyrics);
    assert.ok(await page.isHidden('#take'));
    const saved = await page.evaluate(async () => {
      const { loadMix } = await import('./songs.mjs');
      const works = JSON.parse(localStorage.getItem('music1516.works.v1'));
      return {
        keys: Object.keys(await loadMix(works[0].id)).sort(),
        id: works[0].id,
        storage: JSON.stringify([localStorage, sessionStorage]),
      };
    });
    assert.deepEqual(saved.keys, ['midi', 'wav']);
    assert.ok(
      !saved.storage.includes(key) &&
        !saved.storage.includes(transcript) &&
        saved.storage.length < 10000,
    );
    await page.click('#libraryTab');
    await page.getByRole('button', { name: `删除 ${name}` }).click();
    await page.click('#confirmRemove');
    await page.getByRole('button', { name: `删除 ${name}` }).waitFor({ state: 'detached' });
    const missing = await page.evaluate(
      async (id) =>
        (await import('./songs.mjs')).loadMix(id).then(
          () => false,
          (err) => err.message.includes('未找到'),
        ),
      saved.id,
    );
    assert.ok(missing);
    assert.equal(requests.length, 2);
    assert.deepEqual(issues, []);
    console.log(
      'PASS reload, byte-identical playback and export, search, reuse, private data checks and deletion',
    );
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
