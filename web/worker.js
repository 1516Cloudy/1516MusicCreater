// A single WASM instance runs in a worker, keeping synthesis off the UI thread.
let instance;
async function load() {
  const response = await fetch('./music1516.wasm');
  if (!response.ok) throw new Error('载入作曲引擎失败，请刷新页面重试。');
  return (await WebAssembly.instantiate(await response.arrayBuffer())).instance.exports;
}
self.onmessage = async ({ data: { id, input, voice } }) => {
  try {
    const wasm = await (instance ??= load());
    const bytes = new TextEncoder().encode(JSON.stringify(input));
    const addr = wasm.reserve_input(bytes.length);
    if (!addr) throw new Error('乐谱太大，请缩短后再试。');
    new Uint8Array(wasm.memory.buffer, addr, bytes.length).set(bytes);
    if (voice) {
      const pointer = wasm.reserve_voice(voice.length);
      if (!pointer) throw new Error('录音长度超出限制。');
      new Int16Array(wasm.memory.buffer, pointer, voice.length).set(voice);
    }
    const length = wasm.render();
    const read = (index, size) => new Uint8Array(wasm.memory.buffer, wasm.output(index), size);
    const header = JSON.parse(new TextDecoder().decode(read(0, length)));
    if (header.error) throw new Error(header.error);
    const wav = read(1, header.wav).slice().buffer;
    const midi = read(2, header.midi).slice().buffer;
    self.postMessage({ id, score: header.score, lines: header.lines, wav, midi }, [wav, midi]);
  } catch (error) {
    instance = null;
    self.postMessage({ id, error: error.message });
  }
};
