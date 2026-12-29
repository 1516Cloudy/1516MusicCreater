import { icon } from './icons.js';
import {
  composeAI,
  defaultService,
  endpoint,
  instruction,
  listModels,
  modelIds,
  modelsEndpoint,
  normalizeKey,
  parseScore,
} from './model.mjs';

const $ = (id) => document.getElementById(id);
const audio = $('audio');
const desktop = globalThis.__TAURI__?.core;
const storageKey = 'music1516.works.v1';
const covers = ['sunset', 'night', 'meadow'];
const styles = ['流行', '民谣', '电子', '爵士', '轻音乐', '摇滚'];
const inspirations = [
  ['落日公路', $('prompt').value, '流行'],
  ['夜色来信', '雨落在车窗上，城市的霓虹在水中晕开。让电钢琴弹一段带点忧郁的摇摆爵士。', '爵士'],
  [
    '风过草地',
    '风轻轻吹过山间的草地，野花在阳光里摇晃。用舒缓的钢琴记录这一刻，不要鼓点。',
    '轻音乐',
  ],
  ['潮汐电台', '夜晚海边的露天舞池，明快的合成器和跳动的低音，鼓点跟着潮汐起伏。', '电子'],
  ['远山慢慢', '傍晚在山间的篝火边，木吉他轻快地拨弦，唱起关于故乡的民谣。', '民谣'],
  ['沿风奔跑', '夏日的操场，电吉他和有力的鼓点，像一场热血的奔跑。', '摇滚'],
];
let examples = [],
  works = [],
  current,
  files,
  peaks,
  trackIndex = 0,
  currentQueue = [];
let pro = false,
  library = false,
  showWorks = false,
  generating = false,
  loading = false;
let settings = { engine: 'local' },
  promptIndex = 0,
  jobId = 0,
  playbackId = 0,
  toastTimer;
const pending = new Map();
let worker;
async function native(command, args) {
  try {
    return await desktop.invoke(command, args);
  } catch (err) {
    throw new Error(String(err));
  }
}
async function renderNative(input) {
  const bytes = await native('render_music', { input });
  const size = new DataView(bytes).getUint32(0, true);
  const score = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, size)));
  return { score, wav: bytes.slice(4 + size) };
}
function render(input) {
  if (desktop) return renderNative(input);
  if (!worker) {
    worker = new Worker('./worker.js');
    worker.onmessage = ({ data }) => {
      const job = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    worker.onerror = () => {
      worker.terminate();
      worker = null;
      for (const { reject } of pending.values())
        reject(new Error('作曲引擎加载失败，请刷新后重试。'));
      pending.clear();
    };
  }
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, input });
  });
}
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 3500);
}
function errorAt(id, message = '') {
  $(id).hidden = !message;
  $(id).textContent = message;
}
function pressed(el, flag) {
  el.setAttribute('aria-pressed', String(flag));
}
function select(group, el) {
  for (const btn of $(group).children) pressed(btn, btn === el);
}
const selected = (group) => $(group).querySelector('[aria-pressed=true]');
const format = (time) =>
  [Math.floor(time / 60), Math.floor(time % 60)].map((n) => String(n).padStart(2, '0')).join(':');
