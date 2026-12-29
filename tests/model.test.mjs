import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  composeAI,
  endpoint,
  instruction,
  listModels,
  modelIds,
  modelsEndpoint,
  normalizeKey,
  parseScore,
} from '../web/model.mjs';

// Reuse a score also checked by the Rust engine's validate_examples test.
const [score] = JSON.parse(readFileSync(new URL('../web/examples.json', import.meta.url), 'utf8'));
const bars = Array.from({ length: 8 }, (_, i) => score.melody.slice(i * 8, i * 8 + 8));
const answer = JSON.stringify({ ...score, melody: bars });
const request = {
  prompt: '夏夜的海风，安静而明亮',
  style: '民谣',
  seconds: 30,
  drums: false,
  minor: false,
};
const settings = {
  base: 'https://music.example',
  model: 'test-model',
  key: 'test-only-credential',
};
const success = () => Response.json({ choices: [{ message: { content: answer } }] });

test('正常化根地址、已有 API 前缀和本机地址，重复保存不会追加两次路径', () => {
  for (const [value, expected] of [
    [' https://music.example/ ', 'https://music.example/v1/chat/completions'],
    ['https://music.example/proxy/v2///', 'https://music.example/proxy/v2/chat/completions'],
    ['https://music.example/chat/completions/', 'https://music.example/chat/completions'],
    ['http://localhost:11434', 'http://localhost:11434/v1/chat/completions'],
    ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/v1/chat/completions'],
    ['http://[::1]:9090', 'http://[::1]:9090/v1/chat/completions'],
  ]) {
    assert.equal(endpoint(value), expected);
    assert.equal(endpoint(expected), expected);
  }
});

test('从根地址、版本前缀或完整接口地址切换模型列表和对话接口', () => {
  for (const [base, prefix] of [
    [' https://newapi.1516.cloud/ ', 'https://newapi.1516.cloud/v1'],
    ['https://music.example/v1', 'https://music.example/v1'],
    ['https://music.example/v1/models/', 'https://music.example/v1'],
    ['https://music.example/v1/chat/completions', 'https://music.example/v1'],
    ['https://music.example/proxy/v2///', 'https://music.example/proxy/v2'],
    ['http://127.0.0.1:8080/api/v1/models', 'http://127.0.0.1:8080/api/v1'],
  ]) {
    const models = `${prefix}/models`;
    const chat = `${prefix}/chat/completions`;
    for (const url of [base, models, chat]) {
      assert.equal(modelsEndpoint(url), models);
      assert.equal(endpoint(url), chat);
    }
  }
});

test('拒绝非本机明文地址、非 HTTP 协议和夹带凭据或参数的 URL，且不会发起请求', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', success);
  for (const base of [
    'music.example',
    'http://music.example',
    'http://localhost.example',
    'http://127.0.0.1.example',
    'file:///tmp/music',
    'ftp://localhost',
    'https://user:pass@music.example',
    'https://music.example/v1?key=private',
    'https://music.example/v1#private',
  ]) {
    await assert.rejects(
      composeAI({ ...settings, base }, request, new AbortController().signal),
      /服务地址/,
    );
    await assert.rejects(
      listModels({ ...settings, base }, new AbortController().signal),
      /服务地址/,
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('去除粘贴密钥时带入的空格和 Bearer 前缀', () => {
  assert.equal(normalizeKey(' Bearer sk-test '), 'sk-test');
  assert.equal(normalizeKey('bearer sk-test'), 'sk-test');
  assert.equal(normalizeKey(' sk-test '), 'sk-test');
  assert.equal(normalizeKey('   '), '');
  assert.throws(() => normalizeKey('sk-test\r\nX-Other: value'), /密钥/);
});

test('兼容 data、models 和直接返回的字符串列表，去重并丢弃无效模型', () => {
  for (const payload of [
    { data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }, { id: '' }, { id: 1 }, {}, null] },
    { models: [{ name: 'a' }, { name: 'b' }, { name: 'b' }, { name: '  ' }] },
    ['b', 'a', ' b ', '', ' ', null, 2, false, 'bad\nid', 'x'.repeat(1024)],
  ]) {
    assert.deepEqual(modelIds(payload).sort(), ['a', 'b']);
  }
  for (const payload of [null, {}, [], { data: [] }, { models: [null, {}, { name: '  ' }] }]) {
    assert.throws(() => modelIds(payload));
  }
});

test('仅用地址和密钥即可直接读取模型列表，密钥只出现在鉴权头中', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () =>
    Response.json({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] }),
  );
  const { signal } = new AbortController();
  const base = 'https://newapi.1516.cloud/';
  const models = await listModels({ base, key: ` Bearer ${settings.key} ` }, signal);
  assert.deepEqual(models.sort(), ['a', 'b']);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://newapi.1516.cloud/v1/models');
  assert.equal(init.method ?? 'GET', 'GET');
  assert.equal(init.body, undefined);
  assert.equal(init.signal, signal);
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.equal(init.cache, 'no-store');
  assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${settings.key}`);
});

test('官网仅转发指定的模型列表和作曲接口，第三方地址和自定义路径保持直连', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', (_, init) =>
    init.method === 'GET' ? Response.json(['model']) : success(),
  );
  const { signal } = new AbortController();
  globalThis.location = { origin: 'https://www.1516.cloud' };
  t.after(() => delete globalThis.location);
  for (const [base, expected] of [
    ['https://newapi.1516.cloud/', '/demo/music/api/v1/models'],
    ['https://newapi.1516.cloud/custom/v1', 'https://newapi.1516.cloud/custom/v1/models'],
    ['https://newapi.1516.cloud.example/', 'https://newapi.1516.cloud.example/v1/models'],
    [settings.base, 'https://music.example/v1/models'],
  ]) {
    await listModels({ base, key: settings.key }, signal);
    assert.equal(fetch.mock.calls.at(-1).arguments[0], expected);
    await composeAI({ ...settings, base }, request, signal);
    assert.equal(
      fetch.mock.calls.at(-1).arguments[0],
      expected.replace(/models$/, 'chat/completions'),
    );
  }
  assert.equal(fetch.mock.callCount(), 8);
});

test('本机无密钥读取模型时省略鉴权头', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Response.json(['local-model']));
  const { signal } = new AbortController();
  const models = await listModels({ base: 'http://localhost:11434', key: '' }, signal);
  assert.deepEqual(models, ['local-model']);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'http://localhost:11434/v1/models');
  assert.equal(new Headers(init.headers).has('authorization'), false);
});

test('模型列表请求失败、非 JSON 或缺少模型时不回显原文或密钥', async (t) => {
  const detail = `private-server-detail ${settings.key}`;
  const { signal } = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const response of [
    ...[401, 403, 429, 503].map((status) => () => new Response(detail, { status })),
    () => new Response(`<html>${detail}</html>`),
    () => Response.json({ data: [], error: detail }),
    () => Response.json({ data: [{ id: 'ignored' }], success: false, message: detail }),
    () => Promise.reject(new Error(detail)),
  ]) {
    fetch.mock.mockImplementation(response);
    await assert.rejects(listModels(settings, signal), (err) => {
      assert.ok(!err.message.includes(settings.key));
      assert.ok(!err.message.includes('private-server-detail'));
      return true;
    });
  }
});

test('提示词保留用户明确关闭的鼓点、小调选项，不附带模型密钥', () => {
  const prompt = instruction({ ...request, key: settings.key });
  assert.ok(prompt.includes(request.prompt));
  for (const [key, value] of Object.entries(request)) {
    if (key === 'seconds') assert.ok(prompt.includes(`${value} 秒`));
    else if (key !== 'prompt')
      assert.ok(prompt.includes(`${JSON.stringify(key)}:${JSON.stringify(value)}`));
  }
  assert.ok(!prompt.includes(settings.key));
});

test('提取带思考段、说明和代码围栏的 JSON，将每小节按原顺序拼接为一维乐谱', () => {
  const text = `<THINK>草稿\n{"melody":[]}</THINK>\n乐谱\n\`\`\`json\n${answer}\n\`\`\`\n完成`;
  assert.deepEqual(parseScore(text), score);
  assert.deepEqual(parseScore(JSON.stringify(score)), score);
});

