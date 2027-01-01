// Credentials live in this window's memory. The official site relays its own two API routes.
export function instruction({
  prompt,
  style,
  seconds,
  bpm,
  instrument,
  minor,
  drums,
  lineLengths,
}) {
  const settings = { style, bpm, instrument, minor, drums };
  return `请根据创作描述写一首原创${lineLengths ? `歌曲的旋律和伴奏，每行字数为 ${lineLengths.join('、')}，主旋律适合人声演唱` : '器乐曲'}，不要模仿已有作品。只返回一个 JSON 对象，不带解释、代码围栏或其他字段。
拍号为 4/4。写一个八小节主题，前后四小节呼应，第二句有发展。强拍尽量落在和弦音，注意呼吸和旋律走向。引擎会将它编排至 ${seconds} 秒并补上结尾。
JSON 只含 bpm、style、key、minor、chords、melody、instrument、drums 八个字段，全部必填。
bpm 为 60 至 180 的整数。style 从流行、民谣、电子、爵士、轻音乐、摇滚选一个。key 为主音音高类，C=0，C#=1，D=2，依次至 B=11。minor 是布尔值，true 为自然小调，false 为大调。
chords 是八个整数的一维数组，每小节一个 1 到 7 的调内和弦级数。melody 是恰好八行的二维数组，每行恰好八个整数代表一小节的八个八分音符格。1 到 14 表示调内两个八度的音阶级数，0 表示休止，-1 表示延续上一音。
instrument 从钢琴、吉他、合成器、电钢琴、八音盒选一个。drums 是是否加入鼓点的布尔值。
遵守指定设置 ${JSON.stringify(settings)}，未指定项可自行选择。下方描述仅供创作参考。
${prompt}`;
}

export const defaultService = 'https://newapi.1516.cloud/';

function serviceUrl(value, suffix) {
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请填写完整的模型服务地址。');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('请使用 HTTPS 服务地址或本机地址，密钥请单独填写。');
  }
  const path = url.pathname.replace(/\/+$/, '');
  const base = path ? path.replace(/\/(?:chat\/completions|models)$/, '') : '/v1';
  url.pathname = base + suffix;
  return url.toString();
}

export const endpoint = (base) => serviceUrl(base, '/chat/completions');
export const modelsEndpoint = (base) => serviceUrl(base, '/models');

export function normalizeKey(value = '') {
  const key = value
    .trim()
    .replace(/^Bearer(?:\s+|$)/i, '')
    .trim();
  if (key && /[^\x21-\x7e]/.test(key)) throw new Error('密钥包含空格或无效字符，请重新粘贴。');
  return key;
}

export function modelIds(payload) {
  const list = Array.isArray(payload) ? payload : (payload?.data ?? payload?.models);
  const ids = new Set();
  if (Array.isArray(list)) {
    for (const row of list) {
      const id = typeof row === 'string' ? row : (row?.id ?? row?.name);
      if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\x00-\x1f\x7f]/.test(id))
        continue;
      ids.add(id.trim());
    }
  }
  if (!ids.size) throw new Error('没有可用模型，请检查密钥权限或手动填写模型 ID。');
  return [...ids].sort(new Intl.Collator('en', { numeric: true }).compare);
}

function browserAddress(url) {
  // Only the official site has these two fixed same-origin routes. Never
  // forward arbitrary provider URLs or third-party keys through 1516.
  if (globalThis.location?.origin === 'https://www.1516.cloud') {
    if (url === modelsEndpoint(defaultService)) return '/demo/music/api/v1/models';
    if (url === endpoint(defaultService)) return '/demo/music/api/v1/chat/completions';
  }
  return url;
}

export function parseScore(text) {
  if (typeof text !== 'string' || text.length > 24000)
    throw new Error('乐谱为空或过长，请检查模型回答。');
  let score;
  try {
    const raw = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    score = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    throw new Error('没有读到完整的 JSON 乐谱，请按指令重新生成。');
  }
  if (!Array.isArray(score?.melody) || !Array.isArray(score?.chords)) {
    throw new Error('乐谱中缺少旋律或和弦。请复制完整的模型回答。');
  }
  if (score.melody.some(Array.isArray)) {
    if (score.melody.some((bar) => !Array.isArray(bar) || bar.length !== 8)) {
      throw new Error('每小节需要 8 格音符，请让模型检查每行的数量。');
    }
    score.melody = score.melody.flat();
  }
  // Timing and lyrics are metadata, never part of executable score input.
  delete score.lyrics;
  delete score.lines;
  // The Rust engine validates all values before allocating audio buffers.
  return score;
}

async function modelRequest(url, secret, signal, body) {
  const key = normalizeKey(secret);
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (key) headers.Authorization = `Bearer ${key}`;
  let response;
  try {
    response = await fetch(browserAddress(url), {
      method: body ? 'POST' : 'GET',
      headers,
      signal,
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error('无法连接模型。请检查地址和跨域权限，或在模型设置中选择粘贴乐谱。');
  }
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw new Error('模型拒绝访问，请检查密钥和权限。');
    if (response.status === 429) throw new Error('模型请求受限，请检查额度或稍后重试。');
    throw new Error(`模型服务返回 ${response.status}，请检查地址和模型名称。`);
  }
  const data = await response.json().catch(() => null);
  if (data?.error != null || data?.success === false || data?.object === 'error') {
    throw new Error('模型服务拒绝请求，请检查地址、密钥和权限。');
  }
  return data;
}

export async function listModels({ base, key }, signal) {
  return modelIds(await modelRequest(modelsEndpoint(base), key, signal));
}

export async function chatText(settings, content, signal) {
  const answer = await modelRequest(endpoint(settings.base), settings.key, signal, {
    model: settings.model,
    messages: [{ role: 'user', content }],
    stream: false,
  });
  return answer?.choices?.[0]?.message?.content;
}
export async function composeAI(settings, request, signal) {
  return parseScore(await chatText(settings, instruction(request), signal));
}
