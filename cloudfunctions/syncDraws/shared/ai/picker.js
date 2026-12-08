/**
 * AI 选号（ai_picker@1.0.0）：让模型**直接给出号码**，而不是给权重。
 *
 * 为什么改（docs/decisions.md D41）：
 *   - 旧方案（ai_advisor）让模型输出和值/奇偶/冷号等权重，再由本地代码在约束内采样，
 *     结果和"分析选号"高度同质，用户认为看不出模型自己的判断；
 *   - 新方案把选号权交给模型：允许连号、等差、同尾、上期重号、全大/全小，
 *     代码只校验"范围 / 个数 / 是否重复"，不合法就整注丢弃，绝不补号。
 *
 * 仍然守住的两条：
 *   1. 不许宣称能提高中奖概率，不许编造统计数字；
 *   2. 只输出 JSON，号码原文随批次入库，开奖后可复盘。
 */

const { GAME, GAME_META } = require('../constants/games');
const { normalizeAiTickets, CODE: TICKET_CODE } = require('../domain/ai-tickets');

const PICKER_PROMPT_VERSION = 'ai_picker@1.0.0';

function schemaFor(game, count) {
  if (game === GAME.KL8) {
    return `{
  "strategy": "不超过 20 字的策略名，例如「分区轮转」「遗漏优先」",
  "rationale": "不超过 200 字的中文说明：你依据了什么、怎么取舍，并声明这是偏好不是预测",
  "tickets": [
    { "numbers": [10 个 1–80 的整数，升序、互不重复] }
  ]
}`;
  }
  return `{
  "strategy": "不超过 20 字的策略名，例如「冷热混合」「形态分散」",
  "rationale": "不超过 200 字的中文说明：你依据了什么、怎么取舍，并声明这是偏好不是预测",
  "tickets": [
    { "numbers": [6 个 1–33 的整数，升序、互不重复], "blue": 1–16 的整数 }
  ]
}`;
}

/**
 * @param {string} briefText 统计摘要（shared/domain/brief.js）
 * @param {{game:'ssq'|'kl8', count:number}} options
 */
function buildPickerMessages(briefText, options = {}) {
  const game = options.game === GAME.KL8 ? GAME.KL8 : GAME.SSQ;
  const meta = GAME_META[game];
  const count = Math.min(Math.max(Number(options.count) || 3, 1), 5);
  const need = game === GAME.SSQ ? meta.redCount : meta.count;
  const min = game === GAME.SSQ ? meta.redMin : meta.min;
  const max = game === GAME.SSQ ? meta.redMax : meta.max;

  const system = `你是「竞彩助手」的选号顾问，服务一位成年个人用户，用于他自己的号码记录与复盘。彩种：${meta.name}，一注 ${need} 个号（${min}–${max}）${
    game === GAME.SSQ ? '，另有 1 个蓝球（1–16）' : ''
  }。

你的任务：读用户给的历史统计摘要，用**你自己的一套策略**直接给出 ${count} 注号码。

关于策略：
1. 你可以参考公开的彩票研究（频次、遗漏、和值/奇偶/分区分布、连号与重号现象、冷热搭配等），也可以按你自己的判断组织号码。
2. 号码**不受任何结构约束**：允许连号、允许等差、允许同尾、允许包含上一期开出的号码、允许全大或全小、允许和值偏极端。不要为了"看起来均衡"而修改你的选择。
3. ${count} 注之间不要完全相同；可以共用部分号码，但每注应体现你的策略。
4. 每期开奖是独立随机事件，任何方法都不能提高中奖概率。你可以有偏好，但不得声称"必出""该开了""回补""命中率更高"，也不得编造摘要里没有的统计数字。
5. 只使用用户消息里给出的统计事实；摘要没说的，就不要当成事实写。

输出要求：
1. 只输出**一个 JSON 对象**，不要 markdown 代码块、不要前后解释、不要注释。
2. tickets 必须正好 ${count} 注；每注 numbers 必须正好 ${need} 个互不重复的整数，升序排列${
    game === GAME.SSQ ? '，并带一个 1–16 的 blue' : ''
  }。
3. strategy 用一句短标签概括你的思路；rationale 说清依据与取舍，并明确"这是偏好推测，不是预测"。

JSON schema：
${schemaFor(game, count)}`;

  return [
    { role: 'system', content: system },
    {
      role: 'user',
      content: `${briefText}\n\n请按 schema 输出 JSON：${count} 注号码，不要解释。`,
    },
  ];
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function tryParse(text) {
  if (!text) return null;
  try {
    return asObject(JSON.parse(text));
  } catch (err) {
    return null;
  }
}

/** 去掉 ```json 围栏、BOM、零宽字符 */
function cleanText(text) {
  return String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/```[a-zA-Z]*/g, '')
    .replace(/```/g, '')
    .trim();
}

