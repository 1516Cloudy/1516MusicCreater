// Run with node e2e.cjs [URL]. All changes stay in disposable Chrome contexts.
// The model endpoint is intercepted locally. No real API key, account, or external generation is used.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const url = process.argv[2] || 'http://127.0.0.1:1521/';
const defaultService = 'https://newapi.1516.cloud/';
const fakeOrigin = 'https://music-e2e.invalid';
const fakeKey = 'e2e-test-key-' + require('node:crypto').randomUUID();
const issues = [];
const ok = (message) => console.log('PASS', message);
const title = '松林深处验收曲';
const mockName = 'e2e-chat-model';
async function blockLiveModels(page) {
  // Page-level mocks take precedence. Block all other model traffic, even if
  // the app accidentally requests the default service or its same-origin proxy.
  await page.context().route(
    (target) =>
      target.origin + '/' === defaultService ||
      target.hostname.endsWith('music-e2e.invalid') ||
      /\/(?:models|chat\/completions)\/?$/.test(target.pathname),
    (route) => {
      issues.push('Unexpected model request blocked');
      return route.abort();
    },
  );
}
function bind(page) {
  page.setDefaultTimeout(16000);
  page.setDefaultNavigationTimeout(45000);
  page.on('pageerror', (error) => issues.push(`Uncaught ${error.message}`));
  page.on('response', (res) => {
    if (new URL(res.url()).origin !== fakeOrigin && res.status() >= 400)
      issues.push(`${res.status()} ${res.url()}`);
  });
  page.on('requestfailed', (request) => {
    const err = request.failure()?.errorText;
    if (err !== 'net::ERR_ABORTED') issues.push(`${request.url()} ${err}`);
  });
}
async function openPage(page, reload = false) {
  const response = reload ? await page.reload() : await page.goto(url);
  assert.ok(response.ok(), `${response.status()} ${response.url()}`);
  assert.match(await page.title(), /1516音乐助手/);
  await page.locator('#tracks .row').first().waitFor();
  await page.waitForFunction(
    () =>
      document.querySelector('audio').duration > 0 && !document.querySelector('#export').disabled,
  );
}
async function track(page, name, seconds, playing) {
  await page.waitForFunction(
    ({ name, seconds, playing }) => {
      const audio = document.querySelector('#audio');
      return (
        document.querySelector('#trackName').textContent === name &&
        Math.abs(audio.duration - seconds) < 0.01 &&
        !audio.error &&
        !document.querySelector('#export').disabled &&
        (!playing || (!audio.paused && audio.currentTime > 0.03))
      );
    },
    { name, seconds, playing },
  );
}
async function download(page, id, ext, name) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.click('#' + id)]);
  assert.equal(file.suggestedFilename(), name + '.' + ext);
  assert.equal(await file.failure(), null);
  return await readFile(await file.path());
}
async function scoreDownload(page, name) {
  await page.click('#export');
  const score = JSON.parse(await download(page, 'json', 'json', name));
  await page.click('#download [data-close]');
  return score;
}
function checkWav(data, seconds) {
  assert.equal(data.toString('ascii', 0, 4), 'RIFF');
  assert.equal(data.readUInt32LE(4) + 8, data.length);
  assert.equal(data.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(data.readUInt16LE(20), 1);
  assert.equal(data.readUInt16LE(22), 2);
  assert.equal(data.readUInt32LE(24), 24000);
  assert.equal(data.readUInt16LE(34), 16);
  assert.equal(data.toString('ascii', 36, 40), 'data');
  assert.equal(data.readUInt32LE(40), seconds * 24000 * 4);
  assert.equal(data.length, 44 + seconds * 24000 * 4);
  let left = 0,
    right = 0,
    diff = 0;
  for (let i = 44; i < data.length; i += 4) {
    const a = data.readInt16LE(i),
      b = data.readInt16LE(i + 2);
    left += a * a;
    right += b * b;
    diff += Math.abs(a - b);
  }
  assert.ok(
    Math.min(left, right) > 1e8 && diff > 10000,
    'WAV is silent or both channels are identical',
  );
}
function checkMidi(data, seconds, bpm) {
  assert.equal(data.toString('ascii', 0, 4), 'MThd');
  assert.equal(data.readUInt32BE(4), 6);
  assert.equal(data.readUInt16BE(8), 1);
  const tracks = data.readUInt16BE(10),
    ppq = data.readUInt16BE(12);
  assert.equal(tracks, 4, 'tempo + melody + harmony + bass, without percussion');
  let p = 14,
    tempo = 0;
  function delta() {
    let ticks = 0;
    for (let i = 0; i < 4; i++) {
      const byte = data.readUInt8(p++);
      ticks = (ticks << 7) + (byte & 127);
      if (!(byte & 128)) return ticks;
    }
    assert.fail('overlong MIDI delta');
  }
  for (let i = 0; i < tracks; i++) {
    assert.equal(data.toString('ascii', p, p + 4), 'MTrk');
    const end = p + 8 + data.readUInt32BE(p + 4);
    p += 8;
    let time = 0,
      notes = 0,
      ended = false;
    while (p < end) {
      time += delta();
      const status = data.readUInt8(p++);
      if (status === 0xff) {
        const meta = data.readUInt8(p++),
          len = delta();
        if (meta === 0x51) tempo = data.readUIntBE(p, 3);
        if (meta === 0x2f) {
          ended = true;
          assert.equal(p, end);
        }
        p += len;
      } else {
        const cmd = status >> 4;
        assert.ok([8, 9, 11, 12].includes(cmd));
        if (cmd === 9) notes++;
        p += cmd === 12 ? 1 : 2;
      }
    }
    assert.equal(p, end);
    assert.ok(ended);
    if (i) assert.ok(notes > 0);
    assert.equal(Math.round(60000000 / tempo), bpm);
    assert.ok(Math.abs((time * tempo) / ppq / 1000000 - seconds) < 0.003);
  }
  assert.equal(p, data.length);
}
async function checkLayout(page) {
  const errors = await page.evaluate(() => {
    const bad = [];
    if (document.documentElement.scrollWidth > innerWidth + 1)
      bad.push(`page width ${document.documentElement.scrollWidth} > ${innerWidth}`);
    for (const el of document.querySelectorAll(
      'header,main,.panel,button,.row,input,select,textarea,.save,dialog[open]',
    )) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (r.left < -1 || r.right > innerWidth + 1)
        bad.push(`${el.id || el.className} ${r.left}..${r.right}`);
    }
    return bad;
  });
  assert.deepEqual(errors, []);
}
async function desktop(page) {
  // Reuse the bundled original scores loaded by the app.
  const examplesLoaded = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith('/examples.json'),
    { timeout: 45000 },
  );
  const [, examplesResponse] = await Promise.all([openPage(page), examplesLoaded]);
  const examples = await examplesResponse.json();
  assert.equal(examples.length, 3);
  const names = await page.locator('#tracks .title').allTextContents();
  assert.equal(names.length, 3);
  await checkLayout(page);
  await page.click('#play');
  await track(page, names[0], 30, true);
  await page.click('#next');
  await track(page, names[1], 30, true);
  await page.click('#prev');
  await track(page, names[0], 30, true);
  await page.click('#play');
  assert.ok(await page.locator('audio').evaluate((a) => a.paused));
  await page.locator('#seek').press('End');
  await page.locator('#seek').press('Home');
  await page.click('#loop');
  assert.ok(await page.locator('audio').evaluate((a) => a.loop));
  await page.click('#loop');
  await page.click('#mute');
  assert.ok(await page.locator('audio').evaluate((a) => a.muted));
  await page.click('#mute');
  ok('Desktop layout, bundled scores, play/pause, next/previous, loop and mute');
  await page.click('#pro');
  await page.fill('#songName', title);
  await page.fill('#prompt', '山间远足后，傍晚一起吹风。');
  await page.locator('#styles').getByText('电子', { exact: true }).click();
  await page.selectOption('#instrument', '八音盒');
  await page.selectOption('#tonality', 'minor');
  await page.locator('#tempo').press('ArrowRight');
  const bpm = Number(await page.inputValue('#tempo'));
  assert.equal(await page.textContent('#tempoText'), bpm + ' BPM');
  await page.uncheck('#drums');
  await page.click('[data-sec="15"]');
  await page.click('#generate');
  await track(page, title, 15, true);
  await page.click('#play');
  await page.locator('#seek').press('PageUp');
  assert.ok((await page.locator('audio').evaluate((a) => a.currentTime)) > 1);
  assert.equal(await page.textContent('#trackSource'), '本地作曲');
  await page.click('#export');
  const wav = await download(page, 'wav', 'wav', title),
    midi = await download(page, 'midi', 'mid', title),
    json = await download(page, 'json', 'json', title);
  await page.click('#download [data-close]');
  checkWav(wav, 15);
  checkMidi(midi, 15, bpm);
  const score = JSON.parse(json);
  assert.deepEqual(Object.keys(score).sort(), [
    'bpm',
    'chords',
    'drums',
    'instrument',
    'key',
    'melody',
    'minor',
    'style',
  ]);
  assert.deepEqual(
    [score.style, score.bpm, score.instrument, score.minor, score.drums],
    ['电子', bpm, '八音盒', true, false],
  );
  assert.ok(
    score.melody.length >= 32 && score.melody.every(Number.isInteger) && score.chords.length >= 4,
  );
  ok(
    `Professional settings, 15s playback and seek, WAV ${wav.length} B (24 kHz stereo PCM), MIDI ${midi.length} B (4 tracks, ${bpm} BPM, 15s), flat JSON ${json.length} B`,
  );
  await openPage(page, true);
  await track(page, title, 15, false);
  await page.click('#libraryTab');
  assert.equal(await page.locator('#tracks .row').count(), 1);
  for (const q of ['松林', '电子', '远足']) {
    await page.fill('#search', q);
    assert.equal(await page.textContent('#tracks .title'), title);
  }
  await page.fill('#search', '不匹配词');
  assert.equal(await page.locator('#tracks .row').count(), 0);
  await page.fill('#search', '');
  await page.click('.row .reuse');
  assert.equal(await page.inputValue('#songName'), title);
  assert.equal(Number(await page.inputValue('#tempo')), bpm);
  await page.click('#libraryTab');
  await page.getByRole('button', { name: `删除 ${title}` }).click();
  await page.click('#remove [data-close]');
  assert.equal(await page.locator('#tracks .row').count(), 1);
  await page.getByRole('button', { name: `删除 ${title}` }).click();
  await page.click('#confirmRemove');
  await page.locator('#tracks .row').waitFor({ state: 'detached' });
  assert.equal(await page.locator('#tracks .row').count(), 0);
  await track(page, names[0], 30, false);
  await openPage(page, true);
  await page.click('#libraryTab');
  assert.equal(await page.locator('#tracks .row').count(), 0);
  await page.click('#createTab');
  ok(
    'Reload persistence, search by title/style/description, reuse, cancel and confirm delete, empty library after reload',
  );
  await page.click('.settings-btn');
  await page.selectOption('#engine', 'paste');
  await page.click('#modelForm .primary');
  const pasteTitle = '春雨轻轻';
  await page.fill('#prompt', pasteTitle);
  await page.click('[data-sec="15"]');
  await page.click('#generate');
  assert.ok((await page.inputValue('#instructions')).includes(pasteTitle));
  await page.fill('#answer', 'not JSON');
  await page.click('#pasteForm .primary');
  await page.locator('#pasteError').waitFor();
  await page.fill('#answer', '```json\n' + JSON.stringify(examples[1]) + '\n```');
  await page.click('#pasteForm .primary');
  await track(page, pasteTitle, 15, true);
  assert.equal(await page.textContent('#trackSource'), '导入乐谱');
  assert.deepEqual(await scoreDownload(page, pasteTitle), examples[1]);
  ok(
    'Manual mode instruction, invalid input rejection, fenced example score import, exact JSON round trip',
  );
  const requests = [],
    modelRequests = [];
  const firstModel = 'a-first-model';
  const refreshedModel = 'a-refreshed-model';
  const fixture = { ...examples[0], bpm: 113 };
  const bars = {
    ...fixture,
    melody: Array.from({ length: 8 }, (_, i) => fixture.melody.slice(i * 8, i * 8 + 8)),
  };
  await page.route(fakeOrigin + '/**', async (route) => {
    const req = route.request();
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'authorization,content-type',
      'Access-Control-Allow-Methods': 'OPTIONS, GET, POST',
    };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (req.method() === 'GET') {
      modelRequests.push(req);
      const otherModel = modelRequests.length === 1 ? firstModel : refreshedModel;
      return route.fulfill({
        status: 200,
        headers,
        json: { data: [{ id: otherModel }, { id: mockName }, { id: mockName }, {}] },
      });
    }
    requests.push({
      url: req.url(),
      method: req.method(),
      auth: req.headers().authorization,
      data: req.postDataJSON(),
    });
    if (requests.length === 1)
      return route.fulfill({
        status: 401,
        headers,
        json: { error: { message: 'test denial' } },
      });
    return route.fulfill({
      status: 200,
      headers,
      json: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```json\n' + JSON.stringify(bars) + '\n```',
            },
          },
        ],
      },
    });
  });
  await page.click('.settings-btn');
  await page.selectOption('#engine', 'api');
  assert.equal(await page.inputValue('#base'), defaultService);
  assert.equal(await page.inputValue('#key'), '');
  assert.ok(await page.isVisible('#modelSelect'));
  assert.ok(await page.isHidden('#model'));
  await page.fill('#base', 'http://music-e2e.invalid/v1');
  await page.click('#toggleManual');
  await page.fill('#model', mockName);
  await page.click('#modelForm .primary');
  await page.locator('#modelError').waitFor();
  assert.match(await page.textContent('#modelError'), /HTTPS/);
  await page.fill('#base', fakeOrigin + '/');
  if (await page.isVisible('#model')) await page.click('#toggleManual');
  assert.equal(modelRequests.length, 0);
  await page.fill('#key', fakeKey);
  const option = (id) => page.locator(`#modelSelect option[value="${id}"]`);
  await option(firstModel).waitFor({ state: 'attached' });
  assert.equal(modelRequests.length, 1);
  assert.equal(await option(mockName).count(), 1);
  assert.ok((await page.innerText('#modelStatus')).trim());
  await page.selectOption('#modelSelect', firstModel);
  await page.click('#refreshModels');
  await option(refreshedModel).waitFor({ state: 'attached' });
  assert.equal(await option(firstModel).count(), 0);
  assert.equal(modelRequests.length, 2);
  for (const req of modelRequests) {
    assert.equal(req.url(), fakeOrigin + '/v1/models');
    assert.equal(req.headers().authorization, 'Bearer ' + fakeKey);
    assert.equal(req.postData(), null);
  }
  await page.selectOption('#modelSelect', refreshedModel);
  await page.selectOption('#modelSelect', mockName);
  assert.equal(await page.inputValue('#modelSelect'), mockName);
  await page.click('#modelForm .primary');
  assert.equal(await page.textContent('#engineHint'), mockName);
  ok('Automatic authenticated model lookup, deduplication, refresh and model selection');
  const apiTitle = '星光散步';
  await page.fill('#prompt', apiTitle);
  await page.click('#generate');
  await page.locator('#error').waitFor();
  assert.match(await page.textContent('#error'), /密钥|权限|401/);
  assert.equal(requests.length, 1);
  assert.equal(await page.locator('#tracks .row').count(), 1);
  await page.click('#generate');
  await track(page, apiTitle, 15, true);
  assert.equal(await page.textContent('#trackSource'), '大模型作曲');
  assert.equal(requests.length, 2);
  for (const req of requests) {
    assert.equal(req.url, fakeOrigin + '/v1/chat/completions');
    assert.equal(req.method, 'POST');
    assert.equal(req.auth, 'Bearer ' + fakeKey);
    assert.equal(req.data.model, mockName);
    assert.equal(req.data.stream, false);
    assert.ok(req.data.messages.some((m) => m.role === 'user' && m.content.includes(apiTitle)));
    assert.ok(!JSON.stringify(req.data).includes(fakeKey));
  }
  assert.deepEqual(await scoreDownload(page, apiTitle), fixture);
  const state = await page.context().storageState({ indexedDB: true });
  assert.ok(!JSON.stringify(state).includes(fakeKey));
  assert.ok(!(await page.evaluate((k) => JSON.stringify(sessionStorage).includes(k), fakeKey)));
  assert.equal(await page.inputValue('#key'), '');
  await page.click('.settings-btn');
  await page.fill('#base', 'https://changed.music-e2e.invalid/v1');
  assert.equal(
    await page.inputValue('#key'),
    '',
    'Credentials must be cleared upon switching hosts',
  );
  assert.equal(await option(mockName).count(), 0);
  assert.equal(await option(refreshedModel).count(), 0);
  if (await page.isHidden('#model')) await page.click('#toggleManual');
  await page.fill('#model', 'manual-fallback');
  await page.click('#modelForm .primary');
  assert.equal(await page.textContent('#engineHint'), 'manual-fallback');
  ok('Changing hosts clears credentials and model choices, manual model entry remains available');
  await openPage(page, true);
  await track(page, apiTitle, 15, false);
  assert.equal(await page.textContent('#engineName'), '本地作曲');
  await page.click('.settings-btn');
  await page.selectOption('#engine', 'api');
  assert.equal(await page.inputValue('#key'), '');
  await page.click('#settings [data-close]');
  await page.click('#next');
  await track(page, pasteTitle, 15, true);
  await page.click('#prev');
  await track(page, apiTitle, 15, true);
  ok(
    'Rejected HTTP host, mocked Chat Completions 401 and successful retry, 8x8 score, key cleared on host change and absent from storage or after reload, playlist selection',
  );
  await page.click('#play');
  const second = await page.context().newPage();
  bind(second);
  try {
    await openPage(second);
    const tabs = [page, second],
      extra = ['日光小调', '晨雾轻舞'];
    await Promise.all(
      tabs.map(async (tab, index) => {
        await tab.fill('#prompt', extra[index]);
        await tab.click('[data-sec="15"]');
      }),
    );
    await Promise.all(tabs.map((tab) => tab.click('#generate')));
    await Promise.all(
      tabs.map(async (tab, index) => {
        await track(tab, extra[index], 15, true);
        await tab.click('#libraryTab');
        await tab.locator('#tracks .row').nth(3).waitFor();
        assert.deepEqual(
          (await tab.locator('#tracks .title').allTextContents()).sort(),
          [...extra, apiTitle, pasteTitle].sort(),
        );
      }),
    );
    await second.getByRole('button', { name: `删除 ${extra[0]}` }).click();
    await second.click('#confirmRemove');
    await page
      .locator('#tracks .title')
      .filter({ hasText: extra[0] })
      .waitFor({ state: 'detached' });
    await page.waitForFunction(
      (name) => document.querySelector('#trackName').textContent !== name,
      extra[0],
    );
    assert.deepEqual(
      (await page.locator('#tracks .title').allTextContents()).sort(),
      [extra[1], apiTitle, pasteTitle].sort(),
    );
    ok('Two concurrent tabs preserve both works and sync deletion of the current track');
    await page.route('**/examples.json', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: 'invalid example data',
      }),
    );
    await openPage(page, true);
    await page.locator('#error').waitFor();
    await track(page, extra[1], 15, false);
    await page.click('#libraryTab');
    for (const name of [apiTitle, pasteTitle, extra[1]]) {
      await page.getByRole('button', { name: `删除 ${name}` }).click();
      await page.click('#confirmRemove');
      await page.getByRole('button', { name: `删除 ${name}` }).waitFor({ state: 'detached' });
    }
    await page.waitForFunction(
      () =>
        document.querySelector('#play').disabled &&
        document.querySelector('#export').disabled &&
        !document.querySelector('#audio').hasAttribute('src'),
    );
    ok(
      'Unavailable examples do not prevent local recovery, final removal clears audio and disables downloads',
    );
  } finally {
    await second.close();
  }
}
async function mobile(page) {
  await openPage(page);
  await page.screenshot({
    path: path.join(__dirname, 'e2e-mobile.png'),
    fullPage: true,
  });
  for (const width of [390, 320, 430, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await checkLayout(page);
    const editor = await page.locator('#editor').boundingBox();
    const player = await page.locator('#player').boundingBox();
    assert.ok(player.y >= editor.y + editor.height - 1, 'player should sit below creation form');
  }
  await page.tap('#pro');
  await checkLayout(page);
  await page.fill('#songName', '山丘漫步');
  await page.tap('[data-sec="15"]');
  await page.tap('#generate');
  await track(page, '山丘漫步', 15, true);
  await page.tap('#libraryTab');
  await checkLayout(page);
  assert.equal(await page.textContent('#tracks .title'), '山丘漫步');
  await page.tap('.settings-btn');
  await page.selectOption('#engine', 'api');
  await checkLayout(page);
  const origin = new URL(page.url()).origin;
  const modelsURL =
    origin === 'https://www.1516.cloud'
      ? origin + '/demo/music/api/v1/models'
      : defaultService + 'v1/models';
  const pending = page.waitForRequest((r) => r.url() === modelsURL && r.method() === 'GET');
  const release = Promise.withResolvers();
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization',
  };
  const received = [];
  await page.route(modelsURL, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    received.push(req.headers().authorization);
    if (received.length === 1) {
      await release.promise;
      return route.fulfill({ headers, json: { data: [{ id: 'stale' }] } });
    }
    return route.fulfill({ headers, json: { data: [{ id: 'selected-chat' }] } });
  });
  await page.fill('#key', 'first-test-key');
  await pending;
  await page.fill('#key', 'Bearer ' + fakeKey);
  await page.locator('#modelSelect option[value="selected-chat"]').waitFor({ state: 'attached' });
  release.resolve();
  assert.deepEqual(received, ['Bearer first-test-key', 'Bearer ' + fakeKey]);
  assert.equal(await page.inputValue('#modelSelect'), 'selected-chat');
  await page.setViewportSize({ width: 320, height: 700 });
  await checkLayout(page);
  await page.tap('#modelForm .primary');
  assert.equal(await page.textContent('#engineHint'), 'selected-chat');
  ok('Default provider, credential change during lookup, single model auto-selection');
  ok(
    'Touch mobile layout at 320/390/430px, professional mode, 15s generation and playback, library, model dialog',
  );
}
(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  console.log('Chrome', browser.version(), url);
  const pages = await Promise.all([
    browser
      .newContext({
        viewport: { width: 1440, height: 940 },
        acceptDownloads: true,
      })
      .then((context) => context.newPage()),
    browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    }),
  ]);
  pages.forEach(bind);
  try {
    await Promise.all(pages.map(blockLiveModels));
    const results = await Promise.allSettled([desktop(pages[0]), mobile(pages[1])]);
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        const page = pages[index],
          view = index ? 'mobile' : 'desktop';
        console.error('FAIL', view, result.reason);
        await page
          .screenshot({
            path: path.join(__dirname, 'e2e-' + view + '-failure.png'),
            fullPage: true,
          })
          .catch(() => {});
        console.error(
          await page
            .locator('body')
            .innerText({ timeout: 3000 })
            .catch(() => ''),
        );
        process.exitCode = 1;
      }
    }
    assert.deepEqual(issues, [], 'Unexpected network or runtime issues\n' + issues.join('\n'));
    if (!process.exitCode)
      ok('All checks completed without unhandled page errors or unexpected HTTP failures');
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