test('拒绝超长、截断、歧义对象、缺字段及参差不齐的回答', () => {
  for (const text of [undefined, 123, ' '.repeat(24001) + answer]) {
    assert.throws(() => parseScore(text), /为空或过长/);
  }
  for (const text of ['', answer.slice(0, -1), `${answer}\n${answer}`]) {
    assert.throws(() => parseScore(text), /JSON/);
  }
  for (const obj of [{}, { melody: [] }, { chords: [], melody: '不是数组' }]) {
    assert.throws(() => parseScore(JSON.stringify(obj)), /缺少旋律或和弦/);
  }
  for (const bar of [0, bars[0].slice(1), [...bars[0], 1]]) {
    const text = JSON.stringify({ ...score, melody: [...bars.slice(1), bar] });
    assert.throws(() => parseScore(text), /8 格/);
  }
});

test('请求使用独立鉴权头，禁用重定向、Cookie 和来源信息，返回可用乐谱', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', success);
  const { signal } = new AbortController();
  assert.deepEqual(await composeAI(settings, request, signal), score);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://music.example/v1/chat/completions');
  assert.equal(init.method, 'POST');
  assert.equal(init.signal, signal);
  assert.equal(init.redirect, 'error');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.referrerPolicy, 'no-referrer');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${settings.key}`);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(init.body), {
    model: settings.model,
    messages: [{ role: 'user', content: instruction(request) }],
    stream: false,
  });
  assert.ok(!init.body.includes(settings.key));
});

test('不带密钥时省略 Authorization 请求头', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', success);
  await composeAI(
    { ...settings, base: 'http://localhost:8080', key: '' },
    request,
    new AbortController().signal,
  );
  const [, init] = fetch.mock.calls[0].arguments;
  assert.equal(new Headers(init.headers).has('authorization'), false);
});

test('鉴权失败、限流和服务器故障有不同提示，不回显服务端原文', async (t) => {
  for (const [status, hint] of [
    [401, /密钥/],
    [403, /权限/],
    [429, /请求受限/],
    [503, /503/],
  ]) {
    const fetch = t.mock.method(globalThis, 'fetch', () => new Response(settings.key, { status }));
    await assert.rejects(composeAI(settings, request, new AbortController().signal), (err) => {
      assert.match(err.message, hint);
      assert.ok(!err.message.includes(settings.key));
      return true;
    });
    fetch.mock.restore();
  }
});

test('成功状态下的无效响应不会被误当成乐谱', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => new Response('<html>无返回数据</html>'));
  await assert.rejects(composeAI(settings, request, new AbortController().signal), /乐谱/);
  fetch.mock.mockImplementation(() => Response.json({ choices: [] }));
  await assert.rejects(composeAI(settings, request, new AbortController().signal), /乐谱/);
});

test('网络异常给出连接提示，已取消的请求保留原始异常', async (t) => {
  const controller = new AbortController();
  const error = new Error('network unavailable');
  t.mock.method(globalThis, 'fetch', async () => {
    throw error;
  });
  await assert.rejects(composeAI(settings, request, controller.signal), /无法连接模型/);
  controller.abort(error);
  await assert.rejects(composeAI(settings, request, controller.signal), (err) => err === error);
});
