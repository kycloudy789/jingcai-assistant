/**
 * AI 顾问：权重解析、费用估算、摘要压缩、密钥不外泄。
 * 全部离线，用假 fetch 驱动。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseAdvice, buildAdvisorMessages, ADVISOR_PROMPT_VERSION } = require('../shared/ai/advisor');
const { costOf, estimateBeforeCall, formatCny, priceOf } = require('../shared/ai/pricing');
const { buildBrief, briefToText } = require('../shared/domain/brief');
const { createAi, maskKey, redact, KEY_STORAGE, DEFAULT_MODEL } = require('../web/js/ai');

/* ---------------- 解析与夹取 ---------------- */

test('顾问输出：容忍 ```json 包裹与前后废话', () => {
  const text = '好的，这是权重：\n```json\n{"window":300,"includeCold":1,"sumRange":[80,120],"rationale":"依据和值分位"}\n```';
  const r = parseAdvice(text, { game: 'ssq' });
  assert.equal(r.ok, true);
  assert.equal(r.advice.window, 300);
  assert.equal(r.advice.includeCold, 1);
  assert.deepEqual(r.advice.sumRange, [80, 120]);
  assert.match(r.rationale, /依据和值/);
  assert.equal(r.promptVersion, ADVISOR_PROMPT_VERSION);
});

test('顾问输出：越界字段一律丢弃，不"猜你想表达"', () => {
  const r = parseAdvice(
    JSON.stringify({
      window: 77, // 不在允许值
      includeCold: 9, // 超过 2
      sumRange: [120, 80], // 反的
      oddRange: [1, 9], // 超过 6 个红球
      maxCrowdIndex: 10, // 低于 60
      include: [0, 34, 7], // 越界 + 合法
      exclude: [7, 8], // 7 与 include 冲突
      rationale: 'x'.repeat(300),
    }),
    { game: 'ssq' }
  );
  assert.equal(r.ok, true);
  assert.equal(r.advice.window, undefined);
  assert.equal(r.advice.includeCold, undefined);
  assert.equal(r.advice.sumRange, undefined);
  assert.equal(r.advice.oddRange, undefined);
  assert.equal(r.advice.maxCrowdIndex, undefined);
  assert.deepEqual(r.advice.include, [7], '越界号码被剔除');
  assert.deepEqual(r.advice.exclude, [8], '与 include 冲突的号被剔除');
  assert.ok(r.rationale.length <= 201);
  assert.ok(r.warnings.length >= 5);
});

