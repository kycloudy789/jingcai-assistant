/**
 * AI 选号顾问：让模型**决定筛选权重**，不让它直接吐号码。
 *
 * 为什么这样分工（这是本项目的红线，不随模型能力变化）：
 *   - 模型直接给号码不可复现：同一句话问两次，结果不同，开奖后无法复盘；
 *   - 模型会编造"冷热回补"之类不存在的规律，一旦写进号码里就成了伪预测；
 *   - 但模型确实擅长"把一堆统计事实读成一个判断"——所以让它输出
 *     `{和值区间, 奇偶区间, 必含/排除号, 冷号个数, 理由}`，
 *     再由确定性代码按这些权重生成，种子与参数全入库，可重放。
 */

const { GAME, GAME_META } = require('../constants/games');

const ADVISOR_PROMPT_VERSION = 'ai_advisor@1.0.0';
const ALLOWED_WINDOWS = [30, 50, 100, 200, 300, 1000, 3000];

const SCHEMA = `{
  "window": 30 | 50 | 100 | 200 | 300 | 1000 | 3000,
  "includeCold": 0 | 1 | 2,
  "avoidPatterns": true | false,
  "avoidRepeat": true | false,
  "sumRange": [整数, 整数],
  "oddRange": [整数, 整数],
  "include": [整数, ...],
  "exclude": [整数, ...],
  "maxCrowdIndex": 60-100 的整数,
  "rationale": "不超过 160 字的中文说明"
}`;

const SYSTEM_PROMPT = `你是一个彩票号码"筛选权重"顾问。你面对的彩种是双色球或快乐8选十，每期独立随机，历史不影响未来。

你的任务：读用户给的历史统计摘要，输出一组筛选权重，交给程序去生成号码。你**不输出任何号码组合**。

必须遵守：
1. 不得声称能提高中奖概率，不得使用"必出""回补""该开了""命中率更高"这类说法。中奖概率与任何选号方式完全相同，这点不能含糊。
2. 只输出**一个 JSON 对象**，不要 markdown 代码块、不要前后解释、不要注释。字段必须来自下面的 schema，不得新增字段。
3. include / exclude 是"你判断值得包含 / 应当避开的号码"，最多 3 个 / 6 个。它们只是你的推测，不构成预测。
4. 只能引用用户消息里给出的统计数字，不得编造样本量、中奖率、投注人数。
5. rationale 要写清两件事：你依据了哪些统计事实；你为什么要这样设权重。不超过 160 字，并明确"这是偏好推测，不是预测"。
6. sumRange / oddRange 必须与给出的彩种匹配（双色球一注 6 个红球；快乐8 一注 10 个号，范围 1–80）。
7. 如果统计样本很小（少于 50 期），window 请选较小的值并在 rationale 里指出样本不足。

JSON schema：
${SCHEMA}`;

function buildAdvisorMessages(briefText) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: `${briefText}\n\n请按 schema 输出 JSON。记住：只输出 JSON，不要号码组合。`,
    },
  ];
}

function isInt(v) {
  return typeof v === 'number' && Number.isInteger(v);
}

/** 从模型回答里抠出第一个 JSON 对象（容忍 ```json 包裹或前后废话） */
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
 * 不用"第一个 { 到最后一个 }"：模型常在 JSON 前后夹带示例或解释，
 * 那种粗暴切片会拼出非法 JSON（这也是之前报"格式有问题"的原因之一）。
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
 * 只用于"模型输出被 max_tokens 截断"这种场景，截掉的部分通常是 rationale 尾部。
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
 * 把模型的输出夹到安全范围里。任何越界字段直接丢弃（回到默认），不做"猜你想表达"。
 * @param {string} text 模型回答
 * @param {{game:'ssq'|'kl8'}} options
 */
