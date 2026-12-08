/**
 * Web 版 AI：浏览器直连 DeepSeek，Key 由用户自己在设置里填，只存本机。
 *
 * 复用关系（不复制任何判定逻辑）：
 *   - 提示词：shared/ai/prompt.js
 *   - 工具白名单与参数校验：shared/ai/tools.js
 *   - 工具执行器：shared/cloud/aiTools.js（通过 localdb 适配本地存储）
 *   - 调用编排：shared/ai/orchestrator.js
 *
 * 安全边界：Key 存在 localStorage，同源脚本与浏览器扩展理论上可读，
 * 因此界面必须明确告知，并提供「清除密钥」。绝不把 Key 写进任何提交里的文件。
 */

const { buildSystemPrompt, FINALIZE_INSTRUCTION, SYSTEM_PROMPT_VERSION } = require('../../shared/ai/prompt');
const { getToolSchemas } = require('../../shared/ai/tools');
const { runToolLoop } = require('../../shared/ai/orchestrator');
const { createExecutors } = require('../../shared/cloud/aiTools');
const { buildPickerMessages, parseTickets, PICKER_PROMPT_VERSION } = require('../../shared/ai/picker');
const { costOf, estimateBeforeCall, formatCny } = require('../../shared/ai/pricing');
const {
  ENDPOINT,
  MODELS_ENDPOINT,
  LIMITS,
  isAcceptableModel,
  buildRequestBody,
  parseCompletion,
  mapHttpError,
  validateUserMessage,
} = require('../../shared/ai/deepseek');
const { createLocalDb } = require('./localdb');

const KEY_STORAGE = 'jc:deepseek_key';

/** 只显示前后各几位，中间一律打码——界面上永远不出现完整 Key */
function maskKey(key) {
  const k = String(key || '');
  if (!k) return '';
  if (k.length <= 10) return '••••••';
  return `${k.slice(0, 3)}••••••${k.slice(-4)}`;
}

/** 任何要显示的错误文本都先过这一层，避免 Key 意外出现在界面里 */
function redact(text) {
  return String(text || '').replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-••••••');
}
const MODEL_STORAGE = 'jc:deepseek_model';
/** 官方文档当前的模型名是 deepseek-v4-flash / v4-pro；v4.1 如账号已开通可直接填 */
const DEFAULT_MODEL = 'deepseek-v4-flash';
const KNOWN_MODELS = ['deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-v4-pro'];