test('顾问输出：不是 JSON 时明确失败，不返回半成品', () => {
  const empty = parseAdvice('', { game: 'ssq' });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'EMPTY_ADVICE', '空输出要单独区分，便于提示"被思考吃掉了"');

  for (const text of ['我觉得这期会出 03 09 16', '{坏掉的 json}']) {
    const r = parseAdvice(text, { game: 'ssq' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BAD_ADVICE');
    assert.ok(r.rawSnippet, '要带原文片段，否则用户没法判断哪里错了');
  }
});

test('顾问输出：能容忍围栏、前后废话、尾逗号、多个对象', () => {
  const withFence = parseAdvice('好的：\n```json\n{"window":300,"sumRange":[80,120]}\n```', { game: 'ssq' });
  assert.equal(withFence.ok, true);
  assert.equal(withFence.advice.window, 300);

  const withProse = parseAdvice('示例格式 {xxx} 说明。{"window":100,"sumRange":[75,115]}', { game: 'ssq' });
  assert.equal(withProse.ok, true, '前面有花括号的说明不该干扰解析');

  const trailingComma = parseAdvice('{"window":300,"sumRange":[80,120],}', { game: 'ssq' });
  assert.equal(trailingComma.ok, true);

  const twoObjects = parseAdvice('{"a":1} 然后 {"window":300,"sumRange":[80,120]}', { game: 'ssq' });
  assert.equal(twoObjects.ok, true);
  assert.equal(twoObjects.advice.window, 300);
});

test('顾问输出：被 max_tokens 截断时，抢救出前半段的权重', () => {
  const truncated =
    '{"window":300,"includeCold":1,"avoidPatterns":true,"sumRange":[80,120],"oddRange":[2,4],"include":[9],"rationale":"历史上和值集中在 80–120，所以';
  const r = parseAdvice(truncated, { game: 'ssq' });
  assert.equal(r.ok, true, '能救回字段就不该整批失败');
  assert.equal(r.advice.window, 300);
  assert.deepEqual(r.advice.sumRange, [80, 120]);
  assert.deepEqual(r.advice.include, [9]);
});

test('顾问输出：快乐8 的号码范围是 1–80，双色球是 1–33', () => {
  const kl = parseAdvice(JSON.stringify({ include: [70, 33, 81], exclude: [] }), { game: 'kl8' });
  assert.deepEqual(kl.advice.include, [33, 70], '81 越界被剔除');

  const ssq = parseAdvice(JSON.stringify({ include: [70, 33] }), { game: 'ssq' });
  assert.deepEqual(ssq.advice.include, [33], '70 越界被剔除');
});

test('顾问提示词：不许预测、只许输出 JSON、不许给号码组合', () => {
  const [system] = buildAdvisorMessages('样本 300 期');
  assert.match(system.content, /只输出\*\*一个 JSON 对象\*\*/);
  assert.match(system.content, /不输出任何号码组合/);
  assert.match(system.content, /不得声称能提高中奖概率/);
  assert.match(system.content, /不得编造样本量/);
});

/* ---------------- 费用 ---------------- */

test('费用：v4-flash 按 0.14 / 0.28 每百万 tokens 计', () => {
  const c = costOf('deepseek-v4-flash', { prompt_tokens: 2000, completion_tokens: 600 });
  // 2000/1e6*0.14 + 600/1e6*0.28 = 0.00028 + 0.000168
  assert.ok(Math.abs(c.usd - 0.000448) < 1e-9, `usd=${c.usd}`);
  assert.ok(Math.abs(c.cny - 0.000448 * 7.1) < 1e-6);
  assert.match(c.priceLabel, /v4-flash/);
});

test('费用：缓存命中比未命中便宜，按 token 加权', () => {
  const c = costOf('deepseek-v4-flash', {
    prompt_tokens: 1000,
    prompt_cache_hit_tokens: 800,
    prompt_cache_miss_tokens: 200,
    completion_tokens: 0,
  });
  const expect = (800 / 1e6) * 0.0028 + (200 / 1e6) * 0.14;
  assert.ok(Math.abs(c.usd - expect) < 1e-9);
});

test('费用：未知型号按 v4-flash 保守估算，且能给出调用前预估', () => {
  assert.match(priceOf('some-other-model').label, /未知型号/);
  const est = estimateBeforeCall('deepseek-v4-flash', 3200, 700);
  assert.ok(est.promptTokens >= 1900 && est.promptTokens <= 2100, `tokens=${est.promptTokens}`);
  assert.ok(est.cny > 0 && est.cny < 0.01, '一次推荐应在 1 分钱以内');
});

test('金额格式：不足 1 分也保留有效数字，不显示成 ¥0.00', () => {
  assert.equal(formatCny(0.0038), '¥0.0038');
  assert.equal(formatCny(0.0234), '¥0.023');
  assert.equal(formatCny(1.234), '¥1.23');
});

/* ---------------- 统计摘要 ---------------- */

function makeSsqDraws(n, seed = 7) {
  const out = [];
  let s = seed;
  for (let i = 0; i < n; i += 1) {
    const red = new Set();
    while (red.size < 6) {
      s = (s * 1103515245 + 12345) % 2147483648;
      red.add((s % 33) + 1);
    }
    out.push({
      game: 'ssq',
      issue: String(2026000 + n - i),
      drawDate: `2026-01-01`,
      numbers: { red: [...red].sort((a, b) => a - b), blue: (i % 16) + 1, kl8: [] },
    });
  }
  return out;
}

test('摘要：双色球和值用历史分位，且只带最近 8 期号码', () => {
  const brief = buildBrief('ssq', makeSsqDraws(120), { window: 0 });
  assert.equal(brief.ok, true);
  assert.equal(brief.windowUsed, 120);
  assert.equal(brief.sum.source, 'history');
  assert.ok(brief.sum.p10 < brief.sum.p50 && brief.sum.p50 < brief.sum.p90);
  assert.equal(brief.recent.length, 8);
  assert.match(brief.recent[0].text, /^\d{2} \d{2} \d{2} \d{2} \d{2} \d{2} \+ \d{2}$/);
});

test('摘要：快乐8 和值用"10 个号"的理论分布，不是 20 个号的和', () => {
  const draws = makeSsqDraws(60).map((d) => ({
    ...d,
    numbers: { red: [], blue: null, kl8: Array.from({ length: 20 }, (_, i) => i + 1) },
  }));
  const brief = buildBrief('kl8', draws, { window: 0 });
  assert.equal(brief.sum.source, 'theory');
  // 10 个号的中位数应在 400 上下，而不是 20 个号的 810
  assert.ok(brief.sum.p50 > 350 && brief.sum.p50 < 450, `p50=${brief.sum.p50}`);
});

test('摘要：文本足够紧凑（一次推荐不应把几千期号码发出去）', () => {
  const text = briefToText(buildBrief('ssq', makeSsqDraws(500), { window: 0 }));
  assert.ok(text.length < 2200, `长度 ${text.length} 太长了`);
  assert.match(text, /统计样本：500 期/);
  assert.match(text, /和值/);
});

test('摘要：没有开奖数据时明确报错，不编造', () => {
  const r = buildBrief('ssq', [], {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_DRAWS');
});

/* ---------------- 端到端：模型只拿权重 ---------------- */

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

test('推荐：请求不带工具、按顾问提示词发问，返回权重与费用', async () => {
  const calls = [];
  const content = JSON.stringify({
    window: 300,
    includeCold: 1,
    sumRange: [80, 120],
    oddRange: [2, 4],
    include: [7],
    exclude: [1],
    rationale: '和值集中在 80–120，且 1 号近期出现偏多，建议避开。这是偏好推测，不是预测。',
  });

  const ai = createAi({
    storage: fakeStorage(),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2400, completion_tokens: 320 },
          };
        },
        async text() {
          return '';
        },
      };
    },
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');

  const out = await ai.recommend({ briefText: '统计样本：300 期\n和值：中位 100', game: 'ssq' });
  assert.equal(out.ok, true);
  assert.equal(out.advice.window, 300);
  assert.deepEqual(out.advice.include, [7]);
  assert.match(out.rationale, /偏好推测/);
  assert.ok(out.cost.cny > 0);
  assert.match(out.costText, /^¥/);

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.tools, undefined, '推荐不该带工具定义');
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.temperature, 0.3);
  assert.ok(body.max_tokens >= 1200, '要给非思考输出留足空间');
  assert.deepEqual(body.response_format, { type: 'json_object' }, '必须开 JSON 模式');
  assert.deepEqual(body.thinking, { type: 'disabled' }, '必须关思考模式，否则 JSON 会被挤掉');
  const system = body.messages[0];
  assert.equal(system.role, 'system');
  assert.match(system.content, /顾问/);
});