function parseAdvice(text, options = {}) {
  const game = options.game === GAME.KL8 ? GAME.KL8 : GAME.SSQ;
  const meta = GAME_META[game];
  const count = game === GAME.SSQ ? meta.redCount : meta.count;
  const lo = game === GAME.SSQ ? meta.redMin : meta.min;
  const hi = game === GAME.SSQ ? meta.redMax : meta.max;

  const source = String(text || '');
  const json = extractJson(source);
  if (!json) {
    const empty = !cleanText(source);
    return {
      ok: false,
      code: empty ? 'EMPTY_ADVICE' : 'BAD_ADVICE',
      message: empty
        ? 'AI 这次没有返回内容（可能被思考过程占满，或输出被截断）'
        : 'AI 返回的不是合法 JSON，这次没有生成号码',
      rawSnippet: source.replace(/\s+/g, ' ').slice(0, 240),
    };
  }

  const warnings = [];
  const advice = {};

  if (ALLOWED_WINDOWS.includes(Number(json.window))) advice.window = Number(json.window);
  else if (json.window !== undefined) warnings.push('window 不在允许值内，已忽略');

  if (json.includeCold !== undefined) {
    const n = Number(json.includeCold);
    if (isInt(n) && n >= 0 && n <= 2) advice.includeCold = n;
    else warnings.push('includeCold 越界，已忽略');
  }

  for (const key of ['avoidPatterns', 'avoidRepeat']) {
    if (json[key] !== undefined) {
      if (typeof json[key] === 'boolean') advice[key] = json[key];
      else warnings.push(`${key} 不是布尔值，已忽略`);
    }
  }

  if (json.maxCrowdIndex !== undefined) {
    const n = Number(json.maxCrowdIndex);
    if (isInt(n) && n >= 60 && n <= 100) advice.maxCrowdIndex = n;
    else warnings.push('maxCrowdIndex 越界，已忽略');
  }

  const pair = (value, name, minWidth, upper) => {
    if (value === undefined) return null;
    if (!Array.isArray(value) || value.length !== 2) {
      warnings.push(`${name} 不是长度为 2 的数组，已忽略`);
      return null;
    }
    const [a, b] = value.map(Number);
    if (!isInt(a) || !isInt(b) || a > b || a < 0 || b > upper || b - a < minWidth) {
      warnings.push(`${name} 区间不合理，已忽略`);
      return null;
    }
    return [a, b];
  };

  const sum = pair(json.sumRange, 'sumRange', 15, hi * count);
  if (sum) advice.sumRange = sum;
  const odd = pair(json.oddRange, 'oddRange', 1, count);
  if (odd) advice.oddRange = odd;

  const numbers = (value, name, maxLen) => {
    if (value === undefined) return null;
    if (!Array.isArray(value)) {
      warnings.push(`${name} 不是数组，已忽略`);
      return null;
    }
    const clean = [];
    for (const raw of value) {
      const n = Number(raw);
      if (!isInt(n) || n < lo || n > hi) continue;
      if (!clean.includes(n)) clean.push(n);
    }
    if (clean.length > maxLen) {
      warnings.push(`${name} 超过 ${maxLen} 个，已截断`);
    }
    return clean.slice(0, maxLen).sort((a, b) => a - b);
  };

  const include = numbers(json.include, 'include', 3);
  const exclude = numbers(json.exclude, 'exclude', 6);
  if (include && include.length) advice.include = include;
  if (exclude && exclude.length) {
    // include 与 exclude 冲突时，以 include 为准（它是模型明确"想要"的号）
    const keep = new Set(include || []);
    advice.exclude = exclude.filter((n) => !keep.has(n));
    if (!advice.exclude.length) delete advice.exclude;
  }

  let rationale = String(json.rationale || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (rationale.length > 200) rationale = `${rationale.slice(0, 200)}…`;
  if (!rationale) rationale = '（模型没有给出理由，只有权重）';

  return { ok: true, advice, rationale, warnings, promptVersion: ADVISOR_PROMPT_VERSION };
}

module.exports = {
  ADVISOR_PROMPT_VERSION,
  ALLOWED_WINDOWS,
  SYSTEM_PROMPT,
  SCHEMA,
  buildAdvisorMessages,
  parseAdvice,
  extractJson,
};