const art = (song) => `./art/${covers.includes(song.art) ? song.art : covers[0]}.jpg`;
let storageAvailable = true;
function readWorks() {
  const items = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (
    !Array.isArray(items) ||
    !items.every(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        typeof s.title === 'string' &&
        typeof s.prompt === 'string' &&
        s.score &&
        styles.includes(s.score.style) &&
        [15, 30, 60].includes(s.seconds),
    )
  )
    throw new Error('作品格式错误');
  return items;
}
function useMemory() {
  storageAvailable = false;
  $('storageNote').textContent = '无法访问作品存储，修改仅在当前窗口生效，请及时导出。';
  toast($('storageNote').textContent);
}
// Merge against the latest saved list while holding a lock shared by same-origin tabs.
async function changeWorks(update) {
  const save = () => {
    if (storageAvailable) {
      try {
        works = readWorks();
      } catch {
        useMemory();
      }
    }
    works = update(works);
    if (storageAvailable) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(works));
      } catch {
        useMemory();
      }
    }
    return storageAvailable;
  };
  return navigator.locks && storageAvailable ? navigator.locks.request(storageKey, save) : save();
}
function syncPlayer() {
  if (!works.length) showWorks = false;
  if (!current || (!examples.includes(current) && !works.some((s) => s.id === current.id))) {
    const queue = works.length ? works : examples;
    if (queue.length) playTrack(queue[0], queue, false);
    else {
      playbackId++;
      loading = false;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (playbackUrl) URL.revokeObjectURL(playbackUrl);
      current = files = peaks = playbackUrl = null;
      currentQueue = [];
      $('trackSource').textContent = '等待创作';
      $('trackName').textContent = '还没有作品';
      $('meta').textContent = '';
      $('duration').textContent = '00:00';
      $('play').disabled = $('export').disabled = $('reuse').disabled = $('seek').disabled = true;
      setTime();
    }
  } else if (!examples.includes(current)) {
    currentQueue = currentQueue.filter((s) => works.some((w) => w.id === s.id));
    trackIndex = currentQueue.findIndex((s) => s.id === current.id);
  }
  list();
}
window.addEventListener('storage', (event) => {
  if (!storageAvailable || (event.key !== storageKey && event.key !== null)) return;
  try {
    works = readWorks();
  } catch {
    useMemory();
    return;
  }
  showWorks = !!works.length;
  syncPlayer();
});
function setMode(value) {
  pro = value;
  pressed($('simple'), !value);
  pressed($('pro'), value);
  $('titleField').hidden = $('advanced').hidden = !value;
}
function setLibrary(value) {
  library = value;
  showWorks = library || !!works.length;
  $('editor').hidden = library;
  document.querySelector('main').classList.toggle('library', library);
  pressed($('createTab'), !library);
  pressed($('libraryTab'), library);
  $('search').value = '';
  list();
}
function updateCount() {
  $('counter').textContent = `${$('prompt').value.length}/500`;
}
function setPrompt(title, prompt, style) {
  $('prompt').value = prompt;
  $('songName').value = title;
  select('styles', $('styles').children[styles.indexOf(style)]);
  updateCount();
}
function reuse(song) {
  if (library) setLibrary(false);
  setPrompt(song.title, song.prompt, song.score.style);
  const { instrument, bpm, minor, drums } = song.score;
  $('instrument').value = instrument;
  $('tempo').value = bpm;
  $('tempoText').value = `${bpm} BPM`;
  $('drums').checked = drums;
  $('tonality').value = minor ? 'minor' : 'major';
  select('lengths', document.querySelector(`[data-sec="${song.seconds}"]`));
  setMode(true);
  $('editor').scrollIntoView({ block: 'nearest' });
  toast('已套用作品描述与编曲参数，可修改后生成新曲。');
}
function rowButton(name, title, action, className = 'icon') {
  const button = document.createElement('button');
  button.className = className;
  button.title = title;
  button.setAttribute('aria-label', title);
  if (name) button.innerHTML = icon(name);
  button.onclick = action;
  return button;
}
function list() {
  const mine = library || showWorks;
  $('libraryTools').hidden = $('storageNote').hidden = !library;
  $('collectionTitle').textContent = library ? '我的作品' : mine ? '最近创作' : '灵感曲库';
  $('otherList').hidden = library || !works.length;
  $('otherList').textContent = mine ? '查看灵感曲库' : '查看最近创作';
  const q = $('search').value.trim().toLowerCase();
  const queue = library
    ? works.filter((s) => [s.title, s.prompt, s.score.style].join(' ').toLowerCase().includes(q))
    : mine
      ? works.slice(0, 3)
      : examples;
  $('total').textContent = `${queue.length} 首`;
  $('tracks').replaceChildren();
  if (!queue.length) {
    const text = document.createElement('div');
    text.className = 'empty';
    text.textContent = q ? '没有找到匹配的作品' : '还没有作品，写下第一段灵感吧。';
    if (!q) {
      const button = rowButton('spark', '开始创作', () => setLibrary(false), 'button');
      button.append('开始创作');
      text.append(button);
    }
    $('tracks').append(text);
  }
  for (const song of queue) {
    const row = document.createElement('div');
    row.className = 'row';
    row.dataset.id = song.id;
    const run = () => (song.id === current?.id && files ? toggle() : playTrack(song, queue, true));
    const cover = rowButton(null, `播放 ${song.title}`, run, 'small-cover');
    const img = document.createElement('img');
    img.alt = '';
    img.src = art(song);
    cover.append(img, document.createElement('i'));
    const summary = document.createElement('div');
    summary.className = 'summary';
    const title = rowButton(null, song.title, run, 'title');
    title.textContent = song.title;
    const meta = document.createElement('small');
    meta.textContent = `${song.score.style} · ${song.score.instrument} · ${song.score.bpm} BPM`;
    summary.append(title, meta);
    const time = document.createElement('span');
    time.className = 'row-time';
    time.textContent = format(song.seconds);
    const actions = document.createElement('div');
    actions.className = 'row-tools';
    const apply = rowButton('pencil', `套用 ${song.title}`, () => reuse(song), 'reuse');
    apply.append('套用');
    actions.append(
      apply,
      rowButton('download', `${desktop ? '另存为' : '下载'} ${song.title}`, () => download(song)),
    );
    if (library) actions.append(rowButton('trash', `删除 ${song.title}`, () => removeSong(song)));
    row.append(cover, summary, time, actions);
    $('tracks').append(row);
  }
  displayPlay();
}
function removeSong(song) {
  $('removeText').textContent =
    `从${desktop ? '桌面作品库' : '当前浏览器'}中删除《${song.title}》？删除后无法恢复。`;
  $('confirmRemove').onclick = async () => {
    $('remove').close();
    await changeWorks((items) => items.filter((s) => s.id !== song.id));
    syncPlayer();
  };
  $('remove').showModal();
}

