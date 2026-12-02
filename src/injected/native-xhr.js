/**
 * Native XMLHttpRequest helper captured before prototype patching.
 */

/**
 * Create a JSON requester backed by the unpatched XMLHttpRequest prototype.
 *
 * @param {typeof XMLHttpRequest} [XhrCtor]
 */
export function createNativeXhrRequester(XhrCtor = XMLHttpRequest) {
  const originalOpen = XhrCtor.prototype.open;
  const originalSetRequestHeader = XhrCtor.prototype.setRequestHeader;
  const originalSend = XhrCtor.prototype.send;

  /**
   * @param {object} options
   * @param {string} [options.method="GET"]
   * @param {string} options.url
   * @param {Record<string, string>} [options.headers]
   * @param {string|null} [options.body=null]
   * @param {boolean} [options.withCredentials=true]
   * @returns {Promise<{ ok: boolean, status: number, data: any }>}
   */
  return function requestJson({
    method = "GET",
    url,
    headers = {},
    body = null,
    withCredentials = true,
  }) {
    return new Promise((resolve, reject) => {
      try {
        const xhr = new XhrCtor();
        originalOpen.call(xhr, method, url, true);
        xhr.withCredentials = Boolean(withCredentials);

        if (headers && typeof headers === "object") {
          for (const [key, value] of Object.entries(headers)) {
            if (value === undefined || value === null) continue;
            originalSetRequestHeader.call(xhr, key, String(value));
          }
        }

        xhr.addEventListener(
          "load",
          () => {
            const status = Number(xhr.status) || 0;
            const ok = status >= 200 && status < 300;
            let data = null;
            if (typeof xhr.responseText === "string" && xhr.responseText.length > 0) {
              try {
                data = JSON.parse(xhr.responseText);
              } catch {
                data = null;
              }
            }
            resolve({ ok, status, data });
          },
          { once: true }
        );

        xhr.addEventListener("error", () => reject(new Error("network error")), { once: true });
        xhr.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
        xhr.addEventListener("timeout", () => reject(new Error("request timed out")), { once: true });

        originalSend.call(xhr, body ?? null);
      } catch (err) {
        reject(err);
      }
    });
  };
}
