/**
 * v2.6：GET /admin 与 GET /setup 在「已配置管理鉴权但请求未带凭证」时，
 * 返回自包含 HTML 登录页（而不是裸 JSON 401），让用户可以在浏览器里输入 Admin Secret。
 *
 * 安全约束：
 * - Secret 只从输入框读取，写入 sessionStorage，并作为 X-Admin-Secret 请求头发送；
 * - 绝不写入 URL、query、日志、页面 HTML 或任何外部资源；
 * - CSP 禁止 form-action（即使 JS 被禁用，也不会把 Secret 编码进 URL），
 *   允许站内 fetch 换取鉴权后的页面。
 */

export const ADMIN_SECRET_SESSION_KEY = "muse-tg-wake:admin-secret";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderLoginHtml(targetPath) {
  // 只接受两个固定目标，杜绝把任意输入拼进脚本。
  const target = targetPath === "/setup" ? "/setup" : "/admin";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>muse-tg-wake 管理登录</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 24px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.5; }
  main { max-width: 460px; margin: 48px auto; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  .muted { opacity: .72; font-size: 13px; }
  .error { margin-top: 12px; padding: 10px 12px; border: 1px solid #b91c1c; border-radius: 6px; color: #b91c1c; font-size: 14px; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 14px; margin-top: 20px; }
  input, button { font: inherit; padding: 10px; border-radius: 6px; border: 1px solid rgba(127,127,127,.55); background: transparent; color: inherit; }
  button { margin-top: 16px; width: 100%; cursor: pointer; border-color: #2563eb; }
  button[disabled] { opacity: .55; cursor: wait; }
</style>
</head>
<body>
<main>
  <h1>muse-tg-wake 管理登录</h1>
  <p class="muted">请输入该服务的 Admin Secret。Secret 只保存在当前浏览器会话的 sessionStorage，并作为请求头发送；不会写入 URL、日志或页面。</p>
  <form id="login-form" autocomplete="off">
    <label>Admin Secret<input id="admin_secret" type="password" autocomplete="current-password" required placeholder="ADMIN_SECRET"></label>
    <button type="submit" id="login-btn">进入</button>
  </form>
  <p id="login-error" class="error" hidden></p>
  <p class="muted">已接入 Cloudflare Access 时，也可以直接走邮箱验证码登录；带有效 JWT 的访问会直接进入。</p>
</main>
<script>
(function () {
  var KEY = ${JSON.stringify(ADMIN_SECRET_SESSION_KEY)};
  var target = ${JSON.stringify(target)};
  var form = document.getElementById("login-form");
  var input = document.getElementById("admin_secret");
  var button = document.getElementById("login-btn");
  var errorBox = document.getElementById("login-error");

  function showError(text) {
    errorBox.textContent = text;
    errorBox.hidden = false;
  }

  try {
    var saved = sessionStorage.getItem(KEY);
    if (saved) input.value = saved;
  } catch (e) {}

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    var secret = input.value;
    if (!secret) {
      showError("请输入 Admin Secret 后重试。");
      return;
    }
    errorBox.hidden = true;
    button.disabled = true;
    try { sessionStorage.setItem(KEY, secret); } catch (e) {}
    try {
      var response = await fetch(target, {
        method: "GET",
        headers: { "X-Admin-Secret": secret },
        credentials: "same-origin",
        cache: "no-store"
      });
      var type = response.headers.get("content-type") || "";
      if (response.ok && type.indexOf("text/html") >= 0) {
        var markup = await response.text();
        document.open();
        document.write(markup);
        document.close();
        return;
      }
      if (response.status === 401) {
        showError("Admin Secret 不正确，请重试。");
      } else if (response.status === 503) {
        showError("服务端尚未配置管理鉴权（HTTP 503），请联系部署者。");
      } else {
        showError("登录失败（HTTP " + response.status + "），请重试。");
      }
    } catch (e) {
      showError("网络错误，请重试。");
    } finally {
      button.disabled = false;
    }
  });
})();
</script>
</body>
</html>`;
}

export function loginResponse(targetPath, status = 401) {
  return new Response(renderLoginHtml(targetPath), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      // form-action 'none'：即使脚本未执行，表单也不会把 Secret 编码进 URL。
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

/** 请求是否完全没有携带任何管理凭证（用于区分「未鉴权」与「凭证错误」）。 */
export function hasAdminCredentials(request) {
  return Boolean(
    request.headers.get("X-Admin-Secret") ||
      request.headers.get("Cf-Access-Jwt-Assertion"),
  );
}