function createAi(options = {}) {
  const {
    store,
    getGate = null,
    saveBatch = null,
    fetchImpl = typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null,
    storage = typeof localStorage !== 'undefined' ? localStorage : null,
  } = options;

  function readRaw(key) {
    if (!storage) return '';
    try {
      return storage.getItem(key) || '';
    } catch (err) {
      return '';
    }
  }

  function writeRaw(key, value) {
    if (!storage) throw Object.assign(new Error('当前浏览器禁止本地存储，无法保存密钥'), { code: 'NO_STORAGE' });
    try {
      if (value === null) storage.removeItem(key);
      else storage.setItem(key, value);
    } catch (err) {
      throw Object.assign(new Error('写入本地存储失败（可能是隐私模式）'), { code: 'NO_STORAGE' });
    }
  }

  // 默认只存内存（关掉页面即失效），用户明确勾选"记住"才写 localStorage。
  let sessionKey = '';

  const getKey = () => (readRaw(KEY_STORAGE) || sessionKey).trim();
  const hasKey = () => getKey().length > 0;
  const keyMode = () => (readRaw(KEY_STORAGE).trim() ? 'saved' : sessionKey ? 'session' : 'none');
  const maskedKey = () => maskKey(getKey());

  /**
   * @param {string} raw
   * @param {{remember?: boolean}} [options] remember=false 时只在本次会话有效
   */
  function setKey(raw, options = {}) {
    const key = String(raw || '').trim();
    if (key.length < 20) {
      throw Object.assign(new Error('密钥看起来太短，请检查是否复制完整'), { code: 'BAD_KEY' });
    }
    if (/[ \t\r\n]/.test(key)) {
      throw Object.assign(new Error('密钥里包含空格或换行，请重新复制'), { code: 'BAD_KEY' });
    }
    if (options.remember === false) {
      sessionKey = key;
      writeRaw(KEY_STORAGE, null);
    } else {
      sessionKey = '';
      writeRaw(KEY_STORAGE, key);
    }
    return maskKey(key);
  }

  function clearKey() {
    sessionKey = '';
    writeRaw(KEY_STORAGE, null);
  }

  function getModel() {
    const saved = readRaw(MODEL_STORAGE);
    return isAcceptableModel(saved) ? saved : DEFAULT_MODEL;
  }

  function setModel(name) {
    writeRaw(MODEL_STORAGE, isAcceptableModel(name) ? name : DEFAULT_MODEL);
  }

  async function callModel(messages, tools, options = {}) {
    const key = getKey();
    if (!key) {
      throw Object.assign(new Error('还没有填写 DeepSeek 密钥'), { code: 'AI_NO_KEY' });
    }
    if (!fetchImpl) {
      throw Object.assign(new Error('当前环境不支持网络请求'), { code: 'AI_NO_FETCH' });
    }

    const body = buildRequestBody({
      model: getModel(),
      messages,
      tools,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      responseFormat: options.responseFormat,
      thinking: options.thinking,
    });
    let res;
    try {
      res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw Object.assign(new Error('网络请求失败（可能是网络或跨域限制）'), { code: 'AI_NETWORK' });
    }

    if (!res.ok) {
      let text = '';
      try {
        text = await res.text();
      } catch (err) {
        text = '';
      }
      const mapped = mapHttpError(res.status, text);
      throw Object.assign(new Error(redact(mapped.message)), { code: mapped.code });
    }

    let payload;
    try {
      payload = await res.json();
    } catch (err) {
      throw Object.assign(new Error('AI 返回不是合法 JSON'), { code: 'BAD_RESPONSE' });
    }

    const parsed = parseCompletion(payload);
    if (!parsed.ok) {
      throw Object.assign(new Error(parsed.message), { code: parsed.code });
    }
    return {
      content: parsed.content,
      reasoning: parsed.reasoning || '',
      toolCalls: parsed.toolCalls,
      usage: parsed.usage,
      finishReason: parsed.finishReason || null,
    };
  }

  /**
   * @param {{history?: Array, message: string}} input
   */
  async function chat(input) {
    const checked = validateUserMessage(input && input.message);
    if (!checked.ok) {
      throw Object.assign(new Error(checked.message), { code: 'BAD_MESSAGE' });
    }
    if (!hasKey()) {
      throw Object.assign(new Error('还没有填写 DeepSeek 密钥，请先在下方粘贴并保存'), { code: 'AI_NO_KEY' });
    }

    // 闸门状态每次都现读：用户刚在「选号」页关掉，下一步对话就必须拿不到生成工具
    let gate = null;
    try {
      gate = getGate ? await getGate() : null;
    } catch (err) {
      gate = null;
    }
    const futureNumbers = !!(gate && gate.aiFutureNumber);

    const history = Array.isArray(input.history) ? input.history.slice(-LIMITS.historyMessages) : [];
    const messages = [
      { role: 'system', content: buildSystemPrompt({ futureNumbers }) },
      ...history
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text)
        .map((m) => ({ role: m.role, content: m.text })),
      { role: 'user', content: checked.value },
    ];

    const executors = createExecutors({
      db: createLocalDb(store),
      openid: 'local',
      gate: { futureNumbers, complianceState: gate ? gate.complianceState : null },
      saveBatch,
    });
    const out = await runToolLoop({
      messages,
      toolSchemas: getToolSchemas({ futureNumbers }),
      callModel,
      executeTool: (name, args) => executors.execute(name, args),
      finalizeInstruction: FINALIZE_INSTRUCTION,
    });

    return {
      reply: (out.finalText || '').slice(0, 4000),
      toolCalls: out.toolCalls.map((t) => ({ name: t.name, ok: t.ok })),
      rounds: out.rounds,
      stoppedReason: out.stoppedReason,
      usage: out.usage || null,
      promptVersion: SYSTEM_PROMPT_VERSION,
    };
  }

  /** 拉取账号实际可用的模型列表（确认真实模型名，避免瞎猜） */
  async function listModels() {
    const key = getKey();
    if (!key) throw Object.assign(new Error('还没有填写 DeepSeek 密钥'), { code: 'AI_NO_KEY' });
    if (!fetchImpl) throw Object.assign(new Error('当前环境不支持网络请求'), { code: 'AI_NO_FETCH' });

    let res;
    try {
      res = await fetchImpl(MODELS_ENDPOINT, { method: 'GET', headers: { Authorization: `Bearer ${key}` } });
    } catch (err) {
      throw Object.assign(new Error('网络请求失败（可能是网络或跨域限制）'), { code: 'AI_NETWORK' });
    }
    if (!res.ok) {
      let text = '';
      try {
        text = await res.text();
      } catch (err) {
        text = '';
      }
      const mapped = mapHttpError(res.status, text);
      throw Object.assign(new Error(redact(mapped.message)), { code: mapped.code });
    }
    const payload = await res.json();
    const models = (payload && Array.isArray(payload.data) ? payload.data : [])
      .map((m) => m && m.id)
      .filter(Boolean);
    return { ok: true, models };
  }

  /**
   * 让模型按自己的策略直接给出号码（不套任何结构约束）。
   * @param {{briefText:string, game:'ssq'|'kl8', count:number}} input
   */
  async function pick(input) {
    if (!hasKey()) {
      throw Object.assign(new Error('还没有填写 DeepSeek 密钥，先去「AI」页填一个'), { code: 'AI_NO_KEY' });
    }
    const briefText = String((input && input.briefText) || '');
    if (!briefText) {
      throw Object.assign(new Error('缺少统计摘要，无法让 AI 分析'), { code: 'AI_NO_BRIEF' });
    }

    const game = input && input.game === 'kl8' ? 'kl8' : 'ssq';
    const count = Math.min(Math.max(Number(input && input.count) || 3, 1), 5);
    const messages = buildPickerMessages(briefText, { game, count });
    const baseOptions = {
      // 选号需要发散：同一份摘要每次给出不同号码是预期行为
      temperature: 0.9,
      maxTokens: 1400,
      // 官方 JSON 模式：保证返回合法 JSON（提示词里也要求了 JSON）
      responseFormat: { type: 'json_object' },
      // 思考模式默认开启，且与回答共用 max_tokens；不关会把号码 JSON 挤掉
      thinking: { type: 'disabled' },
    };

    // 有些模型名/中转不支持 thinking 或 response_format，会返回 400；去掉这两个再试
    const call = async (msgs, options) => {
      try {
        return await callModel(msgs, null, options);
      } catch (err) {
        const optional = options.responseFormat || options.thinking;
        if (err.code === 'AI_BAD_REQUEST' && optional) {
          return callModel(msgs, null, { ...options, responseFormat: null, thinking: null });
        }
        throw err;
      }
    };

    let out = await call(messages, baseOptions);
    let parsed = parseTickets(out.content, { game, count });
    let retried = false;

    if (!parsed.ok) {
      // 一次重试：加大预算 + 更硬的指令。模型偶尔会先解释再给 JSON，
      // 或者第一次输出被截断；重试比直接报错更符合预期。
      retried = true;
      const retryMessages = messages.concat([
        {
          role: 'user',
          content: `上一次的输出不能用：${
            parsed.message || '不是合法 JSON'
          }。现在只输出一个 JSON 对象，不要解释、不要代码块、不要思考过程；tickets 必须正好 ${count} 注，每注的号码个数、范围、升序与去重都要符合 system 里的要求。`,
        },
      ]);
      out = await call(retryMessages, { ...baseOptions, maxTokens: 2400 });
      parsed = parseTickets(out.content, { game, count });
    }

    if (!parsed.ok) {
      const why =
        out.finishReason === 'length'
          ? '输出被截断（max_tokens 用尽）'
          : parsed.code === 'EMPTY_PICK'
          ? '返回为空'
          : parsed.code === 'INCOMPLETE_TICKETS'
          ? '号码不完整'
          : '不是合法 JSON';
      return {
        ok: false,
        code: parsed.code,
        message: `AI ${why}${retried ? '，重试一次仍失败' : ''}。可到「AI」页换个模型，或再点一次`,
        rawSnippet: parsed.rawSnippet || redact(out.content).slice(0, 240),
        finishReason: out.finishReason || null,
        retried,
      };
    }

    const model = getModel();
    const cost = costOf(model, out.usage);
    return {
      ok: true,
      model,
      tickets: parsed.tickets,
      strategy: parsed.strategy,
      rationale: parsed.rationale,
      warnings: parsed.warnings,
      dropped: parsed.dropped,
      usage: out.usage || null,
      cost,
      costText: formatCny(cost.cny),
      promptVersion: PICKER_PROMPT_VERSION,
      estimate: estimateBeforeCall(model, briefText.length + 1400),
      finishReason: out.finishReason || null,
      retried,
    };
  }

  /** 用一条极短的请求验证密钥是否可用 */
  async function verifyKey() {
    if (!hasKey()) {
      return { ok: false, code: 'AI_NO_KEY', message: '还没有填写密钥' };
    }
    try {
      const res = await callModel(
        [
          { role: 'system', content: '只回复"ok"两个字符。' },
          { role: 'user', content: 'ping' },
        ],
        null
      );
      return { ok: true, reply: (res.content || '').slice(0, 20), model: getModel() };
    } catch (err) {
      return { ok: false, code: err.code || 'AI_ERROR', message: err.message };
    }
  }

  return {
    getKey,
    hasKey,
    setKey,
    clearKey,
    getModel,
    setModel,
    keyMode,
    maskedKey,
    chat,
    pick,
    listModels,
    verifyKey,
    callModel,
  };
}

module.exports = {
  createAi,
  KEY_STORAGE,
  MODEL_STORAGE,
  DEFAULT_MODEL,
  KNOWN_MODELS,
  ENDPOINT,
  maskKey,
  redact,
};
