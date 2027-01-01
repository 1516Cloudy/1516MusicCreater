// Browser-only audio I/O. No uploads, persistent storage, or microphone access on import.
const RATE = 24000;
const LIMIT = 60;
const TOO_LONG = '请使用不超过 60 秒的录音。';
const INVALID = '无法读取录音，请选择 WAV 或浏览器支持的音频文件。';
const INTERRUPTED = '录音中断，请检查麦克风连接和权限后重录。';

function pcm16(buffer) {
  if (buffer.length > RATE * LIMIT) throw new Error(TOO_LONG);
  if (buffer.length < RATE / 4) throw new Error('录音太短，请至少录制 0.25 秒。');
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) =>
    buffer.getChannelData(c),
  );
  const pcm = new Int16Array(buffer.length);
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    let value = 0;
    for (const channel of channels) value += channel[i];
    value /= channels.length;
    if (!Number.isFinite(value)) throw new Error(INVALID);
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
    peak = Math.max(peak, Math.abs(pcm[i]));
  }
  if (peak < 16) throw new Error('未检测到声音，请检查麦克风和录音音量。');
  return pcm;
}

// Reject long compressed tracks before allocating decoded PCM. Some recordings
// (notably WebM) have no duration metadata, so always check the PCM length too.
async function checkDuration(file) {
  const audio = new Audio();
  const url = URL.createObjectURL(file);
  let timeout;
  try {
    const seconds = await new Promise((resolve, reject) => {
      audio.preload = 'metadata';
      audio.onloadedmetadata = () => resolve(audio.duration);
      audio.onerror = () => reject(new Error(INVALID));
      timeout = setTimeout(() => reject(new Error(INVALID)), 8000);
      audio.src = url;
    });
    if (Number.isFinite(seconds) && seconds > LIMIT + 0.05) throw new Error(TOO_LONG);
  } finally {
    clearTimeout(timeout);
    audio.onloadedmetadata = audio.onerror = null;
    audio.removeAttribute('src');
    audio.load();
    URL.revokeObjectURL(url);
  }
}

export async function decodeRecording(file) {
  if (!file?.size) throw new Error(INVALID);
  if (file.size > 24 * 1024 * 1024) throw new Error('请使用不超过 24 MB 的录音文件。');
  await checkDuration(file);
  let buffer;
  try {
    // decodeAudioData resamples to the decoding context's rate, without opening an output device.
    const decoder = new OfflineAudioContext(1, 1, RATE);
    buffer = await decoder.decodeAudioData(await file.arrayBuffer());
  } catch {
    throw new Error(INVALID);
  }
  return pcm16(buffer);
}

