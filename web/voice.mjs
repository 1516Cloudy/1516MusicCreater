import { capture, decodeRecording, playbackBlob } from './capture.mjs';
import { installed, installPack, removePack } from './voice-pack.mjs';

const $ = (id) => document.getElementById(id);
const linesOf = (lyrics) =>
  lyrics
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
const count = (s) => s.match(/[a-zA-Z]+(?:['’][a-zA-Z]+)*|[\p{L}\p{N}]/gu)?.length || 0;
const example = '落日把海面悄悄点亮\n我们追着浪花去远方\n风把车窗吹成了画框\n一路收藏橘色的光';
function fail(message = '') {
  $('voiceError').textContent = message;
  $('voiceError').hidden = !message;
}
function checkChinese(text) {
  if (!/^[\p{Script=Han}\s。！？?!；;…、，,:：.“”‘’《》"']+$/u.test(text))
    throw new Error('音色演唱请用普通话汉字，数字也请改成汉字。其他语言可用「朗读歌词」。');
}
function perform(pcm, transcript, lines, signal, progress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./voice-worker.mjs', import.meta.url), { type: 'module' });
    const cancel = () => finish(null, new Error('已取消合成。'));
    const finish = (value, error) => {
      worker.terminate();
      signal.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(value);
    };
    signal.addEventListener('abort', cancel, { once: true });
    worker.onerror = () =>
      finish(null, new Error('无法启动音色模型，请检查设备内存与浏览器版本，或改用「朗读歌词」。'));
    worker.onmessage = ({ data }) => {
      if (data.progress) progress(data.progress);
      else finish(data, data.error ? new Error(data.error) : null);
    };
    worker.postMessage({ pcm, transcript, lines });
  });
}
export function setupVocals({ native, desktop, audio, write, form }) {
  let enabled = false,
    clone = true,
    pcm,
    clipUrl,
    job,
    packJob,
    busy = false,
    ready = false,
    writing = false;
  const preview = new Audio(),
    panel = $('vocals');
  const mobile = matchMedia('(max-width:900px)');
  function layout() {
    if (mobile.matches) $('editor').querySelector('.bottom').before(panel);
    else $('player').before(panel);
  }
  layout();
  mobile.addEventListener('change', layout);
  const selected = (id, on) => $(id).setAttribute('aria-pressed', String(on));
  function meter() {
    const n = form().seconds;
    $('meterText').textContent =
      `${count($('lyrics').value)} 字 · ${n} 秒建议 ${Math.round(n * 1.2)}–${Math.round(n * 2.5)} 字，最多 ${n * 4} 字`;
  }
  function lock() {
    for (const id of [
      'importVoice',
      'voiceFile',
      'previewTake',
      'clearTake',
      'writeLyrics',
      'sampleLyrics',
      'lyrics',
      'transcript',
      'voiceConsent',
      'range',
      'gain',
    ])
      $(id).disabled = !!job || busy;
    for (const id of ['cloneMode', 'readMode', 'instrumental', 'songMode', 'getPack', 'deletePack'])
      $(id).disabled = busy;
    $('writeLyrics').disabled = writing || busy || !!job;
    $('recordVoice').disabled = busy || (!!job && !job.stop);
    $('cancelRecord').hidden = !job;
    $('importVoice').hidden = !!job;
    $('voiceLevel').hidden = !job;
    $('recordVoice').classList.toggle('recording', !!job);
    if (!job) $('recordLabel').textContent = pcm ? '重新录音' : '开始录音';
  }
  function enable(on) {
    if (busy) return;
    enabled = on;
    panel.hidden = !on || $('editor').hidden;
    selected('instrumental', !on);
    selected('songMode', on);
    if (!on) {
      cancel();
      clear();
    }
    meter();
    fail();
  }
  function choose(useReference) {
    if (clone !== useReference) {
      cancel();
      clear();
    }
    clone = useReference;
    fail();
    $('reference').hidden = $('packBlock').hidden = !clone;
    $('readHint').hidden = clone;
    selected('cloneMode', clone);
    selected('readMode', !clone);
  }
  function consent() {
    if (!$('voiceConsent').checked) {
      $('voiceConsent').focus();
      throw new Error('请先确认你有权使用这段声音。');
    }
  }
  function clear() {
    preview.pause();
    preview.removeAttribute('src');
    preview.load();
    if (clipUrl) URL.revokeObjectURL(clipUrl);
    pcm = clipUrl = undefined;
    $('take').hidden = true;
    lock();
  }
  function accept(samples) {
    if (clone && (samples.length < 3 * 24000 || samples.length > 10 * 24000))
      throw new Error('请录制 3–10 秒的普通话参考音。');
    clear();
    pcm = samples;
    clipUrl = URL.createObjectURL(playbackBlob(samples));
    preview.src = clipUrl;
    $('takeTime').textContent =
      `${clone ? '参考音色' : '歌词录音'} · ${(samples.length / 24000).toFixed(1)} 秒`;
    $('take').hidden = false;
    lock();
  }
  function cancel() {
    if (!job) return;
    clearInterval(job.timer);
    job.controller.abort();
    if (desktop && job.recording) native('record_cancel').catch(() => {});
    job = null;
    lock();
  }
  function close(token) {
    if (job === token) {
      clearInterval(job.timer);
      job = null;
      lock();
    }
  }
  async function record() {
    fail();
    if (job) return finishRecord();
    try {
      consent();
    } catch (err) {
      return fail(err.message);
    }
    audio.pause();
    preview.pause();
    const token = (job = { controller: new AbortController(), recording: true });
    const level = (v) => {
      if (job === token) $('voiceLevel').value = Math.min(1, v * 3);
    };
    $('recordLabel').textContent = '等待麦克风…';
    level(0);
    lock();
    try {
      if (desktop) {
        await native('record_start');
        token.stop = async () => new Int16Array(await native('record_stop'));
      } else token.stop = await capture(level, token.controller.signal);
      if (job !== token) return;
      const started = performance.now(),
        limit = clone ? 10 : 60;
      lock();
      $('recordLabel').textContent = '停止 · 0 秒';
      token.timer = setInterval(() => {
        const elapsed = (performance.now() - started) / 1000;
        $('recordLabel').textContent = `停止 · ${elapsed.toFixed(1)} 秒`;
        if (elapsed >= limit - 0.08) {
          finishRecord();
          return;
        }
        if (desktop)
          native('record_level')
            .then(level)
            .catch(() => {});
      }, 90);
    } catch (error) {
      if (job === token) {
        fail(error.message);
        cancel();
      }
    }
  }
  async function finishRecord() {
    if (!job?.stop) return;
    const token = job,
      stop = job.stop;
    token.stop = null;
    clearInterval(token.timer);
    lock();
    try {
      const samples = await stop();
      if (job === token) accept(samples.subarray(0, 24000 * (clone ? 10 : 60)));
    } catch (error) {
      if (job === token) fail(error.message);
    } finally {
      close(token);
    }
  }
  $('recordVoice').onclick = record;
  $('cancelRecord').onclick = cancel;
  $('importVoice').onclick = () => {
    try {
      consent();
      $('voiceFile').click();
    } catch (err) {
      fail(err.message);
    }
  };
  $('voiceFile').onchange = async () => {
    const file = $('voiceFile').files[0];
    $('voiceFile').value = '';
    if (job || !file) return;
    const token = (job = { controller: new AbortController() });
    fail();
    lock();
    try {
      consent();
      const data = await decodeRecording(file);
      if (job === token) accept(data);
    } catch (e) {
      if (job === token) fail(e.message);
    } finally {
      close(token);
    }
  };
  $('clearTake').onclick = clear;
  $('voiceConsent').onchange = () => {
    fail();
    if (!$('voiceConsent').checked) clear();
  };
  $('previewTake').onclick = async () => {
    if (!preview.paused) {
      preview.pause();
      return;
    }
    audio.pause();
    preview.currentTime = 0;
    try {
      await preview.play();
    } catch {
      fail('无法播放录音，请重新录制。');
    }
  };
  preview.onplay = () => ($('previewTake').textContent = '暂停');
  preview.onpause = () => ($('previewTake').textContent = '试听');
  audio.addEventListener('play', () => {
    preview.pause();
    if (job?.recording) audio.pause();
  });
  window.addEventListener('pagehide', () => {
    cancel();
    clear();
    packJob?.abort();
  });
  $('songMode').onclick = () => enable(true);
  $('instrumental').onclick = () => enable(false);
  $('cloneMode').onclick = () => choose(true);
  $('readMode').onclick = () => choose(false);
  $('lyrics').oninput = meter;
  $('lengths').addEventListener('click', () => queueMicrotask(meter));
  $('sampleLyrics').onclick = () => {
    if ($('lyrics').value.trim() && !confirm('替换当前歌词为示例？')) return;
    $('lyrics').value = example;
    meter();
  };
  $('writeLyrics').onclick = async () => {
    const before = $('lyrics').value;
    if (before.trim() && !confirm('用新写的歌词替换现有文字？')) return;
    fail();
    writing = true;
    lock();
    $('writeLyrics').lastChild.textContent = ' 写词中…';
    try {
      const text = await write();
      if (text && $('lyrics').value === before) {
        $('lyrics').value = text;
        meter();
      }
    } catch (err) {
      fail(err.message);
    } finally {
      writing = false;
      lock();
      $('writeLyrics').lastChild.textContent = 'AI 写词';
    }
  };
  $('gain').oninput = () => ($('gainText').value = `${$('gain').value}%`);
  function showPack(value) {
    ready = value;
    $('getPack').hidden = value;
    $('deletePack').hidden = !value;
    $('packStatus').textContent = value
      ? '音色包已就绪 · 在本机合成，请耐心等待。'
      : '首次需下载，之后在本机合成普通话人声。';
  }
  installed()
    .then(showPack)
    .catch(() => {});
  $('getPack').onclick = () => {
    if (packJob) packJob.abort();
    else $('voiceLicense').showModal();
  };
  $('acceptPack').onclick = async () => {
    $('voiceLicense').close();
    $('deletePack').hidden = true;
    fail();
    packJob = new AbortController();
    $('getPack').textContent = '取消下载';
    const progress = (n) => ($('packStatus').textContent = `正在下载并校验音色包 · ${n}%`);
    progress(0);
    try {
      await installPack(progress, packJob.signal);
      showPack(true);
    } catch (e) {
      showPack(false);
      $('deletePack').hidden = false;
      fail(
        packJob.signal.aborted
          ? '下载已取消，可继续下载。'
          : '音色包下载失败，请检查网络和可用空间。' + e.message,
      );
    } finally {
      packJob = null;
      $('getPack').textContent = '下载音色包 · 184 MB';
    }
  };
  $('deletePack').onclick = async () => {
    try {
      await removePack();
      showPack(false);
      fail();
    } catch {
      fail('清除失败，请检查存储权限。');
    }
  };
  function snapshot() {
    if (!enabled) return;
    if (writing) throw new Error('正在写词，请稍后再生成。');
    if (job) throw new Error('请先结束录音。');
    const lyrics = linesOf($('lyrics').value).join('\n'),
      lines = linesOf(lyrics),
      transcript = $('transcript').value.trim();
    if (!lines.length || lines.some((line) => !count(line)))
      throw new Error('请填写歌词，每行至少一个字。');
    if (count(lyrics) > 4 * form().seconds) throw new Error('歌词太长，请缩短歌词或增加生成时长。');
    consent();
    if (!pcm) throw new Error('请先录制或导入人声。');
    if (clone) {
      checkChinese(lyrics);
      checkChinese(transcript);
      if (
        count(transcript) < 6 ||
        count(transcript) > 60 ||
        count(transcript) / (pcm.length / 24000) < 1.5 ||
        count(transcript) / (pcm.length / 24000) > 9
      )
        throw new Error('请核对录音原文，按每秒约 3–5 个字朗读。');
      if (lines.some((l) => count(l) > 20 || l.length > 50))
        throw new Error('请将每句歌词分成不超过 20 字的短行。');
      if (packJob) throw new Error('正在下载音色包，完成后再生成。');
      if (!ready) throw new Error('请先下载音色包，或切换到「朗读歌词」。');
    }
    preview.pause();
    fail();
    const vocal = {
      lyrics,
      high: $('range').value === 'high',
      gain: Number($('gain').value) / 100,
    };
    const sample = pcm,
      imitate = clone;
    return {
      lengths: lines.map(count),
      vocal,
      imitate,
      async prepare(signal, progress) {
        signal.throwIfAborted();
        const result = imitate
          ? await perform(sample, transcript, lines, signal, progress)
          : { voice: sample, parts: [] };
        vocal.parts = result.parts;
        return result.voice;
      },
    };
  }
  return {
    snapshot,
    lock(value) {
      busy = value;
      lock();
    },
    library(value) {
      if (value) {
        cancel();
        preview.pause();
      }
      panel.hidden = value || !enabled;
    },
    reuse(song) {
      if (!busy) {
        enable(!!song.lyrics);
        if (song.lyrics) {
          $('lyrics').value = song.lyrics;
          meter();
        }
      }
    },
  };
}
