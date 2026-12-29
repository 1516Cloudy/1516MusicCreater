// Embedded only in the smoke-test build. It uses a private WebView and never
// invokes a paid service, opens a save panel or touches the user's library.
window.addEventListener('load', async () => {
  const $ = (id) => document.getElementById(id);
  const waitFor = async (label, predicate) => {
    for (let i = 0; i < 150; i++) {
      if (predicate()) return;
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
  } catch (e) {
    error = String(e);
  }
  await window.__TAURI__.core.invoke('smoke_done', { error });
});
