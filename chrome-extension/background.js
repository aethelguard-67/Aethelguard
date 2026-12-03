const REPORT_CACHE_MS = 30 * 60 * 1000
const NATIVE_HOST = "com.aethelguard.file_guard"
const HEARTBEAT_ALARM = "aethelguard-extension-heartbeat"
const RELEASED_DOWNLOAD_REQUEST = "AETHELGUARD_DOWNLOAD_RELEASED_FILE"
const DASHBOARD_ORIGINS = new Set([
  "https://www.aethelguard.xyz",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
])
const reportCache = new Map()
const pendingReports = new Map()
const sourceReportCache = new Map()
const notificationTimers = new Map()
const releasedFileDownloads = new Map()
const releasedFileDownloadUrls = new Map()
const releasedFileDownloadIds = new Set()
let heartbeatInProgress = false

function normalizedPublicUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (url.username || url.password || isPrivateHost(url.hostname)) return null
  url.search = ""
  url.hash = ""
  return url.toString()
}

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".lan") ||
    host.endsWith(".test") ||
    (!host.includes(".") && !host.includes(":"))
  ) {
    return true
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number)
    if (octets.some((octet) => octet > 255)) return true
    const [first, second] = octets
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      first >= 224
    )
  }

  return (
    host === "::1" ||
    /^(fc|fd)[0-9a-f]{2}:/i.test(host) ||
    /^fe[89ab]/.test(host)
  )
}

async function getConfig() {
  const config = await chrome.storage.local.get(["apiBaseUrl", "supabaseUrl", "supabaseAnonKey"])
  if (!config.apiBaseUrl || !config.supabaseUrl || !config.supabaseAnonKey) {
    throw new Error("Open the extension and configure the app and Supabase connection first.")
  }
  return config
}