test('推荐：模型返回垃圾时不落库，返回可读错误', async () => {
  const ai = createAi({
    storage: fakeStorage(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { content: '我觉得会出 07 12 19' } }], usage: {} };
      },
      async text() {
        return '';
      },
    }),
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');
  const out = await ai.recommend({ briefText: '样本 300 期', game: 'ssq' });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'BAD_ADVICE');
});

/* ---------------- 密钥保护 ---------------- */

test('密钥：显式"不记住"时只存内存，关页面即失效', () => {
  const storage = fakeStorage();
  const ai = createAi({ storage, fetchImpl: async () => ({}) });
  ai.setKey('sk-test-0123456789abcdef0123456789', { remember: false });
  assert.equal(storage.getItem(KEY_STORAGE), null, '不记住就不该落盘');
  assert.equal(ai.keyMode(), 'session');
  assert.equal(ai.hasKey(), true);
});

test('密钥：显式"记住"才落盘，且界面只拿得到掩码', () => {
  const storage = fakeStorage();
  const ai = createAi({ storage, fetchImpl: async () => ({}) });
  ai.setKey('sk-test-0123456789abcdef0123456789', { remember: true });
  assert.equal(ai.keyMode(), 'saved');
  assert.match(storage.getItem(KEY_STORAGE), /^sk-test/);

  const masked = ai.maskedKey();
  assert.ok(!masked.includes('0123456789abcdef'), '掩码里不能出现完整密钥');
  assert.match(masked, /^sk-••/);
});

