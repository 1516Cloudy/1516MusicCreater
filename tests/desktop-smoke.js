// Embedded only in the smoke-test build. It uses a private WebView and never
// invokes a paid service, opens a save panel or touches the user's library.
window.addEventListener('load', async () => {
  const $ = (id) => document.getElementById(id);
  const waitFor = async (label, predicate) => {
    for (let i = 0; i < 150; i++) {
      if (predicate()) return;
      const voiceError = $('voiceError');
      if (voiceError && !voiceError.hidden && voiceError.textContent)
        throw new Error(`${label} / ${voiceError.textContent}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${label} / ${$('error')?.textContent} / ${$('toast')?.textContent}`);
  };
  let error = '';
  try {
    await waitFor('bundled preview', () => $('audio').duration === 30 && !$('play').disabled);
    document.querySelector('.engine').click();
    if (
      $('base').value !== 'https://newapi.1516.cloud/' ||
      !window.testService?.startsWith('http://127.0.0.1:')
    )
      throw new Error('unexpected service address');
    $('base').value = window.testService;
    $('base').dispatchEvent(new Event('input'));
    $('key').value = 'Bearer test-picker';
    $('key').dispatchEvent(new Event('input'));
    await waitFor('model lookup', () => $('modelSelect').options.length === 3);
    $('modelSelect').value = 'chat-b';
    $('modelForm').requestSubmit();
    await waitFor(
      'apply selected model',
      () => $('engineHint').textContent === 'chat-b' && !$('key').value,
    );
    document.querySelector('.settings-btn').click();
    if ($('modelSelect').value !== 'chat-b') throw new Error('missing model selection');
    $('engine').value = 'local';
    $('engine').dispatchEvent(new Event('change'));
    $('modelForm').requestSubmit();
    $('pro').click();
    $('songName').value = '桌面编曲测试';
    $('prompt').value = '夜色中的雨滴和电钢琴';
    document.querySelector('[data-sec="15"]').click();
    $('generate').click();
    await waitFor(
      'native render',
      () => $('audio').duration === 15 && $('trackName').textContent === '桌面编曲测试',
    );
    $('libraryTab').click();
    await waitFor(
      'saved work',
      () => document.querySelector('.row .title')?.textContent === '桌面编曲测试',
    );
    if (JSON.parse(localStorage.getItem('music1516.works.v1'))[0].seconds !== 15)
      throw new Error('library');
    $('export').click();
    await waitFor(
      'save panel',
      () => $('download').open && $('download').querySelectorAll('.save').length === 3,
    );
    if ($('wav').hasAttribute('download')) throw new Error('wrong export transport');
    $('download').close();

    // The private test view has no weights. Require the local inference worker
    // and its bundled dependencies to start and reach the missing-model check.
    if (!crypto.subtle) throw new Error('missing secure context for pack verification');
    const probe = new Worker(new URL('./voice-worker.mjs', document.baseURI), { type: 'module' });
    try {
      await new Promise((resolve, reject) => {
        probe.onerror = (e) => reject(new Error('voice worker failed: ' + e.message));
        probe.onmessage = ({ data }) =>
          data.error?.includes('音色包不完整')
            ? resolve()
            : reject(new Error('unexpected voice pack state: ' + data.error));
        probe.postMessage({ pcm: new Int16Array(), transcript: '', lines: [] });
      });
    } finally {
      probe.terminate();
    }

    // Exercise the real WebView file decoder and binary vocal IPC without
    // requesting microphone access or using any recorded voice.
    const { playbackBlob } = await import(new URL('./capture.mjs', document.baseURI).href);
    const pcm = new Int16Array(2 * 24000);
    for (let i = 0; i < pcm.length; i++) {
      if (i % 12000 < 9600) pcm[i] = 9000 * Math.sin((2 * Math.PI * 180 * i) / 24000);
    }
    const transfer = new DataTransfer();
    transfer.items.add(new File([playbackBlob(pcm)], 'test.wav', { type: 'audio/wav' }));
    const lyrics = '海风\n星光';
    $('audio').muted = true;
    $('createTab').click();
    $('songMode').click();
    $('readMode').click();
    $('songName').value = '桌面演唱测试';
    $('lyrics').value = lyrics;
    $('lyrics').dispatchEvent(new Event('input', { bubbles: true }));
    $('voiceConsent').click();
    $('voiceFile').files = transfer.files;
    $('voiceFile').dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor('import recording', () => !$('take').hidden && !$('generate').disabled);
    $('generate').click();
    await waitFor(
      'native vocal render',
      () =>
        $('trackName').textContent === '桌面演唱测试' &&
        $('audio').duration === 15 &&
        !$('export').disabled &&
        document.querySelectorAll('#lyricView button').length === 2,
    );
    const lines = Array.from(document.querySelectorAll('#lyricView button'));
    if (lines.map((line) => line.textContent.trim()).join('\n') !== lyrics)
      throw new Error('incorrect lyric cues');
    const [song] = JSON.parse(localStorage.getItem('music1516.works.v1'));
    if (song.title !== '桌面演唱测试' || song.lyrics !== lyrics)
      throw new Error('missing lyrics in library');
    $('export').click();
    await waitFor(
      'vocal export',
      () =>
        $('download').open &&
        $('exportName').textContent === song.title &&
        ['wav', 'midi', 'json'].every((id) => $(id).onclick && !$(id).hasAttribute('download')),
    );
  } catch (e) {
    error = String(e);
  }
  await window.__TAURI__.core.invoke('smoke_done', { error });
});
