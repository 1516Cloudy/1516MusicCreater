import { synthesize } from './clone.mjs';
import { readPack } from './voice-pack.mjs';
self.onmessage = async ({ data: { pcm, transcript, lines } }) => {
  try {
    const result = await synthesize(readPack, pcm, transcript, lines, (progress) =>
      self.postMessage({ progress }),
    );
    self.postMessage(result, [result.voice.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message || '音色合成失败，请检查音色包。' });
  }
};
