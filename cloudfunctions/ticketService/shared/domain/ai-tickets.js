/**
 * AI 直接给出的号码：只做"合法性"校验，不做任何结构筛选。
 *
 * 与 analyzed（本地拥挤度优化）的区别（见 docs/decisions.md D41）：
 *   - analyzed：号码由本地代码采样，受和值/奇偶/连号等条件约束；
 *   - ai：号码由模型给出，允许连号、等差、同尾、上期重号、全大/全小，
 *         代码只检查"是否在这个彩种的号码范围内、个数对不对、有没有重复"。
 *
 * 这里不判奖、不算钱、不评价"好不好"，只把模型输出变成可以入库的结构。
 * 任何越界/缺号/重复的注一律整注丢弃并留下原因，绝不"帮忙补号"。
 */

const { GAME, GAME_META } = require('../constants/games');

const CODE = {
  OK: 'OK',
  EMPTY: 'AI_TICKETS_EMPTY',
  NOT_ENOUGH: 'AI_TICKETS_NOT_ENOUGH',
};

function limitsOf(game) {
  const meta = GAME_META[game];
  if (game === GAME.SSQ) {
    return {
      min: meta.redMin,
      max: meta.redMax,
      need: meta.redCount,
      blueMin: meta.blueMin,
      blueMax: meta.blueMax,
    };
  }
  return { min: meta.min, max: meta.max, need: meta.count, blueMin: null, blueMax: null };
}

function keyOf(game, numbers) {
  const main = game === GAME.SSQ ? numbers.red : numbers.kl8;
  const tail = game === GAME.SSQ ? `|${numbers.blue}` : '';
  return `${main.join(',')}${tail}`;
}

/**
 * @param {'ssq'|'kl8'} game
 * @param {Array} raw 模型给的 tickets，元素可以是 {numbers, blue} 或纯数组
 * @returns {{ok:boolean, code:string, tickets:Array, warnings:string[], dropped:number}}
 */
function normalizeAiTickets(game, raw) {
  const limits = limitsOf(game);
  const warnings = [];
  const tickets = [];
  const seen = new Set();

  if (!Array.isArray(raw) || !raw.length) {
    return { ok: false, code: CODE.EMPTY, tickets: [], warnings: ['AI 没有返回任何号码'], dropped: 0 };
  }

  raw.forEach((item, index) => {
    const label = `第 ${index + 1} 注`;
    const rawNumbers = Array.isArray(item) ? item : item && Array.isArray(item.numbers) ? item.numbers : null;
    if (!rawNumbers) {
      warnings.push(`${label}没有 numbers 字段，已丢弃`);
      return;
    }

    const numbers = [];
    let bad = null;
    for (const value of rawNumbers) {
      const n = Number(value);
      if (!Number.isInteger(n) || n < limits.min || n > limits.max) {
        bad = `${label}含越界号码 ${value}（应为 ${limits.min}–${limits.max} 的整数），已丢弃`;
        break;
      }
      if (numbers.includes(n)) {
        bad = `${label}号码重复（${n}），已丢弃`;
        break;
      }
      numbers.push(n);
    }
    if (bad) {
      warnings.push(bad);
      return;
    }
    if (numbers.length !== limits.need) {
      warnings.push(`${label}有 ${numbers.length} 个号，需要 ${limits.need} 个，已丢弃`);
      return;
    }

    numbers.sort((a, b) => a - b);

    let blue = null;
    if (game === GAME.SSQ) {
      blue = Number(item && item.blue);
      if (!Number.isInteger(blue) || blue < limits.blueMin || blue > limits.blueMax) {
        warnings.push(`${label}蓝球缺失或越界（应为 ${limits.blueMin}–${limits.blueMax}），已丢弃`);
        return;
      }
    }

    const numbersObj = {
      red: game === GAME.SSQ ? numbers : [],
      blue,
      kl8: game === GAME.KL8 ? numbers : [],
    };
    const key = keyOf(game, numbersObj);
    if (seen.has(key)) {
      warnings.push(`${label}与前面某一注完全相同，已去重`);
      return;
    }
    seen.add(key);
    tickets.push({ index: tickets.length, numbers: numbersObj, key });
  });

  const dropped = raw.length - tickets.length;
  if (!tickets.length) {
    return { ok: false, code: CODE.EMPTY, tickets: [], warnings, dropped };
  }
  return { ok: true, code: CODE.OK, tickets, warnings, dropped };
}

module.exports = { CODE, normalizeAiTickets, keyOf };
