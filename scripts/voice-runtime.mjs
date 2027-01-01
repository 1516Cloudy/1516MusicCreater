// Bundle the runtime locally so neither speech nor transcriptions leave the device.
import { cpSync, mkdirSync } from 'node:fs';
const path = (name) => new URL('../' + name, import.meta.url);
mkdirSync(path('web/runtime'), { recursive: true });
for (const item of [
  'ort.wasm.min.mjs',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
]) {
  cpSync(path(`node_modules/onnxruntime-web/dist/${item}`), path(`web/runtime/${item}`));
}
cpSync(path('node_modules/pinyin-pro/dist/esm'), path('web/runtime/pinyin'), { recursive: true });
cpSync(path('node_modules/pinyin-pro/LICENSE'), path('web/runtime/PINYIN-LICENSE.txt'));
