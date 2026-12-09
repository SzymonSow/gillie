(() => {
  const ffa = (globalThis.__ffa ??= {});

  const ESC_RE = /[<>\u2028\u2029\u0085]/g;
  const escapeTitleUrl = (s) =>
    String(s ?? "").replace(ESC_RE, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

  const TAGS = [
    "system-reminder",
    "system_reminder",
    "system",
    "function_calls",
    "function_results",
    "invoke",
    "parameter",
    "antml:[\\w-]+",
    "tool_use",
    "tool_result",
    "thinking",
    "instructions",
    "human",
    "assistant",
    "user",
    "command-name",
    "command-message",
    "command-args",
    "local-command-stdout",
    "untrusted-[\\w-]+",
  ];
  const TAG_RE = new RegExp(`[<\\uFF1C\\uFE64](?=\\s*/?\\s*(?:${TAGS.join("|")})(?![\\w:-]))`, "gi");
  // invisible format characters (zero-width, soft hyphen, word joiner, bidi controls, tag characters) would otherwise hide a
  // control tag from TAG_RE while the model still reads it; the page text never needs them
  const IGNORABLE = /[\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u3164\uFFA0]/gu;
  const neutralize = (s) => String(s ?? "").replace(IGNORABLE, "").replace(TAG_RE, "$&\\");

  const clip = (s, max) => (s.length > max ? s.slice(0, max - 1) + "…" : s);
  // one line, at most max chars, backslash and quote escaped so a page string cannot close its own quotes
  const quote = (s, max = 200) =>
    '"' + neutralize(clip(String(s ?? "").replace(/\s+/g, " ").trim(), max).replace(/\\/g, "\\\\").replace(/"/g, '\\"')) + '"';

  const AUTH_KEY = /token|secret|passw(or)?d|^pwd$|^pass$|apikey|^key$|auth|^sig$|signature|session|^sid$|credential|^code$|jwt|bearer|otp|ticket|nonce/;
  const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
  const decode = (s) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
      return s;
    }
  };
  const secretParam = (k, v) => AUTH_KEY.test(decode(k).toLowerCase().replace(/[-_ .]/g, "")) || JWT.test(decode(v));

  // network and console URLs: credentials, auth-like query values, and key=value pairs of the fragment (#access_token=…)
  function redactUrl(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return url;
    }
    if (u.username || u.password) (u.username = "REDACTED"), (u.password = "");
    if (u.search) {
      u.search = u.search.slice(1).split("&").map((p) => {
        const i = p.indexOf("=");
        return i >= 0 && secretParam(p.slice(0, i), p.slice(i + 1)) ? `${p.slice(0, i)}=REDACTED` : p;
      }).join("&");
    }
    if (u.hash) u.hash = u.hash.slice(1).replace(/([^&?#/=]+)=([^&]*)/g, (m, k, v) => (secretParam(k, v) ? `${k}=REDACTED` : m));
    return u.href;
  }

  // javascript_tool result rules; the MAIN-world serialiser is self-contained, so it receives these as regex sources
  const JS_KEY = /password|passwd|secret|token|apikey|authorization|^auth$|cookie|sessionid|credential|privatekey|cardnumber|^cvc$|^cvv$|^ssn$/;
  const JS_VALUE = /^(eyJ[\w-]+\.[\w-]+\.[\w-]+|\d{13,19})$/;
  const jsKeySecret = (k) => !!k && JS_KEY.test(String(k).toLowerCase().replace(/[-_ ]/g, ""));
  function redactJs(v, k = "") {
    if (v == null) return v;
    if (jsKeySecret(k)) return "[REDACTED]";
    if (typeof v === "string") return JS_VALUE.test(v) ? "[REDACTED]" : v;
    if (Array.isArray(v)) return v.map((x) => redactJs(x));
    if (typeof v === "object") return Object.fromEntries(Object.entries(v).map(([kk, x]) => [kk, redactJs(x, kk)]));
    return v;
  }

  ffa.sanitize = { escapeTitleUrl, neutralize, quote, redactUrl, redactJs, JS_KEY, JS_VALUE };
})();
if (typeof module === "object") module.exports = globalThis.__ffa.sanitize;
