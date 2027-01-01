// ZipVoice uses centered 1024-point Hann frames at 24 kHz with a 256-sample hop.
const N = 1024,
  HOP = 256,
  BINS = 513,
  MELS = 100;
const hann = Float64Array.from(
  { length: N },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N),
);
const cos = hann.map((_, i) => Math.cos((2 * Math.PI * i) / N));
const sin = hann.map((_, i) => Math.sin((2 * Math.PI * i) / N));
function fft(re, im, inverse = false) {
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j |= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= N; size *= 2) {
    const half = size >> 1;
    for (let i = 0; i < N; i += size)
      for (let j = i, k = 0; j < i + half; j++, k += N / size) {
        const z = j + half,
          c = cos[k],
          s = inverse ? sin[k] : -sin[k];
        const x = re[z] * c - im[z] * s,
          y = re[z] * s + im[z] * c;
        re[z] = re[j] - x;
        im[z] = im[j] - y;
        re[j] += x;
        im[j] += y;
      }
  }
}
const edges = Float64Array.from(
  { length: MELS + 2 },
  (_, i) => 700 * (1 + 12000 / 700) ** (i / (MELS + 1)) - 700,
);
const filters = Array.from({ length: MELS }, (_, i) => {
  const [lo, mid, hi] = edges.subarray(i, i + 3),
    filter = [];
  for (let k = 1; k < BINS; k++) {
    const hz = (k * 24000) / N;
    const w = Math.min((hz - lo) / (mid - lo), (hi - hz) / (hi - mid));
    if (w > 0) filter.push([k, w]);
  }
  return filter;
});
export function referenceFeatures(samples) {
  const rms = Math.sqrt(samples.reduce((a, x) => a + x * x, 0) / samples.length);
  if (!(rms > 25) || samples.length < 24000 || samples.length > 240000)
    throw new Error('请用正常音量录一段清晰的普通话短句。');
  const scale = Math.max(1 / 32768, 0.1 / rms);
  const frames = 1 + Math.floor(samples.length / HOP),
    features = new Float32Array(frames * MELS);
  const re = new Float64Array(N),
    im = new Float64Array(N);
  for (let i = 0; i < frames; i++) {
    im.fill(0);
    for (let k = 0; k < N; k++) {
      let index = Math.abs(i * HOP + k - N / 2);
      if (index >= samples.length) index = 2 * samples.length - 2 - index;
      re[k] = samples[index] * scale * hann[k];
    }
    fft(re, im);
    for (let k = 0; k < BINS; k++) re[k] = Math.hypot(re[k], im[k]);
    for (let m = 0; m < MELS; m++) {
      let value = 0;
      for (const [k, w] of filters[m]) value += re[k] * w;
      features[i * MELS + m] = Math.log(value + 1e-10) * 0.1;
    }
  }
  return features;
}
// Vocos exports magnitude and unit phase as [1,513,T]. Overlap-add the
// conjugate-symmetric inverse transform, then remove the centered padding.
export function vocoderPCM(mag, x, y) {
  const frames = mag.length / BINS;
  if (
    !Number.isInteger(frames) ||
    frames <= 1 ||
    frames > 1800 ||
    x.length !== mag.length ||
    y.length !== mag.length
  )
    throw new Error('无法还原人声，请缩短每行歌词。');
  const wave = new Float32Array((frames - 1) * HOP + N),
    weight = new Float32Array(wave.length);
  const re = new Float64Array(N),
    im = new Float64Array(N);
  for (let i = 0; i < frames; i++) {
    for (let k = 0; k < BINS; k++) {
      const index = k * frames + i;
      re[k] = mag[index] * x[index];
      im[k] = mag[index] * y[index];
      if (k > 0 && k < N / 2) {
        re[N - k] = re[k];
        im[N - k] = -im[k];
      }
    }
    fft(re, im, true);
    for (let k = 0; k < N; k++) {
      const j = i * HOP + k;
      wave[j] += (re[k] * hann[k]) / N;
      weight[j] += hann[k] * hann[k];
    }
  }
  return Int16Array.from(wave.subarray(N / 2, -N / 2), (v, i) =>
    Math.round(32767 * Math.max(-1, Math.min(1, v / weight[i + N / 2]))),
  );
}
