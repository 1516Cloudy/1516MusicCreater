// Local, optional Mandarin speech stage. The Rust engine performs the singing.
import * as ort from './runtime/ort.wasm.min.mjs';
import { pinyin } from './runtime/pinyin/index.mjs';
import { referenceFeatures, vocoderPCM } from './voice-dsp.mjs';
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL('./runtime/', import.meta.url).href;

export function tokenize(text, vocabulary) {
  const normalized = text
    .trim()
    .replace(/\s+/g, '')
    .replace(/[。？！!?；;…]+/gu, '.')
    .replace(/[、，:：]+/gu, ',')
    .replace(/[“”‘’《》"']/gu, '')
    .replace(/[,.]*$/, '.');
  const tokens = [];
  for (const syllable of pinyin(normalized, { type: 'array', toneType: 'num' })) {
    if (/^[.,]$/.test(syllable)) {
      tokens.push(syllable);
      continue;
    }
    const m = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?([a-züê]+)([0-5])$/.exec(syllable);
    if (!m) throw new Error('音色演唱支持普通话，请用汉字书写歌词和录音原文。');
    if (m[1]) tokens.push(m[1] + '0');
    tokens.push(m[2].replace('ü', 'v') + (m[3] === '0' ? '5' : m[3]));
  }
  return tokens.map((part) => {
    const value = vocabulary.get(part);
    if (value == null) throw new Error(`音色包不支持读音 ${part}，请换字或选「朗读歌词」。`);
    return BigInt(value);
  });
}
const f32 = (data, dims) => new ort.Tensor('float32', data, dims);
const number = (value) => f32(Float32Array.of(value), []);
const ids = (values) => new ort.Tensor('int64', BigInt64Array.from(values), [1, values.length]);
const time = (i) => i / (8 - i);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function phrase(models, tokenIds, reference, features, progress) {
  const frames = features.length / 100;
  const { text_condition } = await models.encoder.run({
    tokens: ids(tokenIds),
    prompt_tokens: ids(reference),
    prompt_features_len: new ort.Tensor('int64', BigInt64Array.of(BigInt(frames)), []),
    speed: number(0.92),
  });
  const total = text_condition.dims[1],
    count = total - frames;
  if (count < 8 || count > 1500 || total > 2000)
    throw new Error('请核对录音原文和语速，将长歌词分行后再试。');
  const shape = [1, total, 100],
    speech = new Float32Array(total * 100),
    noise = new Float32Array(total * 100);
  speech.set(features);
  for (let i = 0; i < noise.length; i += 2) {
    const r = Math.sqrt(-2 * Math.log(1 - Math.random())),
      angle = 2 * Math.PI * Math.random();
    noise[i] = r * Math.sin(angle);
    noise[i + 1] = r * Math.cos(angle);
  }
  const input = {
    x: f32(noise, shape),
    speech_condition: f32(speech, shape),
    text_condition,
    guidance_scale: number(1),
  };
  for (let i = 0; i < 4; i++) {
    progress(i + 1);
    await tick();
    const { v } = await models.decoder.run({ ...input, t: number(time(i)) });
    const dt = time(i + 1) - time(i),
      values = v.data;
    for (let j = 0; j < noise.length; j++) noise[j] += dt * values[j];
    v.dispose();
  }
  text_condition.dispose();
  const mels = new Float32Array(count * 100);
  for (let m = 0; m < 100; m++)
    for (let i = 0; i < count; i++) mels[m * count + i] = 10 * noise[(i + frames) * 100 + m];
  const { mag, x, y } = await models.vocos.run({ mels: f32(mels, [1, 100, count]) });
  return vocoderPCM(mag.data, x.data, y.data);
}
export async function synthesize(read, pcm, transcript, lines, progress) {
  const vocab = new Map(
    new TextDecoder()
      .decode(await read('tokens.txt'))
      .trimEnd()
      .split('\n')
      .map((row) => row.split('\t')),
  );
  const reference = tokenize(transcript, vocab),
    features = referenceFeatures(pcm);
  const inputs = lines.map((line) => tokenize(line, vocab));
  const models = {};
  try {
    for (const [key, file] of Object.entries({
      encoder: 'encoder.int8.onnx',
      decoder: 'decoder.int8.onnx',
      vocos: 'vocos_24khz.onnx',
    })) {
      progress('正在载入本机音色模型…');
      models[key] = await ort.InferenceSession.create(new Uint8Array(await read(file)), {
        executionProviders: ['wasm'],
        enableCpuMemArena: false,
      });
    }
    const cache = new Map(),
      segments = [];
    let length = 0;
    for (const [i, line] of lines.entries()) {
      if (!cache.has(line))
        cache.set(
          line,
          await phrase(models, inputs[i], reference, features, (step) =>
            progress(`正在合成第 ${i + 1}/${lines.length} 行 · ${step}/4`),
          ),
        );
      const segment = cache.get(line);
      segments.push(segment);
      length += segment.length;
      if (length > 120 * 24000)
        throw new Error('人声长度超过两分钟，请精简歌词或加快参考录音语速。');
    }
    const voice = new Int16Array(length);
    let offset = 0;
    for (const segment of segments) {
      voice.set(segment, offset);
      offset += segment.length;
    }
    return { voice, parts: segments.map((s) => s.length) };
  } finally {
    for (const model of Object.values(models)) await model.release();
  }
}
