// Google Apps Script 唤醒邮件 webhook 样例（部署为 Web App 后把 URL 填入
// Worker Secret WAKE_GAS_WEBHOOK_URL，并设 WAKE_GAS_ENABLED=1）。
// 可选共享密钥：在 Apps Script 项目设置 > 脚本属性加 WAKE_GAS_SECRET，
// Worker 侧同名 Secret 一致时校验 x-wake-secret 头（Apps Script doPost
// 读不到自定义头时改用 payload.secret 字段，二选一保持一致）。
// 密钥不要写进代码/仓库。

function doPost(e) {
  var expected = PropertiesService.getScriptProperties().getProperty("WAKE_GAS_SECRET");
  var data = {};
  try {
    data = JSON.parse(e.postData.contents || "{}");
  } catch (err) {
    return jsonOut({ ok: false, error: "bad_json" });
  }
  if (expected && data.secret !== expected) {
    return jsonOut({ ok: false, error: "unauthorized" });
  }
  if (!data.to || !data.subject || typeof data.text !== "string") {
    return jsonOut({ ok: false, error: "bad_request" });
  }
  MailApp.sendEmail({
    to: data.to,
    subject: data.subject,
    body: data.text,
    name: "muse-tg-wake",
  });
  return jsonOut({ ok: true, batch_id: data.batch_id || null });
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON,
  );
}