/**
 * 从任意文本里扫出所有"配平"的 JSON 对象。
 * 不用"第一个 { 到最后一个 }"：模型常在 JSON 前后夹带示例或解释。
 */
function scanObjects(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < text.length; j += 1) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/** 去掉对象/数组结尾多余的逗号（模型常见手误） */
function dropTrailingCommas(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ',') {
      let k = i + 1;
      while (k < text.length && /\s/.test(text[k])) k += 1;
      if (text[k] === '}' || text[k] === ']') continue;
    }
    out += c;
  }
  return out;
}

/**
 * 修复被截断的 JSON：从后往前在每个"，{，["处切开，补齐未闭合的括号再试。
 * 只用于"输出被 max_tokens 截断"这种场景，截掉的部分通常是 rationale 尾部。
 */
function repairTruncated(text) {
  const cuts = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === ',' || c === '{' || c === '[') cuts.push(i);
  }

  for (let idx = cuts.length - 1, tries = 0; idx >= 0 && tries < 40; idx -= 1, tries += 1) {
    const prefix = text.slice(0, cuts[idx]);
    const stack = [];
    let str = false;
    let escape = false;
    for (let i = 0; i < prefix.length; i += 1) {
      const c = prefix[i];
      if (str) {
        if (escape) escape = false;
        else if (c === '\\') escape = true;
        else if (c === '"') str = false;
        continue;
      }
      if (c === '"') str = true;
      else if (c === '{') stack.push('}');
      else if (c === '[') stack.push(']');
      else if (c === '}' || c === ']') stack.pop();
    }
    if (str) continue;
    const closed = prefix + stack.reverse().join('');
    const parsed = tryParse(closed);
    if (parsed) return parsed;
  }
  return null;
}

function extractJson(text) {
  const cleaned = cleanText(text);
  if (!cleaned) return null;

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const candidates = scanObjects(cleaned);
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(candidates[i]) || tryParse(dropTrailingCommas(candidates[i]));
    if (parsed) return parsed;
  }

  const loose = tryParse(dropTrailingCommas(cleaned));
  if (loose) return loose;

  return repairTruncated(candidates.length ? candidates[candidates.length - 1] : cleaned);
}

/**
 * 解析模型的选号结果。
 * @param {string} text
 * @param {{game:'ssq'|'kl8', count:number}} options
 */
function parseTickets(text, options = {}) {
  const game = options.game === GAME.KL8 ? GAME.KL8 : GAME.SSQ;
  const count = Math.min(Math.max(Number(options.count) || 3, 1), 5);
  const source = String(text || '');
  const json = extractJson(source);

  if (!json) {
    const empty = !cleanText(source);
    return {
      ok: false,
      code: empty ? 'EMPTY_PICK' : 'BAD_PICK',
      message: empty
        ? 'AI 这次没有返回内容（可能被思考过程占满，或输出被截断）'
        : 'AI 返回的不是合法 JSON，这次没有生成号码',
      rawSnippet: source.replace(/\s+/g, ' ').slice(0, 240),
      warnings: [],
    };
  }

  const normalized = normalizeAiTickets(game, json.tickets);
  const warnings = normalized.warnings.slice();

  if (!normalized.ok) {
    return {
      ok: false,
      code: normalized.code === TICKET_CODE.EMPTY ? 'BAD_TICKETS' : 'INCOMPLETE_TICKETS',
      message: `AI 返回的号码全部不合法：${warnings[0] || '格式不符合要求'}`,
      rawSnippet: source.replace(/\s+/g, ' ').slice(0, 240),
      warnings,
    };
  }
  if (normalized.tickets.length < count) {
    return {
      ok: false,
      code: 'INCOMPLETE_TICKETS',
      message: `AI 只给出 ${normalized.tickets.length} 注有效号码（要求 ${count} 注）：${
        warnings[0] || '格式不符合要求'
      }`,
      rawSnippet: source.replace(/\s+/g, ' ').slice(0, 240),
      warnings,
    };
  }

  let strategy = String(json.strategy || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (strategy.length > 40) strategy = `${strategy.slice(0, 40)}…`;

  let rationale = String(json.rationale || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (rationale.length > 260) rationale = `${rationale.slice(0, 260)}…`;
  if (!rationale) rationale = '（模型没有给出理由，只给了号码）';

  return {
    ok: true,
    // 交回给 candidates 的原始形态：numbers 是数组，蓝球单列
    tickets: normalized.tickets.slice(0, count).map((t) => ({
      numbers: game === GAME.SSQ ? t.numbers.red : t.numbers.kl8,
      blue: t.numbers.blue,
    })),
    strategy,
    rationale,
    warnings,
    dropped: normalized.dropped,
    promptVersion: PICKER_PROMPT_VERSION,
  };
}

module.exports = {
  PICKER_PROMPT_VERSION,
  buildPickerMessages,
  parseTickets,
  extractJson,
};