export function playbackBlob(pcm) {
  if (!(pcm instanceof Int16Array) || !pcm.length) throw new Error(INVALID);
  if (pcm.length > RATE * LIMIT) throw new Error(TOO_LONG);
  const wav = new DataView(new ArrayBuffer(44 + pcm.byteLength));
  const tag = (offset, text) => {
    for (let i = 0; i < text.length; i++) wav.setUint8(offset + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  wav.setUint32(4, wav.byteLength - 8, true);
  tag(8, 'WAVEfmt ');
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, RATE, true);
  wav.setUint32(28, RATE * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  tag(36, 'data');
  wav.setUint32(40, pcm.byteLength, true);
  for (let i = 0; i < pcm.length; i++) wav.setInt16(44 + i * 2, pcm[i], true);
  return new Blob([wav], { type: 'audio/wav' });
}

// The audio thread loads this same-origin module in its own global scope. Only
// the first (downmixed) channel is recorded. All monitor outputs stay silent.
if (typeof AudioWorkletProcessor !== 'undefined') {
  class Recorder extends AudioWorkletProcessor {
    constructor() {
      super();
      this.remaining = Math.floor(sampleRate * LIMIT);
      this.chunk = new Float32Array(2048);
      this.offset = 0;
      this.port.onmessage = () => this.finish();
    }
    finish() {
      this.remaining = 0;
      this.port.postMessage(this.chunk.subarray(0, this.offset), [this.chunk.buffer]);
      this.port.postMessage(null);
      this.port.onmessage = null;
    }
    process(inputs) {
      if (!this.remaining) return false;
      const input = inputs[0][0];
      if (!input) return true;
      for (let i = 0; i < input.length; i++) {
        this.chunk[this.offset++] = input[i];
        if (--this.remaining === 0) {
          this.finish();
          return false;
        }
        if (this.offset === this.chunk.length) {
          this.port.postMessage(this.chunk, [this.chunk.buffer]);
          this.chunk = new Float32Array(2048);
          this.offset = 0;
        }
      }
      return true;
    }
  }
  registerProcessor('voice-recorder', Recorder);
}

async function resample(parts, length, rate) {
  if (length < rate / 4) throw new Error('录音太短或未收到声音，请检查麦克风后重录。');
  const offline = new OfflineAudioContext(1, Math.floor((length * RATE) / rate), RATE);
  const buffer = offline.createBuffer(1, length, rate);
  let offset = 0;
  for (const part of parts) {
    buffer.copyToChannel(part, 0, offset);
    offset += part.length;
  }
  parts.length = 0;
  if (rate === RATE) return pcm16(buffer);
  const input = offline.createBufferSource();
  input.buffer = buffer;
  input.connect(offline.destination);
  input.start();
  return pcm16(await offline.startRendering());
}

function stopTracks(stream) {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

export async function capture(onLevel, signal) {
  const cancelled = new DOMException('已取消录音。', 'AbortError');
  if (signal?.aborted) throw cancelled;
  if (
    !globalThis.navigator?.mediaDevices?.getUserMedia ||
    !globalThis.AudioContext ||
    !globalThis.AudioWorkletNode
  ) {
    throw new Error('当前浏览器无法录音，请通过 HTTPS 打开或导入音频文件。');
  }
  const context = new AudioContext();
  const parts = [];
  let stream, input, node, timeout, error, result;
  let length = 0;
  let complete;
  const closed = new Promise((resolve) => {
    complete = resolve;
  });
  function close(reason) {
    if (!complete) return;
    error = reason;
    clearTimeout(timeout);
    stopTracks(stream);
    input?.disconnect();
    node?.disconnect();
    node?.port.close();
    context.close().catch(() => {});
    signal?.removeEventListener('abort', abort);
    globalThis.removeEventListener('pagehide', abort);
    if (error) parts.length = 0;
    complete();
    complete = null;
  }
  function abort() {
    close(cancelled);
  }
  function interrupted() {
    close(new Error(INTERRUPTED));
  }
  function finish() {
    if (!complete) return;
    clearTimeout(timeout);
    stopTracks(stream);
    node.port.postMessage('stop');
    // A suspended audio thread may never send its last partial chunk.
    timeout = setTimeout(close, 500);
  }
  signal?.addEventListener('abort', abort, { once: true });
  globalThis.addEventListener('pagehide', abort, { once: true });
  try {
    // A permission prompt can outlive cancellation. Stop late grants immediately.
    const permission = navigator.mediaDevices
      .getUserMedia({ audio: { channelCount: 1 } })
      .then((s) => {
        if (!complete) return stopTracks(s);
        stream = s;
        // Never leave a granted device running if audio startup stalls.
        timeout = setTimeout(interrupted, 10000);
        for (const track of stream.getTracks())
          track.addEventListener('ended', interrupted, { once: true });
      });
    const ready = Promise.all([
      permission,
      context.resume(),
      context.audioWorklet.addModule(import.meta.url),
    ]);
    await Promise.race([ready, closed]);
    if (error) throw error;
    node = new AudioWorkletNode(context, 'voice-recorder', {
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    node.onprocessorerror = interrupted;
    node.port.onmessage = ({ data }) => {
      if (!complete) return;
      if (data === null) return close();
      if (!data.length) return;
      parts.push(data);
      length += data.length;
      let peak = 0;
      for (const value of data) peak = Math.max(peak, Math.abs(value));
      onLevel?.(Math.min(1, peak));
    };
    input = context.createMediaStreamSource(stream);
    input.connect(node);
    node.connect(context.destination);
    clearTimeout(timeout);
    timeout = setTimeout(finish, LIMIT * 1000);
  } catch (cause) {
    close(cause);
    if (cause === cancelled || signal?.aborted) throw cancelled;
    if (cause.name === 'NotAllowedError')
      throw new Error('请允许浏览器访问麦克风，或导入已有录音。');
    if (cause.name === 'NotFoundError') throw new Error('没有找到麦克风，请检查输入设备。');
    throw new Error(INTERRUPTED);
  }
  return async function stop() {
    if (!result) {
      finish();
      result = closed.then(() => {
        if (error) throw error;
        return resample(parts, length, context.sampleRate);
      });
    }
    return result;
  };
}
