/**
 * 按 UTF-16 code unit 上限截断字符串，但只在 Unicode 码点边界切分，避免产生孤立代理项。
 * 返回的 text.length 一定 <= maxUnits。
 */
export function truncateCodeUnits(input, maxUnits) {
  const str = input === null || input === undefined ? "" : String(input);
  if (maxUnits <= 0) return { text: "", truncated: str.length > 0 };
  if (str.length <= maxUnits) return { text: str, truncated: false };

  let out = "";
  for (const ch of str) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return { text: out, truncated: true };
}

/** 把任意值压成单行，便于写入邮件的 key: value 字段。 */
export function oneLine(value, maxUnits = 180) {
  if (value === null || value === undefined) return "-";
  const normalized = String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "-";
  if (normalized.length <= maxUnits) return normalized;
  return `${truncateCodeUnits(normalized, Math.max(0, maxUnits - 1)).text}…`;
}

/**
 * 在给定预算内截断原文，并在末尾附加明确的截断标记。
 * 返回值长度（UTF-16 code units）<= budget。
 */
export function fitContentWithMarker(content, budget, originalLength) {
  const str = content === null || content === undefined ? "" : String(content);
  if (budget <= 0) return "";
  if (str.length <= budget) return str;

  const total = Number.isFinite(originalLength) ? originalLength : str.length;
  const marker = `\n…[内容已截断，原文 ${total} 字符]`;
  if (budget <= marker.length + 1) {
    return truncateCodeUnits(marker.trim(), budget).text;
  }
  const keep = truncateCodeUnits(str, budget - marker.length).text;
  return `${keep}${marker}`;
}