async function refreshSession(config, session) {
  if (!session.refresh_token) throw new Error("Your extension session expired. Sign in again.")

  const response = await fetch(`${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: {
      apikey: config.supabaseAnonKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ refresh_token: session.refresh_token }),
  })
  const result = await response.json()
  if (!response.ok || !result.access_token || !result.refresh_token) {
    await chrome.storage.local.remove("session")
    throw new Error("Your extension session expired. Sign in again.")
  }

  const refreshed = {
    access_token: result.access_token,
    refresh_token: result.refresh_token,
    expires_at: result.expires_at ?? Math.floor(Date.now() / 1000) + result.expires_in,
  }
  await chrome.storage.local.set({ session: refreshed })
  return refreshed
}

async function getSession(config) {
  const { session } = await chrome.storage.local.get("session")
  if (!session?.access_token) throw new Error("Sign in through the extension popup to check this site.")
  if (!session.expires_at || session.expires_at * 1000 < Date.now() + 60_000) {
    return refreshSession(config, session)
  }
  return session
}

async function sendHeartbeat() {
  if (heartbeatInProgress) return
  heartbeatInProgress = true

  try {
    const config = await getConfig()
    let session = await getSession(config)
    const endpoint = new URL("/api/extension/heartbeat", config.apiBaseUrl)
    const send = (accessToken) => fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    })

    let response = await send(session.access_token)
    if (response.status === 401) {
      session = await refreshSession(config, session)
      response = await send(session.access_token)
    }
    if (!response.ok) {
      const body = await response.text()
      throw new Error(body || `Heartbeat failed (HTTP ${response.status}).`)
    }
  } catch (error) {
    console.error(
      "Aethelguard extension heartbeat failed:",
      error instanceof Error ? error.message : error,
    )
  } finally {
    heartbeatInProgress = false
  }
}

async function ensureHeartbeatAlarm() {
  const alarm = await chrome.alarms.get(HEARTBEAT_ALARM)
  if (!alarm) chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 1 })
}

chrome.runtime.onInstalled.addListener(() => {
  void ensureHeartbeatAlarm()
  void sendHeartbeat()
})

chrome.runtime.onStartup.addListener(() => {
  void ensureHeartbeatAlarm()
  void sendHeartbeat()
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM) void sendHeartbeat()
})

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.session?.newValue?.access_token) {
    void sendHeartbeat()
  }
})

void ensureHeartbeatAlarm()

async function checkUrl(value) {
  const url = normalizedPublicUrl(value)
  if (!url) {
    return {
      status: "skipped",
      message: "Not checked: this is a local, private-network, or unsupported URL.",
    }
  }

  const cached = reportCache.get(url)
  if (cached && Date.now() - cached.checkedAt < REPORT_CACHE_MS) return cached.result
  if (pendingReports.has(url)) return pendingReports.get(url)

  const pending = requestReport(url)
    .then((result) => {
      reportCache.set(url, { checkedAt: Date.now(), result })
      return result
    })
    .finally(() => pendingReports.delete(url))
  pendingReports.set(url, pending)
  return pending
}

async function requestReport(url) {
  const config = await getConfig()
  let session = await getSession(config)
  const endpoint = new URL("/api/extension/scan-url", config.apiBaseUrl)
  endpoint.searchParams.set("url", url)

  let response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${session.access_token}` },
    cache: "no-store",
  })
  if (response.status === 401) {
    session = await refreshSession(config, session)
    response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${session.access_token}` },
      cache: "no-store",
    })
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`The scoring service returned an invalid response (HTTP ${response.status}).`)
  }

  if (response.status === 404) {
    return { status: "unrated", message: "No existing VirusTotal report; this URL was not submitted for scanning." }
  }
  if (!response.ok) {
    throw new Error(result.error ?? `URL check failed (HTTP ${response.status}).`)
  }
  if (result.scanStatus && result.scanStatus !== "completed") {
    return { status: "pending", message: "VirusTotal has not completed this URL report yet." }
  }

  return {
    status: result.reputation ?? "unknown",
    threatScore: Number.isInteger(result.threatScore) ? result.threatScore : null,
    stats: result.stats ?? null,
    threatDetails: Array.isArray(result.threatDetails) ? result.threatDetails : [],
    message: "",
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === RELEASED_DOWNLOAD_REQUEST) {
    let senderOrigin = null
    try {
      senderOrigin = new URL(sender.url).origin
    } catch (error) {
      sendResponse({ ok: false, error: "The dashboard sender URL is invalid." })
      return
    }
    if (!sender.tab || sender.frameId !== 0 || !DASHBOARD_ORIGINS.has(senderOrigin)) {
      sendResponse({ ok: false, error: "Released-file downloads are only available from the Aethelguard dashboard." })
      return
    }
    if (
      typeof message.incidentId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(message.incidentId)
    ) {
      sendResponse({ ok: false, error: "The incident ID is invalid." })
      return
    }

    startReleasedFileDownload(message.incidentId)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Unable to download the released file.",
        })
      })
    return true
  }

  if (message?.type !== "AETHELGUARD_CHECK_URL" || typeof message.url !== "string") return

  chrome.storage.local.get("urlChecksEnabled")
    .then(({ urlChecksEnabled }) => {
      if (urlChecksEnabled === false) {
        sendResponse({ disabled: true })
        return
      }

      checkUrl(message.url)
        .then((result) => sendResponse({ result }))
        .catch((error) => {
          sendResponse({ error: error instanceof Error ? error.message : "Unable to check this URL." })
        })
    })
    .catch(() => sendResponse({ error: "Unable to read the URL check setting." }))
  return true
})

chrome.webNavigation.onHistoryStateUpdated.addListener(({ tabId, frameId, url }) => {
  if (frameId !== 0) return
  chrome.tabs.sendMessage(tabId, { type: "AETHELGUARD_URL_CHANGED", url }, () => {
    void chrome.runtime.lastError
  })
})

function sendNativeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(NATIVE_HOST, message, (response) => {
      const runtimeError = chrome.runtime.lastError
      if (runtimeError) {
        reject(new Error(runtimeError.message))
      } else if (!response || response.ok !== true) {
        reject(new Error(response?.error || "The local file helper returned an invalid response."))
      } else {
        resolve(response)
      }
    })
  })
}

function connectNativeDownload(file) {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connectNative(NATIVE_HOST)
    let settled = false
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      port.disconnect()
      reject(new Error("The local file helper timed out preparing the download."))
    }, 120_000)

    port.onMessage.addListener((response) => {
      if (settled) return
      if (!response || response.ok !== true || typeof response.url !== "string") {
        settled = true
        clearTimeout(timeout)
        port.disconnect()
        reject(new Error(response?.error || "The local file helper could not prepare the download."))
        return
      }

      let downloadUrl
      try {
        downloadUrl = new URL(response.url)
      } catch {
        settled = true
        clearTimeout(timeout)
        port.disconnect()
        reject(new Error("The local file helper returned an invalid download URL."))
        return
      }
      if (downloadUrl.protocol !== "http:" || downloadUrl.hostname !== "127.0.0.1" || !downloadUrl.port) {
        settled = true
        clearTimeout(timeout)
        port.disconnect()
        reject(new Error("The local file helper returned an unsafe download URL."))
        return
      }

      settled = true
      clearTimeout(timeout)
      resolve({ port, url: downloadUrl.toString() })
    })

    port.onDisconnect.addListener(() => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(new Error(chrome.runtime.lastError?.message || "The local file helper disconnected unexpectedly."))
    })

    port.postMessage({
      operation: "prepare-download",
      sha256: file.sha256,
      fileName: file.fileName,
    })
  })
}

async function startReleasedFileDownload(incidentId) {
  const config = await getConfig()
  let session = await getSession(config)
  const endpoint = new URL("/api/extension/released-file", config.apiBaseUrl)
  endpoint.searchParams.set("incidentId", incidentId)
  const send = (accessToken) => fetch(endpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  })

  let response = await send(session.access_token)
  if (response.status === 401) {
    session = await refreshSession(config, session)
    response = await send(session.access_token)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`The release service returned an invalid response (HTTP ${response.status}).`)
  }
  if (!response.ok) throw new Error(result.error || `The release service failed (HTTP ${response.status}).`)
  if (
    typeof result.fileName !== "string" ||
    !result.fileName ||
    typeof result.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(result.sha256)
  ) {
    throw new Error("The release service returned invalid file details.")
  }

  const nativeDownload = await connectNativeDownload({
    fileName: result.fileName,
    sha256: result.sha256.toLowerCase(),
  })

  trackReleasedFileDownloadUrl(nativeDownload.url)
  try {
    const fileName = result.fileName
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .replace(/[. ]+$/g, "")
      .trim() || "released-file"
    const downloadId = await chrome.downloads.download({
      url: nativeDownload.url,
      filename: fileName,
    })
    releasedFileDownloadIds.add(downloadId)
    const timer = setTimeout(() => finishReleasedFileDownload(downloadId), 30 * 60 * 1000)
    releasedFileDownloads.set(downloadId, { port: nativeDownload.port, timer })

    try {
      const [download] = await chrome.downloads.search({ id: downloadId })
      if (download && (download.state === "complete" || download.state === "interrupted")) {
        finishReleasedFileDownload(downloadId)
      }
    } catch (error) {
      console.error("Unable to check released-file download state:", error)
    }
  } catch (error) {
    consumeReleasedFileDownloadUrl(nativeDownload.url)
    nativeDownload.port.disconnect()
    throw error
  }
}

function finishReleasedFileDownload(downloadId) {
  const pending = releasedFileDownloads.get(downloadId)
  if (!pending) return
  clearTimeout(pending.timer)
  pending.port.disconnect()
  releasedFileDownloads.delete(downloadId)
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current === "interrupted") {
    releasedFileDownloadIds.delete(delta.id)
    finishReleasedFileDownload(delta.id)
  } else if (delta.state?.current === "complete") {
    finishReleasedFileDownload(delta.id)
  }
})

function trackReleasedFileDownloadUrl(url) {
  const timer = setTimeout(() => releasedFileDownloadUrls.delete(url), 30 * 60 * 1000)
  releasedFileDownloadUrls.set(url, timer)
}

function consumeReleasedFileDownloadUrl(url) {
  const timer = releasedFileDownloadUrls.get(url)
  if (!timer) return false
  clearTimeout(timer)
  releasedFileDownloadUrls.delete(url)
  return true
}

chrome.downloads.onCreated.addListener((download) => {
  if (
    consumeReleasedFileDownloadUrl(download.url) ||
    (download.finalUrl && consumeReleasedFileDownloadUrl(download.finalUrl))
  ) {
    releasedFileDownloadIds.add(download.id)
  }
})

async function notifyDownload(downloadId, title, message) {
  const notificationId = `aethelguard-download-${downloadId}`
  await chrome.notifications.create(notificationId, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/aethelguard.png"),
    title,
    message: message.slice(0, 240),
    priority: 2,
  })

  const existingTimer = notificationTimers.get(notificationId)
  if (existingTimer) clearTimeout(existingTimer)
  notificationTimers.set(
    notificationId,
    setTimeout(() => {
      notificationTimers.delete(notificationId)
      void chrome.notifications.clear(notificationId)
    }, 6_000),
  )
}

chrome.notifications.onClosed.addListener((notificationId) => {
  const timer = notificationTimers.get(notificationId)
  if (!timer) return
  clearTimeout(timer)
  notificationTimers.delete(notificationId)
})

async function requestFileScan(config, session, file, recordIncident) {
  const endpoint = new URL("/api/extension/scan", config.apiBaseUrl)
  const body = JSON.stringify({
    sha256: file.sha256,
    fileName: file.fileName,
    recordIncident,
  })
  const send = (accessToken) => fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body,
    cache: "no-store",
  })

  let response = await send(session.access_token)
  if (response.status === 401) {
    session = await refreshSession(config, session)
    response = await send(session.access_token)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`The scoring service returned an invalid response (HTTP ${response.status}).`)
  }
  return { response, result, session }
}

function downloadSourceDomain(download) {
  const sourceUrl = normalizedPublicUrl(download.finalUrl || download.url)
  return sourceUrl ? new URL(sourceUrl).hostname : null
}

function sourceReputationSummary(source) {
  if (!source.domain) return "Download source domain could not be checked."
  if (source.reputation === "malicious" || source.reputation === "suspicious") {
    return `Source ${source.domain} is ${source.reputation} on VirusTotal (${source.maliciousEngines} malicious, ${source.suspiciousEngines} suspicious detections).`
  }
  if (source.reputation === "clean") {
    return `Source ${source.domain} has no current malicious or suspicious VirusTotal flags; this does not prove the file is safe.`
  }
  if (source.reputation === "unknown") {
    return `No existing VirusTotal domain report for ${source.domain}; source reputation is unknown.`
  }
  const detail = source.error ? ` (${source.error.slice(0, 100)})` : ""
  return `Could not check the reputation of ${source.domain}.${detail}`
}

async function requestSourceReputation(config, session, domain) {
  const endpoint = new URL("/api/extension/source-reputation", config.apiBaseUrl)
  endpoint.searchParams.set("domain", domain)
  const send = (accessToken) => fetch(endpoint, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  })

  let response = await send(session.access_token)
  if (response.status === 401) {
    session = await refreshSession(config, session)
    response = await send(session.access_token)
  }

  let result
  try {
    result = await response.json()
  } catch {
    throw new Error(`The source reputation service returned invalid JSON (HTTP ${response.status}).`)
  }
  if (!response.ok) throw new Error(result.error || `Source lookup failed (HTTP ${response.status}).`)
  return { result, session }
}

async function checkDownloadSource(config, session, domain) {
  if (!domain) return { domain: null, reputation: "unavailable", session }

  const cached = sourceReportCache.get(domain)
  if (cached && Date.now() - cached.checkedAt < REPORT_CACHE_MS) {
    return { ...cached.result, session }
  }

  const { result, session: updatedSession } = await requestSourceReputation(config, session, domain)
  if (result.domain !== domain || !["malicious", "suspicious", "clean", "unknown"].includes(result.reputation)) {
    throw new Error("The source reputation service returned an invalid result.")
  }

  const source = {
    domain,
    reputation: result.reputation,
    maliciousEngines: result.maliciousEngines ?? 0,
    suspiciousEngines: result.suspiciousEngines ?? 0,
  }
  sourceReportCache.set(domain, { checkedAt: Date.now(), result: source })
  return { ...source, session: updatedSession }
}

async function scanCompletedDownload(downloadId) {
  if (releasedFileDownloadIds.delete(downloadId)) return

  try {
    const downloads = await chrome.downloads.search({ id: downloadId })
    const download = downloads[0]
    if (!download || download.state !== "complete" || download.incognito || !download.filename) return

    const config = await getConfig()
    let session
    try {
      session = await getSession(config)
    } catch (error) {
      await notifyDownload(
        downloadId,
        "Download not scanned",
        error instanceof Error ? error.message : "Sign in to enable download scanning.",
      )
      return
    }

    const domain = downloadSourceDomain(download)
    let source
    try {
      const sourceResult = await checkDownloadSource(config, session, domain)
      source = sourceResult
      session = sourceResult.session
    } catch (error) {
      source = {
        domain,
        reputation: "unavailable",
        error: error instanceof Error ? error.message : "Unexpected source lookup error.",
      }
    }
    const sourceSummary = sourceReputationSummary(source)

    const file = await sendNativeMessage({ operation: "hash", path: download.filename })
    let scan = await requestFileScan(config, session, file, false)
    session = scan.session
    const { response, result } = scan
    if (response.status === 404) {
      await notifyDownload(
        downloadId,
        source.reputation === "malicious" || source.reputation === "suspicious"
          ? "Source flagged — file not rated"
          : "Download not rated",
        `${file.fileName}: VirusTotal has no existing file report. It was not uploaded and remains in Downloads. ${sourceSummary}`,
      )
      return
    }
    if (!response.ok) {
      throw new Error(result.error || `File lookup failed (HTTP ${response.status}).`)
    }

    const scoreText = Number.isInteger(result.threatScore)
      ? `Threat score ${result.threatScore}/100. `
      : "No score available. "
    const detailText = Array.isArray(result.threatDetails) && result.threatDetails.length > 0
      ? ` ${result.threatDetails.join("; ")}`
      : ""

    if (result.blocked) {
      let quarantine
      try {
        quarantine = await sendNativeMessage({
          operation: "quarantine",
          path: download.filename,
          sha256: file.sha256,
        })
      } catch (error) {
        await notifyDownload(
          downloadId,
          "Threat found — quarantine failed",
          `${file.fileName}: ${scoreText}${result.maliciousEngines} engines marked it malicious. File contents were not uploaded, but the file may still be in Downloads. ${sourceSummary} ${error instanceof Error ? error.message : ""}`,
        )
        return
      }

      let incident
      try {
        incident = await requestFileScan(config, session, file, true)
      } catch (error) {
        await notifyDownload(
          downloadId,
          "Threat found — file quarantined",
          `${file.fileName}: ${scoreText}The file was isolated, but Aethelguard could not save the incident to the dashboard. ${sourceSummary} ${error instanceof Error ? error.message : ""}`,
        )
        return
      }
      if (!incident.response.ok) {
        await notifyDownload(
          downloadId,
          "Threat found — file quarantined",
          `${file.fileName}: ${scoreText}The file was isolated, but Aethelguard could not save the incident to the dashboard: ${incident.result.error || `HTTP ${incident.response.status}`}. ${sourceSummary}`,
        )
        return
      }

      const remainder = quarantine.originalRemoved
        ? ""
        : " The quarantine copy was made, but the original also remains in Downloads."
      await notifyDownload(
        downloadId,
        "Threat found — file quarantined",
        `${file.fileName.slice(0, 80)}: ${scoreText}${result.maliciousEngines} malicious detections. Request release in the dashboard; administrator approval is required. ${sourceSummary}${remainder}`,
      )
      return
    }

    if ((result.suspiciousEngines ?? 0) > 0) {
      await notifyDownload(
        downloadId,
        "Suspicious download — review it",
        `${file.fileName}: ${scoreText}${result.suspiciousEngines} engines marked it suspicious. It was left in Downloads, not automatically quarantined. ${sourceSummary}${detailText}`,
      )
      return
    }

    await notifyDownload(
      downloadId,
      source.reputation === "malicious" || source.reputation === "suspicious"
        ? "Source flagged — review download"
        : "Download report available",
      `${file.fileName}: ${scoreText}No malicious detections in the available file report; this does not guarantee the file is safe. ${sourceSummary}`,
    )
  } catch (error) {
    await notifyDownload(
      downloadId,
      "Download not scanned",
      error instanceof Error ? error.message : "Aethelguard could not scan this download.",
    )
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current !== "complete") return
  void scanCompletedDownload(delta.id)
})
