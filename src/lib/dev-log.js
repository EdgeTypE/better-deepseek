let enabled = false

/**
 * Enable dev logging from the extension context (not page localStorage):
 *   chrome.storage.local.set({ bds_devlog: true })   → enable
 *   chrome.storage.local.remove("bds_devlog")        → disable (after refresh)
 *
 * Refresh the page after changing the value.
 */
export function setDevLogging(on) {
  enabled = on
}

export function devLog(tag, ...args) {
  if (!enabled) return
  console.log(`[BDS:${tag}]`, ...args)
}
