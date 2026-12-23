// 省 Token / 防跑题：上下文裁剪策略（纯函数，Muse 侧规程的判定逻辑）
// 原则：消息自带完整内容不读日志；短句/指代才读压缩版最近 3 轮；
// 引用消息优先于猜上文；每条历史截断封顶。

export const CONTEXT_DEFAULTS = Object.freeze({
  maxRounds: 3,
  perRoundCharCap: 300,
  // 自带完整内容的判定：长度达到该值且含明确动词/对象，视为可独立处理。
  selfContainedMinChars: 40,
});

const REFERENCE_RE =
  /(这个|那个|它|他|她|上面|刚才|之前|继续|接着|然后呢|为什么|怎么回事|什么意思|呢[？?]?$|^(好|嗯|行|可以|对|是的|不要|别|停|算了|改一下|换一个)[。！!？?]?$)/;
const QUESTION_ONLY_RE = /^[？?。！!…\s]+$/;

/** 粗估 token：中文约 1 字≈1 token，英文约 4 字符≈1 token，取混合口径 1.5 字符/token 估算并标注。 */
export function estimateTokens(text) {
  const str = typeof text === "string" ? text : "";
  if (!str) return 0;
  const cjk = (str.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const rest = str.length - cjk;
  return Math.ceil(cjk + rest / 4);
}

export function truncateRound(text, cap = CONTEXT_DEFAULTS.perRoundCharCap) {
  const str = typeof text === "string" ? text : "";
  if (str.length <= cap) return str;
  return `${str.slice(0, Math.max(0, cap - 1))}…`;
}

/**
 * 判定一条新消息需要多少上文。
 * 输入 { text, quoteText, replyToText, recentRounds: [{role,text}] }
 * 输出 { need_history, reason, context_rounds, context_chars, est_tokens }
 * quote/reply 存在时优先用引用，不读日志（引用即上文）。
 */
export function planContext(input = {}, opts = {}) {
  const maxRounds = opts.maxRounds ?? CONTEXT_DEFAULTS.maxRounds;
  const cap = opts.perRoundCharCap ?? CONTEXT_DEFAULTS.perRoundCharCap;
  const text = typeof input.text === "string" ? input.text.trim() : "";
  const quoted = [input.quoteText, input.replyToText]
    .filter((v) => typeof v === "string" && v.trim())
    .map((v) => truncateRound(v.trim(), cap));

  if (quoted.length > 0) {
    return {
      need_history: false,
      reason: "quote_first",
      context_rounds: quoted.map((t) => ({ role: "quoted", text: t })),
      context_chars: quoted.join("").length,
      est_tokens: estimateTokens(quoted.join("")),
    };
  }

  const selfContained =
    text.length >= (opts.selfContainedMinChars ?? CONTEXT_DEFAULTS.selfContainedMinChars) &&
    !REFERENCE_RE.test(text);
  if (selfContained) {
    return { need_history: false, reason: "self_contained", context_rounds: [], context_chars: 0, est_tokens: 0 };
  }

  const needsReference =
    text.length < (opts.selfContainedMinChars ?? CONTEXT_DEFAULTS.selfContainedMinChars) ||
    REFERENCE_RE.test(text) ||
    QUESTION_ONLY_RE.test(text);
  if (!needsReference) {
    return { need_history: false, reason: "self_contained", context_rounds: [], context_chars: 0, est_tokens: 0 };
  }

  const rounds = (Array.isArray(input.recentRounds) ? input.recentRounds : [])
    .slice(-maxRounds)
    .map((r) => ({ role: r?.role || "user", text: truncateRound(r?.text || "", cap) }))
    .filter((r) => r.text);
  const joined = rounds.map((r) => r.text).join("");
  return {
    need_history: rounds.length > 0,
    reason: rounds.length > 0 ? "short_or_reference" : "short_or_reference_no_history",
    context_rounds: rounds,
    context_chars: joined.length,
    est_tokens: estimateTokens(joined),
  };
}

/** 串题自检清单：回复前逐项核对，任一命中先澄清/收窄，不硬答。 */
export const TOPIC_CHECKLIST = Object.freeze([
  "这条消息的指代对象是否唯一确定？不确定就先问，不猜。",
  "引用/回复内容与当前话题是否一致？不一致以引用为准并明说切换。",
  "上一轮的任务是否已完成/已取消？未完成的不要当成已完成续答。",
  "新消息是否换了主题（新项目/新对象/新时间）？换了就丢弃旧上文。",
  "要用的事实来自本条消息、引用，还是记忆？记忆中的旧状态先核实再用。",
  "回复是否只答当前问题？不把其他对话/项目的结论串进来。",
]);

export function topicShiftSuspected({ text = "", previousTopic = "", currentTopic = "" } = {}) {
  if (previousTopic && currentTopic && previousTopic !== currentTopic) return true;
  return /^(另外|换个话题|不说这个了|先不管|新问题)[:：，,]/.test(String(text).trim());
}