// Read the PCM peaks from the same stereo WAV used for playback and download.
function measure(buffer) {
  const data = new Int16Array(buffer, 44);
  const bins = new Float32Array(800);
  for (let i = 0; i < data.length; i += 8) {
    const index = Math.floor((i * bins.length) / data.length);
    bins[index] = Math.max(bins[index], Math.abs(data[i]), Math.abs(data[i + 1]));
  }
  const max = Math.max(...bins, 1);
  return bins.map((v) => v / max);
}
function wave() {
  const canvas = $('waveform');
  const width = canvas.clientWidth,
    height = canvas.clientHeight,
    dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!peaks) return;
  const count = Math.max(1, Math.floor(width / 4));
  ctx.lineCap = 'round';
  ctx.lineWidth = 2.2;
  for (let i = 0; i < count; i++) {
    const x = ((i + 0.5) * width) / count;
    const h = Math.max(1, peaks[Math.floor((i * peaks.length) / count)] * (height * 0.47));
    ctx.strokeStyle = i / count <= Number($('seek').value) / 1000 ? '#c2f765' : '#ffffff73';
    ctx.beginPath();
    ctx.moveTo(x, height / 2 - h);
    ctx.lineTo(x, height / 2 + h);
    ctx.stroke();
  }
}
function displayPlay() {
  const playing = !audio.paused && !audio.ended;
  $('play').innerHTML = icon(playing ? 'pause' : 'play');
  $('play').setAttribute('aria-label', playing ? '暂停' : '播放');
  $('player').classList.toggle('playing', playing);
  for (const row of $('tracks').children) {
    if (!row.dataset.id) continue;
    const active = row.dataset.id === current?.id;
    row.classList.toggle('active', active);
    row.querySelector('i').innerHTML = icon(active && playing ? 'pause' : 'play');
    const name = row.querySelector('.title').textContent;
    row
      .querySelector('.small-cover')
      .setAttribute('aria-label', `${active && playing ? '暂停' : '播放'} ${name}`);
  }
}
function setTime() {
  $('elapsed').textContent = format(audio.currentTime || 0);
  $('seek').value = Math.round(
    (1000 * (audio.currentTime || 0)) / (audio.duration || current?.seconds || 1),
  );
  wave();
}
async function toggle() {
  if (loading) return;
  if (!files) {
    if (current) await playTrack(current, currentQueue, true);
    return;
  }
  if (!audio.paused) {
    audio.pause();
    return;
  }
  try {
    await audio.play();
  } catch (error) {
    if (error.name !== 'AbortError') toast('请点击播放按钮开始试听。');
  }
}
let playbackUrl;
async function playTrack(song, queue, autoplay, result) {
  if (!song) return;
  const id = ++playbackId;
  loading = true;
  audio.pause();
  files = null;
  peaks = null;
  $('play').disabled = $('seek').disabled = $('export').disabled = true;
  $('reuse').disabled = false;
  current = song;
  currentQueue = queue;
  trackIndex = queue.indexOf(song);
  $('player').style.setProperty('--cover', `url("${art(song)}")`);
  $('cover').src = art(song);
  $('trackName').textContent = song.title;
  $('trackName').title = song.title;
  $('trackSource').textContent = song.source;
  $('meta').textContent =
    `${song.score.style}　·　${song.score.instrument}　·　${song.score.bpm} BPM`;
  $('duration').textContent = format(song.seconds);
  $('elapsed').textContent = '00:00';
  $('seek').value = 0;
  wave();
  displayPlay();
  try {
    const data = result || (await render({ score: song.score, seconds: song.seconds }));
    if (id !== playbackId) return;
    files = data;
    peaks = measure(data.wav);
    if (playbackUrl) URL.revokeObjectURL(playbackUrl);
    playbackUrl = URL.createObjectURL(new Blob([files.wav], { type: 'audio/wav' }));
    audio.src = playbackUrl;
    wave();
  } catch (err) {
    if (id === playbackId) toast(err.message);
  } finally {
    if (id === playbackId) {
      loading = false;
      $('play').disabled = false;
      $('seek').disabled = $('export').disabled = !files;
    }
  }
  if (autoplay && files) await toggle();
}
function skip(delta) {
  const queue = currentQueue;
  if (queue.length)
    playTrack(queue[(trackIndex + delta + queue.length) % queue.length], queue, true);
}
let downloads = [];
let saving = false;
async function saveNative(song, format) {
  if (saving) return;
  saving = true;
  errorAt('saveError');
  try {
    const saved = await native('save_music', {
      input: { score: song.score, seconds: song.seconds },
      title: song.title,
      format,
    });
    if (saved) {
      $('download').close();
      toast('作品已保存');
    }
  } catch (err) {
    errorAt('saveError', err.message);
  } finally {
    saving = false;
  }
}
async function download(song) {
  if (!song) return;
  $('exportName').textContent = song.title;
  if (desktop) {
    errorAt('saveError');
    for (const format of ['wav', 'midi', 'json']) {
      $(format).href = '#';
      $(format).onclick = (event) => {
        event.preventDefault();
        saveNative(song, format);
      };
    }
    $('download').showModal();
    return;
  }
  try {
    const data =
      (song.id === current?.id && files) ||
      (await render({ score: song.score, seconds: song.seconds }));
    downloads.forEach((url) => URL.revokeObjectURL(url));
    downloads = [];
    for (const [id, bytes, ext, type] of [
      ['wav', data.wav, 'wav', 'audio/wav'],
      ['midi', data.midi, 'mid', 'audio/midi'],
      ['json', JSON.stringify(song.score, null, 2), 'json', 'application/json'],
    ]) {
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      downloads.push(url);
      $(id).href = url;
      $(id).download = `${song.title.replace(/[\\/:*?"<>|]/g, '_')}.${ext}`;
    }
    $('download').showModal();
  } catch (err) {
    toast(err.message);
  }
}
function currentForm() {
  const request = {
    prompt: $('prompt').value.trim(),
    style: selected('styles').value,
    seconds: Number(selected('lengths').dataset.sec),
  };
  if (pro)
    Object.assign(request, {
      instrument: $('instrument').value,
      bpm: Number($('tempo').value),
      minor: $('tonality').value === 'minor',
      drums: $('drums').checked,
    });
  return request;
}
function titleFor(prompt) {
  const match = inspirations.find(([, p]) => p === prompt);
  const first = prompt.split(/[。！？!?,，、\n；]/u).find((t) => t.trim());
  return (
    (pro && $('songName').value.trim()) ||
    match?.[0] ||
    Array.from(first?.trim() || '我的作品')
      .slice(0, 12)
      .join('')
  );
}
async function generate(manual = false) {
  if (generating) return;
  const form = currentForm();
  errorAt('error');
  errorAt('pasteError');
  if (!form.prompt) return errorAt('error', '请先写下创作描述。');
  if (settings.engine === 'paste' && !manual) {
    $('instructions').value = instruction(form);
    $('answer').value = '';
    $('manual').showModal();
    return;
  }
  const mode = settings.engine,
    title = titleFor(form.prompt);
  generating = true;
  $('generate').disabled = true;
  $('pasteForm').querySelector('.primary').disabled = true;
  $('generate').querySelector('span').textContent =
    mode === 'api' ? '大模型正在作曲…' : '正在合成…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    let score;
    if (mode === 'api') {
      score = desktop
        ? parseScore(
            await native('compose_music', {
              address: settings.base,
              model: settings.model,
              key: settings.key,
              content: instruction(form),
            }),
          )
        : await composeAI(settings, form, controller.signal);
      score.style = form.style;
    }
    if (mode === 'paste') score = parseScore($('answer').value);
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    const data = await render({ ...form, seed, score });
    const artwork = /雨|夜|城市|霓虹|傍晚的街/.test(form.prompt)
      ? 'night'
      : /山|草|森林|野花|阳光/.test(form.prompt)
        ? 'meadow'
        : /海|夕阳|黄昏/.test(form.prompt)
          ? 'sunset'
          : covers[seed % 3];
    const song = {
      id: crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
      title,
      art: artwork,
      prompt: form.prompt,
      seconds: form.seconds,
      score: data.score,
      source: mode === 'local' ? '本地作曲' : mode === 'api' ? '大模型作曲' : '导入乐谱',
    };
    const saved = await changeWorks((items) => [song, ...items]);
    if (manual) $('manual').close();
    showWorks = true;
    $('search').value = '';
    list();
    await playTrack(song, [...works], true, data);
    if (saved) toast('已保存到「我的作品」');
    $('player').scrollIntoView({ block: 'nearest' });
  } catch (err) {
    const message = controller.signal.aborted ? '请求超时，请检查模型服务后再试。' : err.message;
    errorAt(manual && $('manual').open ? 'pasteError' : 'error', message);
  } finally {
    clearTimeout(timer);
    generating = false;
    $('generate').disabled = false;
    $('pasteForm').querySelector('.primary').disabled = false;
    $('generate').querySelector('span').textContent =
      settings.engine === 'paste' ? '获取作曲指令' : '生成音乐';
  }
}
let modelTimer, modelLookup;
const picker = $('modelSelect');
function cancelLookup() {
  clearTimeout(modelTimer);
  modelLookup?.abort();
  modelLookup = null;
  $('refreshModels').disabled = false;
}
function showModels(ids = [], selected = '') {
  const placeholder = new Option(ids.length ? '请选择对话模型' : '暂未获取模型', '');
  placeholder.disabled = true;
  picker.replaceChildren(placeholder, ...ids.map((id) => new Option(id, id)));
  picker.value = ids.includes(selected) ? selected : ids.length === 1 ? ids[0] : '';
  picker.disabled = !ids.length;
  $('modelStatus').classList.remove('danger');
  $('modelStatus').textContent = ids.length
    ? `已获取 ${ids.length} 个模型，请选用支持 Chat Completions 的对话模型。`
    : '输入密钥后自动获取列表。免密钥服务可点「刷新列表」。';
}
function modelMode(manual) {
  picker.hidden = manual;
  $('model').hidden = !manual;
  $('model').disabled = !manual;
  $('modelLabel').htmlFor = manual ? 'model' : 'modelSelect';
  $('modelStatus').hidden = $('refreshModels').hidden = manual;
  $('toggleManual').textContent = manual ? '从列表选择' : '手动输入';
  errorAt('modelError');
}
function serviceConfig() {
  const service = $('base').value.trim();
  const base = endpoint(service);
  const key = normalizeKey($('key').value);
  if (key && settings.key === key && settings.base !== base && !keyEdited) {
    $('key').value = '';
    throw new Error('服务地址已更改，请重新填写密钥。');
  }
  return { service, base, key };
}
async function refreshModels() {
  cancelLookup();
  if (!$('settings').open || $('engine').value !== 'api' || picker.hidden) return;
  errorAt('modelError');
  const controller = (modelLookup = new AbortController());
  const timeout = setTimeout(() => controller.abort(), 20000);
  $('refreshModels').disabled = true;
  $('modelStatus').classList.remove('danger');
  $('modelStatus').textContent = '正在获取模型列表…';
  try {
    const { base, key } = serviceConfig();
    const ids = desktop
      ? modelIds(await native('list_models', { address: modelsEndpoint(base), key }))
      : await listModels({ base, key }, controller.signal);
    // A native request can finish after the dialog was closed or credentials changed.
    if (controller !== modelLookup) return;
    if (controller.signal.aborted) throw new Error('请求超时');
    showModels(ids, picker.value);
  } catch (err) {
    if (controller !== modelLookup) return;
    showModels();
    $('modelStatus').classList.add('danger');
    $('modelStatus').textContent = controller.signal.aborted
      ? '获取模型超时，请刷新列表或手动输入。'
      : err.message;
  } finally {
    clearTimeout(timeout);
    if (controller === modelLookup) cancelLookup();
  }
}
function queueLookup() {
  if (!picker.hidden && picker.disabled && $('key').value.trim() && $('engine').value === 'api')
    modelTimer = setTimeout(refreshModels, 600);
}
function engineUI() {
  cancelLookup();
  const method = $('engine').value;
  $('remote').hidden = method !== 'api';
  for (const id of ['base', 'key']) $(id).disabled = method !== 'api';
  $('explain').textContent = {
    local: '按描述中的节奏、情绪和乐器关键词在本机编曲，无需调用大模型。',
    api: '请先确认服务地址，再填写密钥。模型负责写谱，音乐由本机合成。',
    paste: '在创作区获取指令，复制到你常用的大模型，再把回答粘贴回来。本页不需要 API 密钥。',
  }[method];
  $('modelPrivacy').textContent =
    (desktop
      ? '桌面版直连所填服务。'
      : location.origin === 'https://www.1516.cloud'
        ? '默认服务由官网转发，其他服务由浏览器直连。'
        : '浏览器直连所填服务，需允许跨域访问。') +
    '密钥只在当前窗口内存中保留。点击生成时会发送描述和参数，可能产生费用。';
  errorAt('modelError');
  queueLookup();
}
let keyEdited = false;
function openDialog(id, connect = false) {
  if (id === 'settings') {
    $('engine').value = connect ? 'api' : settings.engine;
    keyEdited = false;
    $('base').value = settings.service || defaultService;
    $('key').value = settings.key || '';
    $('model').value = settings.manual ? settings.model : '';
    showModels(settings.models, settings.model);
    modelMode(!!settings.manual);
    engineUI();
  }
  $(id).showModal();
}
$('base').oninput = () => {
  cancelLookup();
  $('key').value = $('model').value = '';
  keyEdited = false;
  showModels();
  modelMode(false);
};
$('key').oninput = () => {
  cancelLookup();
  keyEdited = true;
  errorAt('modelError');
  showModels();
  queueLookup();
};
$('refreshModels').onclick = refreshModels;
$('toggleManual').onclick = () => {
  cancelLookup();
  modelMode(!picker.hidden);
  if (picker.hidden) {
    if (!$('model').value) $('model').value = picker.value;
    $('model').focus();
  } else if (picker.disabled) {
    showModels();
    queueLookup();
  } else picker.focus();
};
picker.onchange = () => errorAt('modelError');
$('modelForm').onsubmit = (e) => {
  e.preventDefault();
  const engine = $('engine').value,
    config = { engine };
  if (engine === 'api') {
    try {
      Object.assign(config, serviceConfig());
    } catch (err) {
      return errorAt('modelError', err.message);
    }
    config.manual = picker.hidden;
    config.model = config.manual ? $('model').value.trim() : picker.value;
    if (!config.model) return errorAt('modelError', '请选择模型或手动输入模型 ID。');
    if (!config.manual) config.models = Array.from(picker.options, (o) => o.value).filter(Boolean);
  }
  settings = config;
  $('changeEngine').textContent = engine === 'local' ? '连接大模型' : '切换';
  $('engineName').textContent = { local: '本地作曲', api: '大模型作曲', paste: '粘贴乐谱' }[engine];
  $('engineHint').textContent = engine === 'api' ? settings.model : '免密钥';
  if (!generating)
    $('generate').querySelector('span').textContent =
      engine === 'paste' ? '获取作曲指令' : '生成音乐';
  $('settings').close();
  errorAt('error');
};
$('settings').onclose = () => {
  cancelLookup();
  showModels();
  $('key').value = '';
};
$('engine').onchange = engineUI;
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('instructions').value);
    $('copy').lastChild.textContent = '已复制';
    setTimeout(() => ($('copy').lastChild.textContent = '复制指令'), 2000);
  } catch {
    $('instructions').select();
    $('copy').lastChild.textContent = '请手动复制选中内容';
  }
};
$('editor').onsubmit = (e) => {
  e.preventDefault();
  generate();
};
$('pasteForm').onsubmit = (e) => {
  e.preventDefault();
  generate(true);
};
$('simple').onclick = () => setMode(false);
$('pro').onclick = () => setMode(true);
$('dice').onclick = () => {
  promptIndex = (promptIndex + 1) % inspirations.length;
  setPrompt(...inspirations[promptIndex]);
};
$('prompt').oninput = updateCount;
$('tempo').oninput = () => ($('tempoText').value = `${$('tempo').value} BPM`);
$('createTab').onclick = () => setLibrary(false);
$('libraryTab').onclick = () => setLibrary(true);
$('otherList').onclick = () => {
  showWorks = !showWorks;
  list();
};
$('search').oninput = list;
$('play').onclick = toggle;
$('prev').onclick = () => skip(-1);
$('next').onclick = () => skip(1);
$('loop').onclick = () => {
  audio.loop = !audio.loop;
  pressed($('loop'), audio.loop);
};
$('export').onclick = () => download(current);
if (desktop) {
  $('storageNote').textContent = '作品保存在这台电脑的桌面作品库中。请及时导出备份。';
  $('download').querySelector('h2').textContent = '另存作品';
  $('export').lastChild.textContent = '另存为';
  $('helpWorks').textContent =
    '作品保存在桌面作品库，与网页版分开存放。按 ⌘S 或 Ctrl+S 导出 WAV、分轨 MIDI 或 JSON 乐谱。重新导入乐谱时请选好时长。当前版本不合成人声。';
  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!e.repeat && !document.querySelector('dialog[open]')) $('export').click();
    }
  });
}
$('reuse').onclick = () => {
  if (current) reuse(current);
};
$('seek').oninput = () => {
  if (files) {
    audio.currentTime = (Number($('seek').value) * current.seconds) / 1000;
    setTime();
  }
};
audio.onplay = audio.onpause = audio.onended = displayPlay;
audio.ontimeupdate = setTime;
$('volume').oninput = () => {
  audio.muted = false;
  audio.volume = Number($('volume').value) / 100;
};
$('mute').onclick = () => {
  if (audio.volume === 0) {
    audio.volume = 0.75;
    audio.muted = false;
  } else audio.muted = !audio.muted;
};
audio.onvolumechange = () => {
  const muted = audio.muted || audio.volume === 0;
  $('volume').value = audio.muted ? 0 : Math.round(audio.volume * 100);
  $('mute').innerHTML = icon(muted ? 'mute' : 'sound');
  $('mute').setAttribute('aria-label', muted ? '恢复声音' : '静音');
};
audio.volume = 0.75;
new ResizeObserver(wave).observe($('waveform'));
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = icon(el.dataset.icon)));
document
  .querySelectorAll('[data-open]')
  .forEach(
    (el) =>
      (el.onclick = () =>
        openDialog(
          el.dataset.open,
          el.classList.contains('engine') && settings.engine === 'local',
        )),
  );
document
  .querySelectorAll('[data-close]')
  .forEach((el) => (el.onclick = () => el.closest('dialog').close()));
styles.forEach((name, i) => {
  const el = document.createElement('button');
  el.type = 'button';
  el.value = name;
  el.innerHTML = icon(['note', 'guitar', 'wave', 'disc', 'leaf', 'bolt'][i]);
  el.append(name);
  $('styles').append(el);
});
for (const group of ['styles', 'lengths'])
  for (const el of $(group).children) el.onclick = () => select(group, el);
select('styles', $('styles').firstChild);
updateCount();
try {
  works = readWorks();
} catch {
  useMemory();
}
if (works.length) {
  showWorks = true;
  list();
  playTrack(works[0], works, false);
}
try {
  const scores = await (await fetch('./examples.json')).json();
  examples = scores.map((score, i) => ({
    id: `demo${i}`,
    art: covers[i],
    title: inspirations[i][0],
    prompt: inspirations[i][1],
    score,
    seconds: 30,
    source: '灵感试听',
  }));
  if (!current && examples.length) playTrack(examples[0], examples, false);
  list();
} catch {
  list();
  errorAt('error', '示范乐谱暂时无法载入，仍可创建新作品。');
}
