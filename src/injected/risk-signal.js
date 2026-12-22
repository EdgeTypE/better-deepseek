/**
 * Detect DeepSeek risk-control answers (captcha challenge, mute, ban, WAF /
 * Cloudflare blocks) on XHR responses and report them to the content script.
 */

const RISK_CODES = new Map([
  [40303, "challenge"],
  [40304, "challenge_failed"],
  [40300, "pow"],
  [40301, "pow"],
  [40012, "banned"],
  [40029, "ip_restricted"],
  [50006, "muted"],
]);
const MAX_JSON_BODY = 8192;

function apiPath(url) {
  try {
    return new URL(url, location.origin).pathname;
  } catch {
    return String(url).split("?")[0];
  }
}

export function emitRiskSignal(payload) {
  try {
    window.dispatchEvent(
      new CustomEvent("bds:risk-signal", { detail: JSON.stringify(payload) })
    );
  } catch {
    /* ignore */
  }
}

/**
 * Inspect an XHR response for a risk-control answer. Never throws and never
 * reads bodies that are not small JSON payloads.
 */
export function inspectRiskXhr(xhr, url) {
  try {
    if (!xhr || typeof url !== "string" || !url.includes("/api/")) return;
    const status = Number(xhr.status) || 0;
    const header = (name) => {
      try {
        return xhr.getResponseHeader ? xhr.getResponseHeader(name) : null;
      } catch {
        return null;
      }
    };

    const wafAction = header("x-amzn-waf-action");
    if (wafAction === "captcha" || (status === 405 && wafAction === "captcha")) {
      emitRiskSignal({ kind: "aws_captcha", code: 405, status, url: apiPath(url) });
      return;
    }
    if (wafAction === "challenge" || (status === 202 && wafAction === "challenge")) {
      emitRiskSignal({ kind: "aws_challenge", code: status, status, url: apiPath(url) });
      return;
    }
    if (header("cf-mitigated") === "challenge") {
      emitRiskSignal({
        kind: "cloudflare_challenge",
        code: status,
        status,
        url: apiPath(url),
      });
      return;
    }

    if (status < 200 || status >= 300) return;
    const responseType = xhr.responseType;
    if (responseType && responseType !== "text") return;
    const text = xhr.responseText;
    if (
      typeof text !== "string" ||
      text.length < 2 ||
      text.length > MAX_JSON_BODY ||
      text.charCodeAt(0) !== 123 // "{"
    ) {
      return;
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    if (!json || typeof json !== "object") return;

    const topCode = Number(json.code);
    const bizCode = Number(json?.data?.biz_code);
    const code = RISK_CODES.has(topCode)
      ? topCode
      : RISK_CODES.has(bizCode)
        ? bizCode
        : 0;
    if (!code) return;

    const payload = { kind: RISK_CODES.get(code), code, status, url: apiPath(url) };
    if (code === 40303 && typeof json?.data?.provider === "string") {
      payload.provider = json.data.provider;
    }
    if (code === 50006) {
      const endAt = Number(json?.data?.end_at);
      if (Number.isFinite(endAt) && endAt > 0) payload.muteUntil = endAt * 1000;
    }
    emitRiskSignal(payload);
  } catch {
    /* never break the request */
  }
}