test('密钥：清除后内存与本地都不留', () => {
  const storage = fakeStorage();
  const ai = createAi({ storage, fetchImpl: async () => ({}) });
  ai.setKey('sk-test-0123456789abcdef0123456789', { remember: true });
  ai.clearKey();
  assert.equal(ai.hasKey(), false);
  assert.equal(storage.getItem(KEY_STORAGE), null);
});

test('密钥：错误信息与日志里的 Key 会被脱敏', () => {
  assert.equal(redact('鉴权失败：sk-abc123456789xyz 无效'), '鉴权失败：sk-•••••• 无效');
  assert.equal(maskKey('short'), '••••••');
  assert.match(maskKey('sk-0123456789abcdef'), /^sk-••••••cdef$/);
});


test('推荐：首次输出为空时自动重试一次并成功（思考/截断的兜底）', async () => {
  const bodies = [];
  let n = 0;
  const ai = createAi({
    storage: fakeStorage(),
    fetchImpl: async (url, init) => {
      n += 1;
      bodies.push(JSON.parse(init.body));
      if (n === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{ message: { content: '' }, finish_reason: 'length' }],
              usage: { prompt_tokens: 900, completion_tokens: 1600 },
            };
          },
          async text() {
            return '';
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [
              {
                message: { content: '{"window":300,"sumRange":[80,120],"rationale":"重试成功，这是偏好推测"}' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 1200, completion_tokens: 120 },
          };
        },
        async text() {
          return '';
        },
      };
    },
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');

  const out = await ai.recommend({ briefText: '统计样本：300 期', game: 'ssq' });
  assert.equal(out.ok, true);
  assert.equal(out.retried, true, '必须标记已重试，便于用户知道发生了什么');
  assert.equal(n, 2);
  assert.ok(bodies[1].max_tokens > bodies[0].max_tokens, '重试要加大预算');
});

test('推荐：模型/中转不支持 thinking 或 response_format 时，去掉这两个参数重试', async () => {
  const bodies = [];
  let n = 0;
  const ai = createAi({
    storage: fakeStorage(),
    fetchImpl: async (url, init) => {
      n += 1;
      bodies.push(JSON.parse(init.body));
      if (n === 1) {
        return {
          ok: false,
          status: 400,
          async json() {
            return {};
          },
          async text() {
            return '{"error":{"message":"unknown parameter: thinking"}}';
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            choices: [{ message: { content: '{"window":100,"sumRange":[75,115],"rationale":"降级参数后成功"}' } }],
            usage: { prompt_tokens: 900, completion_tokens: 90 },
          };
        },
        async text() {
          return '';
        },
      };
    },
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');

  const out = await ai.recommend({ briefText: '统计样本：100 期', game: 'ssq' });
  assert.equal(out.ok, true);
  assert.equal(out.advice.window, 100);
  assert.ok(bodies[0].thinking, '第一次应带 thinking 参数');
  assert.equal(bodies[1].thinking, undefined, '400 后应去掉 thinking');
  assert.equal(bodies[1].response_format, undefined, '400 后应去掉 response_format');
});

test('推荐：两次都失败时，返回原因与原始片段（含 finish_reason）', async () => {
  const ai = createAi({
    storage: fakeStorage(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          choices: [{ message: { content: '分析如下：我觉得这期和值会偏大' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 900, completion_tokens: 60 },
        };
      },
      async text() {
        return '';
      },
    }),
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');

  const out = await ai.recommend({ briefText: '统计样本：300 期', game: 'ssq' });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'BAD_ADVICE');
  assert.equal(out.retried, true);
  assert.match(out.message, /不是合法 JSON/);
  assert.match(out.rawSnippet, /和值会偏大/, '要能直接看到模型到底回了什么');
});
