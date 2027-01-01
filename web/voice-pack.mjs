// Separate from the song store: deleting the model cannot delete a user's music.
const entries = [
  ['tokens.txt', 2570, 'ce98c1afc5f7a20c2484dffdd68a1fff0a4a2cc707328833750c4476c37cdbda'],
  [
    'encoder.int8.onnx',
    5570211,
    'f2de9a761a85e5ddd125dee6e05bad1c7ee92c11b83b4d775dab216a6aa41379',
  ],
  [
    'decoder.int8.onnx',
    124657100,
    '3cc2e08a96610d7ea1b227398e97cdbbe0414499741d3aec0b8113db2a2ab251',
  ],
  [
    'vocos_24khz.onnx',
    54157409,
    'bcb3b970e384161c4d634f0bb9e999ff1c471b34c9bc0b1049a5014065ed3cc0',
  ],
];
const total = entries.reduce((n, [, size]) => n + size, 0);
const base = 'https://www.1516.cloud/demo/music-voice/v1/';
async function store(access, fn) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('music1516.voice-pack.v1', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('weights');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('weights', access);
      const request = fn(tx.objectStore('weights'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(new Error('无法保存音色包。请检查存储权限和剩余空间。'));
    });
  } finally {
    db.close();
  }
}
export async function installed() {
  const keys = await store('readonly', (s) => s.getAllKeys());
  return entries.every(([name]) => keys.includes(name));
}
export function removePack() {
  return store('readwrite', (s) => s.clear());
}
async function verify(name, bytes) {
  const [, size, hash] = entries.find((entry) => entry[0] === name);
  if (bytes?.byteLength !== size) throw new Error('音色包不完整，请清除后重新下载。');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('');
  if (hex !== hash) throw new Error('音色包校验失败，请清除后重试。');
  return bytes;
}
export async function readPack(name) {
  return verify(name, await store('readonly', (s) => s.get(name)));
}
export async function installPack(progress, signal) {
  let done = 0;
  for (const [name, size] of entries) {
    signal.throwIfAborted();
    const found = await store('readonly', (s) => s.count(name));
    if (found) {
      await readPack(name);
      done += size;
      continue;
    }
    const res = await fetch(base + name, {
      signal,
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
    if (!res.ok || !res.body) throw new Error('音色包下载失败，请检查网络后重试。');
    const reader = res.body.getReader(),
      bytes = new Uint8Array(size);
    let offset = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes.set(chunk.value, offset);
        offset += chunk.value.length;
        progress(Math.floor(((done + offset) * 100) / total));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    await verify(name, bytes.buffer);
    signal.throwIfAborted();
    await store('readwrite', (s) => s.put(bytes.buffer, name));
    done += size;
  }
}
