/**
 * AI 选号（ai_picker）：解析、合法校验、费用估算、摘要压缩、密钥不外泄。
 * 全部离线，用假 fetch 驱动。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseTickets, buildPickerMessages, PICKER_PROMPT_VERSION } = require('../shared/ai/picker');
const { costOf, estimateBeforeCall, formatCny, priceOf } = require('../shared/ai/pricing');
const { buildBrief, briefToText } = require('../shared/domain/brief');
const { createAi, maskKey, redact, KEY_STORAGE, DEFAULT_MODEL } = require('../web/js/ai');

function ssqTickets(n, start = 1) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const base = start + i * 6;
    out.push({ numbers: Array.from({ length: 6 }, (_, k) => base + k), blue: (i % 16) + 1 });
  }
  return out;
}

/* ---------------- 解析与合法性 ---------------- */

test('AI 选号：容忍 ```json 包裹与前后废话', () => {
  const payload = { strategy: '冷热混合', rationale: '依据和值分位', tickets: ssqTickets(3) };
  const text = `好的，这是号码：\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``;
  const r = parseTickets(text, { game: 'ssq', count: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.strategy, '冷热混合');
  assert.equal(r.tickets.length, 3);
  assert.deepEqual(r.tickets[0].numbers, [1, 2, 3, 4, 5, 6]);
  assert.equal(r.tickets[0].blue, 1);
  assert.equal(r.promptVersion, PICKER_PROMPT_VERSION);
});

test('AI 选号：连号、等差、全大都能通过——号码不受结构约束', () => {
  const tickets = [
    { numbers: [1, 2, 3, 4, 5, 6], blue: 1 }, // 六连号
    { numbers: [2, 4, 6, 8, 10, 12], blue: 2 }, // 等差
    { numbers: [28, 29, 30, 31, 32, 33], blue: 3 }, // 全大 + 连号
  ];
  const r = parseTickets(JSON.stringify({ tickets, rationale: '按自己的策略' }), {
    game: 'ssq',
    count: 3,
  });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.tickets.length, 3);
  assert.deepEqual(r.tickets[2].numbers, [28, 29, 30, 31, 32, 33]);
});

test('AI 选号：越界/缺号/重复的注整注丢弃，不补号', () => {
  const tickets = [
    { numbers: [0, 2, 3, 4, 5, 6], blue: 1 }, // 0 越界
    { numbers: [1, 2, 3, 4, 5], blue: 1 }, // 只有 5 个
    { numbers: [1, 1, 2, 3, 4, 5], blue: 1 }, // 重复
    { numbers: [7, 8, 9, 10, 11, 12] }, // 缺蓝球
    { numbers: [13, 14, 15, 16, 17, 18], blue: 7 }, // 唯一合法
  ];
  const r = parseTickets(JSON.stringify({ tickets }), { game: 'ssq', count: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.tickets.length, 1);
  assert.deepEqual(r.tickets[0].numbers, [13, 14, 15, 16, 17, 18]);
  assert.equal(r.dropped, 4);
  assert.ok(r.warnings.length >= 4, '每条丢弃都要留原因');
});

test('AI 选号：注数不够时明确失败，不返回半批', () => {
  const r = parseTickets(JSON.stringify({ tickets: ssqTickets(2) }), { game: 'ssq', count: 3 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'INCOMPLETE_TICKETS');
  assert.match(r.message, /只给出 2 注/);
});

test('AI 选号：完全相同的注去重', () => {
  const one = ssqTickets(1)[0];
  const r = parseTickets(JSON.stringify({ tickets: [one, one] }), { game: 'ssq', count: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'INCOMPLETE_TICKETS');
  assert.match(r.warnings[0], /完全相同/);
});

test('AI 选号：不是 JSON 时明确失败，不返回半成品', () => {
  const empty = parseTickets('', { game: 'ssq', count: 3 });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'EMPTY_PICK', '空输出要单独区分，便于提示"被思考吃掉了"');

  for (const text of ['我觉得这期会出 03 09 16', '{坏掉的 json}']) {
    const r = parseTickets(text, { game: 'ssq', count: 3 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BAD_PICK');
    assert.ok(r.rawSnippet, '要带原文片段，否则用户没法判断哪里错了');
  }
});

test('AI 选号：快乐8 是 1–80 选 10 个，没有蓝球', () => {
  const ok = parseTickets(
    JSON.stringify({ tickets: [{ numbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 80] }] }),
    { game: 'kl8', count: 1 }
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.tickets[0].numbers.length, 10);

  const bad = parseTickets(JSON.stringify({ tickets: [{ numbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 81] }] }), {
    game: 'kl8',
    count: 1,
  });
  assert.equal(bad.ok, false);
});

test('AI 选号提示词：允许连号等差、只许输出 JSON、不许宣称提高概率', () => {
  const [system, user] = buildPickerMessages('统计样本：3000 期', { game: 'ssq', count: 3 });
  assert.match(system.content, /不受任何结构约束/);
  assert.match(system.content, /允许连号、允许等差/);
  assert.match(system.content, /只输出\*\*一个 JSON 对象\*\*/);
  assert.match(system.content, /不能提高中奖概率/);
  assert.match(system.content, /正好 3 注/);
  assert.match(user.content, /3000 期/);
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

/* ---------------- 端到端：模型直接给号码 ---------------- */

function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

function contentOf(tickets, extra = {}) {
  return JSON.stringify({
    strategy: '冷热混合',
    rationale: '按遗漏与分区分布混合。这是偏好推测，不是预测。',
    tickets,
    ...extra,
  });
}

test('AI 选号：请求不带工具、关思考、开 JSON 模式，返回号码与费用', async () => {
  const calls = [];
  const content = contentOf(ssqTickets(3));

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

  const out = await ai.pick({ briefText: '统计样本：3000 期\n和值：中位 100', game: 'ssq', count: 3 });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.tickets.length, 3);
  assert.equal(out.strategy, '冷热混合');
  assert.match(out.rationale, /偏好推测/);
  assert.ok(out.cost.cny > 0);
  assert.match(out.costText, /^¥/);

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.tools, undefined, '选号不该带工具定义');
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.temperature, 0.9);
  assert.ok(body.max_tokens >= 1200, '要给号码 JSON 留足空间');
  assert.deepEqual(body.response_format, { type: 'json_object' }, '必须开 JSON 模式');
  assert.deepEqual(body.thinking, { type: 'disabled' }, '必须关思考模式，否则号码会被挤掉');
  assert.match(body.messages[0].content, /选号顾问/);
});

test('AI 选号：模型返回垃圾时不落库，返回可读错误', async () => {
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
  const out = await ai.pick({ briefText: '样本 3000 期', game: 'ssq', count: 3 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'BAD_PICK');
});

test('AI 选号：首次输出为空时自动重试一次并成功', async () => {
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
              usage: { prompt_tokens: 900, completion_tokens: 1400 },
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
            choices: [{ message: { content: contentOf(ssqTickets(3)) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1200, completion_tokens: 260 },
          };
        },
        async text() {
          return '';
        },
      };
    },
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');

  const out = await ai.pick({ briefText: '统计样本：3000 期', game: 'ssq', count: 3 });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.retried, true, '必须标记已重试，便于用户知道发生了什么');
  assert.equal(n, 2);
  assert.ok(bodies[1].max_tokens > bodies[0].max_tokens, '重试要加大预算');
});

test('AI 选号：模型/中转不支持 thinking 或 response_format 时，去掉这两个参数重试', async () => {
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
            choices: [{ message: { content: contentOf(ssqTickets(3)) } }],
            usage: { prompt_tokens: 900, completion_tokens: 200 },
          };
        },
        async text() {
          return '';
        },
      };
    },
  });
  ai.setKey('sk-test-0123456789abcdef0123456789');

  const out = await ai.pick({ briefText: '统计样本：100 期', game: 'ssq', count: 3 });
  assert.equal(out.ok, true, out.message);
  assert.ok(bodies[0].thinking, '第一次应带 thinking 参数');
  assert.equal(bodies[1].thinking, undefined, '400 后应去掉 thinking');
  assert.equal(bodies[1].response_format, undefined, '400 后应去掉 response_format');
});

test('AI 选号：两次都失败时，返回原因与原始片段（含 finish_reason）', async () => {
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

  const out = await ai.pick({ briefText: '统计样本：3000 期', game: 'ssq', count: 3 });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'BAD_PICK');
  assert.equal(out.retried, true);
  assert.match(out.message, /不是合法 JSON/);
  assert.match(out.rawSnippet, /和值会偏大/, '要能直接看到模型到底回了什么');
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
