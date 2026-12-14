"use strict";

/**
 * Tır Parkı Randevu Takip - Arka Plan Motoru (2. Aşama - Güçlendirilmiş)
 * - chrome.alarms ile 65-75 sn aralığında canlı müsaitlik taraması + duraklatma desteği
 * - 12 sn fetch zaman aşımı, JSON doğrulama, 429/403 5 dk bekleme ve eski veri temizliği
 * - Yarış durumuna (race condition) karşı güvenli openedSlots güncellemesi
 * - Slot bazlı 5 dk bildirim soğuma süresi + tekilleştirilmiş bildirim kimlikleri
 * - Test & Tanılama araçları (Simülasyon + Canlı content.js testi + Olay günlüğü)
 */

const DASHBOARD_PATH = "dashboard.html";
const BASE_ORIGIN = "https://tirparklari.com.tr";

const POLL_ALARM = "tir_takip_poll";
const WATCHDOG_ALARM = "tir_takip_watchdog";
const MIDNIGHT_ALARM = "tir_takip_midnight";

const BACKOFF_STEPS_MS = [90 * 1000, 3 * 60 * 1000, 5 * 60 * 1000];
const FETCH_TIMEOUT_MS = 12 * 1000;
const SLOT_COOLDOWN_MS = 5 * 60 * 1000;
const STALE_SCAN_MS = 60 * 1000;
const REQUEST_SPACING_MS = 2000;
const REQUEST_JITTER_MS = 500;
const TEST_PROBE_SPACING_MS = 1200;
const MIN_PAIR_REFRESH_MS = 50 * 1000;
const NOT_OPEN_REFRESH_MS = 10 * 60 * 1000;
const PENDING_SELECTION_TTL_MS = 90 * 1000;
const PENDING_SELECTION_PRUNE_MS = 120 * 1000;
const MAX_NOTIFICATION_META = 50;
const MAX_SCAN_LOG = 25;

const GATE_SLUGS = {
  "Hamzabeyli": "hamzabeyli",
  "Cilvegözü": "cilvegozu"
};

const STORAGE_KEYS = {
  VEHICLES: "vehicles",
  SLOT_SCHEDULES: "slotSchedules",
  OPENED_SLOTS: "openedSlots",
  SYNC_STATUS: "syncStatus",
  NOTIFICATION_META: "notificationMeta",
  END_OF_DAY_PROMPTED: "endOfDayPrompted",
  PENDING_SELECTIONS: "pendingSelections",
  BACKOFF_UNTIL: "backoffUntil",
  BACKOFF_STREAK: "backoffStreak",
  POLLING_PAUSED: "pollingPaused",
  SCAN_LOG: "scanLog",
  SLOT_NOTIF_COOLDOWN: "slotNotifCooldown",
  SIMULATED_BACKUPS: "simulatedBackups",
  MIDNIGHT_WATCH: "midnightWatch",
  LAST_MIDNIGHT_RUN: "lastMidnightRun",
  LAST_NOTIFIED_SIGNATURE: "lastNotifiedSignature"
};

function buildSlotStarts() {
  const list = [];
  for (let i = 0; i < 48; i += 1) {
    const total = i * 30;
    const h = String(Math.floor(total / 60)).padStart(2, "0");
    const m = String(total % 60).padStart(2, "0");
    list.push(`${h}:${m}`);
  }
  return list;
}

const SLOT_STARTS = buildSlotStarts();

let isPolling = false;
let pollStartedAt = 0;
let internalWriteDepth = 0;

/* ============================================================================
 * Genel Yardımcılar
 * ========================================================================== */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function getTodayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDaysIso(isoDate, deltaDays) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return getTodayIso();
  }
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0, 0);
  dt.setDate(dt.getDate() + deltaDays);
  const ny = dt.getFullYear();
  const nm = String(dt.getMonth() + 1).padStart(2, "0");
  const nd = String(dt.getDate()).padStart(2, "0");
  return `${ny}-${nm}-${nd}`;
}

function addOneDay(isoDate) {
  return addDaysIso(isoDate, 1);
}

function getScheduleKey(gate, date) {
  return `${gate}|${date}`;
}

function parseScheduleKey(key) {
  const idx = key.indexOf("|");
  if (idx === -1) {
    return null;
  }
  return {
    gate: key.slice(0, idx),
    date: key.slice(idx + 1)
  };
}

function isDemoVehicle(vehicle) {
  return Boolean(
    vehicle &&
    (vehicle.isDemo === true ||
      (typeof vehicle.id === "string" && vehicle.id.startsWith("veh_demo_")))
  );
}

function getBackoffDurationMs(streak) {
  const idx = Math.min(Math.max(0, Number(streak) - 1), BACKOFF_STEPS_MS.length - 1);
  return BACKOFF_STEPS_MS[idx];
}

function formatRemainingBackoff(backoffUntil) {
  const remainingSec = Math.max(1, Math.ceil((Number(backoffUntil) - Date.now()) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  if (mins > 0) {
    return secs > 0 ? `${mins} dk ${secs} sn` : `${mins} dk`;
  }
  return `${secs} sn`;
}

function appendScanLog(existingLogs, type, message) {
  const base = Array.isArray(existingLogs) ? existingLogs : [];
  const entry = {
    id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    at: new Date().toISOString(),
    type,
    message
  };
  return [entry, ...base].slice(0, MAX_SCAN_LOG);
}

async function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

async function storageSet(items) {
  internalWriteDepth += 1;
  try {
    await chrome.storage.local.set(items);
  } finally {
    setTimeout(() => {
      internalWriteDepth = Math.max(0, internalWriteDepth - 1);
    }, 50);
  }
}

/* ============================================================================
 * İkon Rozeti ve Veri Temizliği
 * ========================================================================== */

async function updateActionBadge(vehicles, slotSchedules, syncStatus, pollingPaused) {
  if (!chrome.action || typeof chrome.action.setBadgeText !== "function") {
    return;
  }

  try {
    if (pollingPaused) {
      await chrome.action.setBadgeText({ text: "||" });
      await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
      return;
    }

    const state = syncStatus && syncStatus.state;
    if (state === "rate_limited" || state === "blocked" || state === "error") {
      await chrome.action.setBadgeText({ text: "!" });
      await chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" });
      return;
    }

    const todayIso = getTodayIso();
    let availableVehicleCount = 0;
    for (const v of Array.isArray(vehicles) ? vehicles : []) {
      if (!v || !v.gate || !v.targetDate || v.targetDate < todayIso) {
        continue;
      }
      const schedule = slotSchedules ? slotSchedules[getScheduleKey(v.gate, v.targetDate)] : null;
      if (schedule && Number(schedule.availableCount) > 0) {
        availableVehicleCount += 1;
      }
    }

    if (availableVehicleCount > 0) {
      await chrome.action.setBadgeText({ text: String(availableVehicleCount) });
      await chrome.action.setBadgeBackgroundColor({ color: "#10b981" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch (_err) {
    // Rozet güncellemesi kritik değil
  }
}

function pruneOldData(
  vehicles,
  slotSchedules,
  endOfDayPrompted,
  slotNotifCooldown,
  lastNotifiedSignature,
  todayIso
) {
  const cutoffIso = addDaysIso(todayIso, -2);
  const vehicleIds = new Set();
  const referencedKeys = new Set();

  for (const v of Array.isArray(vehicles) ? vehicles : []) {
    if (!v) {
      continue;
    }
    vehicleIds.add(v.id);
    if (v.gate && v.targetDate) {
      referencedKeys.add(getScheduleKey(v.gate, v.targetDate));
    }
  }

  for (const key of Object.keys(slotSchedules)) {
    const parsed = parseScheduleKey(key);
    if (parsed && parsed.date < cutoffIso && !referencedKeys.has(key)) {
      delete slotSchedules[key];
    }
  }

  for (const vehId of Object.keys(endOfDayPrompted)) {
    if (!vehicleIds.has(vehId)) {
      delete endOfDayPrompted[vehId];
    }
  }

  if (lastNotifiedSignature) {
    for (const vehId of Object.keys(lastNotifiedSignature)) {
      if (!vehicleIds.has(vehId)) {
        delete lastNotifiedSignature[vehId];
      }
    }
  }

  const nowMs = Date.now();
  for (const [cdKey, ts] of Object.entries(slotNotifCooldown)) {
    if (typeof ts !== "number" || nowMs - ts >= SLOT_COOLDOWN_MS) {
      delete slotNotifCooldown[cdKey];
    }
  }
}

/* ============================================================================
 * Panel Sekme Yönetimi
 * ========================================================================== */

async function openOrFocusDashboard(vehicleId = null) {
  const baseUrl = chrome.runtime.getURL(DASHBOARD_PATH);
  const targetUrl = vehicleId
    ? `${baseUrl}?vehicleId=${encodeURIComponent(vehicleId)}`
    : baseUrl;

  try {
    const existingTabs = await chrome.tabs.query({
      url: [baseUrl, `${baseUrl}*`]
    });

    if (existingTabs.length > 0) {
      const targetTab = existingTabs[0];
      await chrome.tabs.update(targetTab.id, { active: true });

      if (chrome.windows && typeof targetTab.windowId === "number") {
        await chrome.windows.update(targetTab.windowId, { focused: true });
      }

      if (vehicleId) {
        try {
          await chrome.tabs.sendMessage(targetTab.id, {
            type: "FOCUS_VEHICLE",
            vehicleId
          });
        } catch (_err) {
          await chrome.tabs.update(targetTab.id, { url: targetUrl });
        }
      }
      return;
    }

    await chrome.tabs.create({ url: targetUrl });
  } catch (error) {
    console.error("[TirTakip][background] Panel sekmesi açılamadı:", error);
  }
}

/* ============================================================================
 * Alarm Zamanlayıcıları
 * ========================================================================== */

async function scheduleNextPoll() {
  const jitterSeconds = 60 + randomInt(5, 15); // 65 - 75 saniye
  const nextScanAt = new Date(Date.now() + jitterSeconds * 1000).toISOString();

  await chrome.alarms.create(POLL_ALARM, {
    delayInMinutes: jitterSeconds / 60
  });

  return nextScanAt;
}

function getNextMidnightPlus2SecMs() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2, 0).getTime();
}

async function scheduleMidnightAlarm() {
  const whenMs = getNextMidnightPlus2SecMs();
  await chrome.alarms.create(MIDNIGHT_ALARM, { when: whenMs });
  return new Date(whenMs).toISOString();
}

async function ensureMidnightAlarm() {
  const existing = await chrome.alarms.get(MIDNIGHT_ALARM);
  if (!existing) {
    await scheduleMidnightAlarm();
  }
}

async function ensureAlarms() {
  const existingWatchdog = await chrome.alarms.get(WATCHDOG_ALARM);
  if (!existingWatchdog) {
    await chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 5 });
  }

  const existingPoll = await chrome.alarms.get(POLL_ALARM);
  if (!existingPoll) {
    await scheduleNextPoll();
  }

  await ensureMidnightAlarm();
}

/* ============================================================================
 * Canlı Veri Çekme ve Fark (Diff) Motoru
 * ========================================================================== */

function createTypedError(code, message, status = 0) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function parseAvailabilityPayload(gate, date, data) {
  const slots = {};
  const slotDetails = {};

  for (const start of SLOT_STARTS) {
    slots[start] = "full";
    slotDetails[start] = {
      status: "full",
      reason: "full",
      remaining: 0,
      capacity: 0
    };
  }

  const gunKapasite = Number(data && data.gunKapasite) || 0;
  const gunKalan = Number(data && data.gunKalan) || 0;
  const gunAlinabilir = Number(data && data.gunAlinabilir) || 0;
  const isDayBookable = gunKalan > 0 && gunAlinabilir > 0;

  let availableCount = 0;
  const dilimler = Array.isArray(data && data.dilimler) ? data.dilimler : [];

  for (const item of dilimler) {
    let slotStart = typeof item.baslangic === "string" ? item.baslangic.trim() : "";
    if (!slotStart && typeof item.baslangicDakika === "number") {
      const h = String(Math.floor(item.baslangicDakika / 60)).padStart(2, "0");
      const m = String(item.baslangicDakika % 60).padStart(2, "0");
      slotStart = `${h}:${m}`;
    }

    if (!Object.prototype.hasOwnProperty.call(slots, slotStart)) {
      continue;
    }

    const capacity = Number(item.kapasite) || 0;
    const remaining = Number(item.kalan) || 0;
    const isClosed = item.kapali === true;
    const isOpen = item.acik === true;

    let status = "full";
    let reason = "full";

    if (isClosed) {
      reason = "closed";
    } else if (!isOpen) {
      reason = "past";
    } else if (!isDayBookable || remaining <= 0) {
      reason = "full";
    } else {
      status = "available";
      reason = "available";
      availableCount += 1;
    }

    slots[slotStart] = status;
    slotDetails[slotStart] = {
      status,
      reason,
      remaining,
      capacity
    };
  }

  return {
    gate,
    date,
    slots,
    slotDetails,
    gunKapasite,
    gunKalan,
    gunAlinabilir,
    dayOpened: isDayBookable && availableCount > 0,
    availableCount,
    source: "live",
    updatedAt: new Date().toISOString()
  };
}

function buildNotOpenYetSchedule(gate, date) {
  const slots = {};
  const slotDetails = {};

  for (const start of SLOT_STARTS) {
    slots[start] = "full";
    slotDetails[start] = {
      status: "full",
      reason: "not_open_yet",
      remaining: 0,
      capacity: 0
    };
  }

  return {
    gate,
    date,
    slots,
    slotDetails,
    gunKapasite: 0,
    gunKalan: 0,
    gunAlinabilir: 0,
    dayOpened: false,
    notOpenYet: true,
    availableCount: 0,
    source: "live",
    updatedAt: new Date().toISOString()
  };
}

async function fetchGateDateSchedule(gate, date) {
  const slug = GATE_SLUGS[gate];
  if (!slug) {
    throw createTypedError("INVALID_GATE", `Bilinmeyen sınır kapısı: ${gate}`);
  }

  const url = `${BASE_ORIGIN}/api/v1/randevu/musaitlik/${slug}?gun=${encodeURIComponent(date)}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json"
      },
      cache: "no-store",
      signal: controller.signal
    });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw createTypedError("TIMEOUT", "Sunucu 12 sn içinde yanıt vermedi.");
    }
    throw createTypedError(
      "NETWORK_ERROR",
      err && err.message ? err.message : "Ağ bağlantı hatası"
    );
  } finally {
    clearTimeout(timeoutId);
  }

  if (response.status === 429) {
    throw createTypedError("RATE_LIMITED", "Site hız sınırına (429) takıldı.", 429);
  }

  // Kayan takvimde henüz açılmamış ileri tarihler site tarafından HTTP 400/404 döner
  if (response.status === 400 || response.status === 404) {
    return buildNotOpenYetSchedule(gate, date);
  }

  const contentType = response.headers.get("content-type") || "";
  if (response.status === 403 || !contentType.toLowerCase().includes("application/json")) {
    throw createTypedError(
      "BLOCKED",
      "Site doğrulama veya erişim engeli döndürdü; otomatik tarama duraklatıldı.",
      response.status
    );
  }

  if (!response.ok) {
    throw createTypedError("HTTP_ERROR", `Sunucu yanıt hatası: HTTP ${response.status}`, response.status);
  }

  let data;
  try {
    data = await response.json();
  } catch (_err) {
    throw createTypedError("PARSE_ERROR", "Sunucu geçersiz JSON döndürdü.");
  }

  return parseAvailabilityPayload(gate, date, data);
}

function computeScheduleDiff(prevSchedule, nextSchedule) {
  if (!prevSchedule || prevSchedule.source !== "live") {
    return {
      isBaseline: true,
      newlyAvailableSlots: [],
      newlyOpenedDay: false,
      dayTransition: false
    };
  }

  const newlyAvailableSlots = [];
  for (const slotStart of SLOT_STARTS) {
    const prevState = prevSchedule.slots ? prevSchedule.slots[slotStart] : "full";
    const nextState = nextSchedule.slots[slotStart];
    if (prevState !== "available" && nextState === "available") {
      newlyAvailableSlots.push(slotStart);
    }
  }

  const prevCount = Number(prevSchedule.availableCount) || 0;
  const dayTransition = prevCount === 0 && nextSchedule.availableCount > 0;
  const newlyOpenedDay =
    (!prevSchedule.dayOpened || prevSchedule.notOpenYet === true) &&
    nextSchedule.dayOpened &&
    nextSchedule.availableCount > 0;

  return {
    isBaseline: false,
    newlyAvailableSlots,
    newlyOpenedDay,
    dayTransition
  };
}

function pruneNotificationMeta(metaMap) {
  const entries = Object.entries(metaMap || {});
  if (entries.length <= MAX_NOTIFICATION_META) {
    return metaMap || {};
  }
  entries.sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
  return Object.fromEntries(entries.slice(0, MAX_NOTIFICATION_META));
}

async function createDeterministicNotification(notificationId, options) {
  return new Promise((resolve) => {
    chrome.notifications.clear(notificationId, () => {
      void chrome.runtime.lastError;
      chrome.notifications.create(notificationId, options, (createdId) => {
        if (chrome.runtime.lastError) {
          console.warn("[TirTakip][notifications] Bildirim hatası:", chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        resolve(createdId || notificationId);
      });
    });
  });
}

/* ============================================================================
 * Tarama Döngüsü (Poll Cycle)
 * ========================================================================== */

async function runPollCycle({ trigger = "alarm", onlyKeys = null } = {}) {
  if (isPolling && Date.now() - pollStartedAt < STALE_SCAN_MS) {
    const current = await storageGet([STORAGE_KEYS.SYNC_STATUS]);
    return current[STORAGE_KEYS.SYNC_STATUS] || null;
  }

  isPolling = true;
  pollStartedAt = Date.now();
  let finalStatus = null;

  try {
    const stored = await storageGet([
      STORAGE_KEYS.VEHICLES,
      STORAGE_KEYS.SLOT_SCHEDULES,
      STORAGE_KEYS.SYNC_STATUS,
      STORAGE_KEYS.NOTIFICATION_META,
      STORAGE_KEYS.END_OF_DAY_PROMPTED,
      STORAGE_KEYS.BACKOFF_UNTIL,
      STORAGE_KEYS.BACKOFF_STREAK,
      STORAGE_KEYS.POLLING_PAUSED,
      STORAGE_KEYS.SCAN_LOG,
      STORAGE_KEYS.SLOT_NOTIF_COOLDOWN,
      STORAGE_KEYS.SIMULATED_BACKUPS,
      STORAGE_KEYS.LAST_NOTIFIED_SIGNATURE
    ]);

    const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
    const slotSchedules = { ...(stored[STORAGE_KEYS.SLOT_SCHEDULES] || {}) };
    const prevSync = stored[STORAGE_KEYS.SYNC_STATUS] || {};
    let notificationMeta = { ...(stored[STORAGE_KEYS.NOTIFICATION_META] || {}) };
    const endOfDayPrompted = { ...(stored[STORAGE_KEYS.END_OF_DAY_PROMPTED] || {}) };
    let backoffUntil = Number(stored[STORAGE_KEYS.BACKOFF_UNTIL]) || 0;
    let backoffStreak = Number(stored[STORAGE_KEYS.BACKOFF_STREAK]) || 0;
    const pollingPaused = Boolean(stored[STORAGE_KEYS.POLLING_PAUSED]);
    let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];
    const slotNotifCooldown = { ...(stored[STORAGE_KEYS.SLOT_NOTIF_COOLDOWN] || {}) };
    const simulatedBackups = { ...(stored[STORAGE_KEYS.SIMULATED_BACKUPS] || {}) };
    const lastNotifiedSignature = { ...(stored[STORAGE_KEYS.LAST_NOTIFIED_SIGNATURE] || {}) };

    const todayIso = getTodayIso();
    const now = new Date();
    const hasRealVehicles = vehicles.some((v) => !isDemoVehicle(v));

    if (pollingPaused && (trigger === "alarm" || trigger === "midnight")) {
      const nextScanAt = await scheduleNextPoll();
      finalStatus = {
        state: "paused",
        message: "Otomatik tarama duraklatıldı",
        lastScanAt: prevSync.lastScanAt || null,
        nextScanAt,
        backoffUntil,
        scannedPairs: prevSync.scannedPairs || 0
      };
      await storageSet({ [STORAGE_KEYS.SYNC_STATUS]: finalStatus });
      await updateActionBadge(vehicles, slotSchedules, finalStatus, true);
      return finalStatus;
    }

    // Tüm tetikleyicilerde (manual dahil) aktif 429/403 bekleme süresine kesinlikle uy
    if (backoffUntil > Date.now()) {
      const nextScanAt = await scheduleNextPoll();
      finalStatus = {
        ...prevSync,
        state: prevSync.state === "blocked" ? "blocked" : "rate_limited",
        message: `Hız sınırı beklemesi aktif (${formatRemainingBackoff(backoffUntil)} kaldı).`,
        backoffUntil,
        nextScanAt
      };
      await storageSet({ [STORAGE_KEYS.SYNC_STATUS]: finalStatus });
      await updateActionBadge(vehicles, slotSchedules, finalStatus, pollingPaused);
      return finalStatus;
    }

    // Benzersiz (Kapı, Tarih) çiftlerini topla (gerçek araç varsa demo araçları canlı taramadan hariç tut)
    const pairSet = new Set();
    for (const vehicle of vehicles) {
      if (!vehicle || !GATE_SLUGS[vehicle.gate] || !vehicle.targetDate) {
        continue;
      }
      if (hasRealVehicles && isDemoVehicle(vehicle)) {
        continue;
      }
      if (vehicle.targetDate < todayIso) {
        continue;
      }
      const key = getScheduleKey(vehicle.gate, vehicle.targetDate);
      if (Array.isArray(onlyKeys) && !onlyKeys.includes(key)) {
        continue;
      }

      const existing = slotSchedules[key];
      // Arka plan alarmında aktif test simülasyonunu sessizce ezme
      if (trigger !== "manual" && existing && existing.source === "simulated") {
        continue;
      }

      // Yakın zamanda güncellenen çiftler için gereksiz isteği atla (manual ve midnight her zaman taze çeker)
      if (
        trigger !== "manual" &&
        trigger !== "midnight" &&
        existing &&
        existing.source === "live" &&
        existing.updatedAt
      ) {
        const ageMs = Date.now() - Date.parse(existing.updatedAt);
        const isMidnightWindow = now.getHours() === 0 && now.getMinutes() < 15;
        const ttl = existing.notOpenYet && !isMidnightWindow ? NOT_OPEN_REFRESH_MS : MIN_PAIR_REFRESH_MS;
        if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < ttl) {
          continue;
        }
      }

      pairSet.add(key);
    }

    const pairsToScan = Array.from(pairSet);

    if (pairsToScan.length === 0 && trigger !== "manual") {
      const nextScanAt = await scheduleNextPoll();
      finalStatus = {
        ...prevSync,
        state: prevSync.state || "ok",
        nextScanAt
      };
      await storageSet({ [STORAGE_KEYS.SYNC_STATUS]: finalStatus });
      await updateActionBadge(vehicles, slotSchedules, finalStatus, pollingPaused);
      return finalStatus;
    }

    await storageSet({
      [STORAGE_KEYS.SYNC_STATUS]: {
        state: "scanning",
        message: "Canlı veriler taranıyor...",
        startedAt: now.toISOString(),
        lastScanAt: prevSync.lastScanAt || null,
        nextScanAt: prevSync.nextScanAt || null,
        scannedPairs: pairsToScan.length
      }
    });

    let abortReason = null;
    let fetchErrorMessage = null;
    let successCount = 0;
    let notOpenCount = 0;
    const becameFullSlotsByPair = {};

    for (let i = 0; i < pairsToScan.length; i += 1) {
      const key = pairsToScan[i];
      const parsed = parseScheduleKey(key);
      if (!parsed) {
        continue;
      }

      try {
        const nextSchedule = await fetchGateDateSchedule(parsed.gate, parsed.date);
        const prevSchedule = slotSchedules[key];
        const diff = computeScheduleDiff(prevSchedule, nextSchedule);

        slotSchedules[key] = nextSchedule;
        if (simulatedBackups[key]) {
          delete simulatedBackups[key];
        }
        successCount += 1;
        if (nextSchedule.notOpenYet) {
          notOpenCount += 1;
        }

        const fullSet = new Set();
        for (const slotStart of SLOT_STARTS) {
          if (nextSchedule.slots[slotStart] !== "available") {
            fullSet.add(slotStart);
          }
        }
        becameFullSlotsByPair[key] = fullSet;

        const matchingVehicles = vehicles.filter(
          (v) => v.gate === parsed.gate && v.targetDate === parsed.date
        );

        // Boş saat yoksa imza önbelleğini sıfırla (sonraki 0 -> 1 geçişi temiz tetiklensin)
        if (nextSchedule.availableCount === 0) {
          for (const vehicle of matchingVehicles) {
            delete lastNotifiedSignature[vehicle.id];
          }
        }

        // Durum Değişikliği (State-Change 0 -> 1 veya yeni açılan slot) kontrolü
        if (
          !diff.isBaseline &&
          (diff.newlyAvailableSlots.length > 0 || diff.newlyOpenedDay || diff.dayTransition)
        ) {
          const prevCount = prevSchedule ? Number(prevSchedule.availableCount) || 0 : 0;
          scanLog = appendScanLog(
            scanLog,
            "diff",
            `${parsed.gate} ${parsed.date}: ${prevCount} → ${nextSchedule.availableCount} boş saat`
          );

          const nowMs = Date.now();
          const currentOpenSlots = SLOT_STARTS.filter((s) => nextSchedule.slots[s] === "available");
          const currentOpenCsv = currentOpenSlots.join(",");

          for (const vehicle of matchingVehicles) {
            const currentSignature = `${vehicle.targetDate}|${currentOpenCsv}`;
            if (lastNotifiedSignature[vehicle.id] === currentSignature) {
              continue;
            }

            const eligibleSlots = diff.newlyAvailableSlots.filter((slotStart) => {
              const cdKey = `${vehicle.id}|${vehicle.targetDate}|${slotStart}`;
              const lastTs = Number(slotNotifCooldown[cdKey]) || 0;
              return nowMs - lastTs >= SLOT_COOLDOWN_MS;
            });

            if (eligibleSlots.length === 0 && !diff.newlyOpenedDay && !diff.dayTransition) {
              continue;
            }

            for (const slotStart of eligibleSlots) {
              slotNotifCooldown[`${vehicle.id}|${vehicle.targetDate}|${slotStart}`] = nowMs;
            }
            lastNotifiedSignature[vehicle.id] = currentSignature;

            const previewList = eligibleSlots.length > 0 ? eligibleSlots : currentOpenSlots;
            const slotPreview = previewList.slice(0, 4).join(", ");
            const contextSuffix = diff.newlyOpenedDay
              ? " (Yeni gün açıldı)"
              : slotPreview
                ? ` (${slotPreview})`
                : "";

            const notifId = `slot_avail_${vehicle.id}`;
            const createdId = await createDeterministicNotification(notifId, {
              type: "basic",
              iconUrl: chrome.runtime.getURL("icons/icon128.png"),
              title: "Tır Parkı Randevu Bulundu",
              message: `${vehicle.plate} için boş ${nextSchedule.availableCount} randevu var, git`,
              contextMessage: `${vehicle.gate} · ${vehicle.targetDate}${contextSuffix}`,
              requireInteraction: true
            });

            if (createdId) {
              notificationMeta[createdId] = {
                type: "slot_available",
                vehicleId: vehicle.id,
                targetDate: vehicle.targetDate,
                createdAt: nowMs
              };
              scanLog = appendScanLog(
                scanLog,
                "notif",
                `${vehicle.plate} (${vehicle.gate}) için ${nextSchedule.availableCount} boş saat bildirildi`
              );
            }
          }
        }
      } catch (err) {
        if (err && (err.code === "RATE_LIMITED" || err.code === "BLOCKED")) {
          abortReason = err;
          break;
        }
        fetchErrorMessage = err && err.message ? err.message : "Ağ bağlantı hatası";
        console.warn(`[TirTakip][poll] ${key} tarama hatası:`, fetchErrorMessage);
      }

      if (i < pairsToScan.length - 1) {
        await sleep(REQUEST_SPACING_MS + randomInt(0, REQUEST_JITTER_MS));
      }
    }

    // Yarış durumuna karşı en güncel openedSlots kaydını okuyup yalnızca dolu olanları temizle
    const latestOpenedRes = await storageGet([STORAGE_KEYS.OPENED_SLOTS]);
    const openedSlots = { ...(latestOpenedRes[STORAGE_KEYS.OPENED_SLOTS] || {}) };

    for (const [pairKey, fullSet] of Object.entries(becameFullSlotsByPair)) {
      const parsed = parseScheduleKey(pairKey);
      if (!parsed) {
        continue;
      }
      const matchingVehicles = vehicles.filter(
        (v) => v.gate === parsed.gate && v.targetDate === parsed.date
      );
      for (const vehicle of matchingVehicles) {
        for (const slotStart of fullSet) {
          const openedKey = `${vehicle.id}|${slotStart}`;
          if (openedSlots[openedKey]) {
            delete openedSlots[openedKey];
          }
        }
      }
    }

    // Gün sonu ("Ertesi Gün") kontrolü (yalnızca tam taramalarda)
    if (!Array.isArray(onlyKeys)) {
      const currentHour = now.getHours();
      for (const vehicle of vehicles) {
        if (!vehicle || !vehicle.targetDate) {
          continue;
        }
        if (hasRealVehicles && isDemoVehicle(vehicle)) {
          continue;
        }

        const isEndOfDay =
          vehicle.targetDate < todayIso ||
          (vehicle.targetDate === todayIso && currentHour >= 22);

        if (!isEndOfDay) {
          continue;
        }

        if (endOfDayPrompted[vehicle.id] === vehicle.targetDate) {
          continue;
        }

        const key = getScheduleKey(vehicle.gate, vehicle.targetDate);
        const schedule = slotSchedules[key];
        const availableCount =
          vehicle.targetDate < todayIso
            ? 0
            : schedule && schedule.source === "live"
              ? schedule.availableCount
              : null;

        if (availableCount !== 0) {
          continue;
        }

        const hasOpenedSlot = SLOT_STARTS.some(
          (slotStart) => Boolean(openedSlots[`${vehicle.id}|${slotStart}`])
        );
        if (hasOpenedSlot) {
          continue;
        }

        endOfDayPrompted[vehicle.id] = vehicle.targetDate;
        const candidateNext = addOneDay(vehicle.targetDate);
        const nextDate = candidateNext < todayIso ? todayIso : candidateNext;

        const notifId = `next_day_${vehicle.id}`;
        const createdId = await createDeterministicNotification(notifId, {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title: `${vehicle.plate} · Gün Sonu`,
          message: "Yeni güne randevu ister misin?",
          contextMessage: `${vehicle.gate} · ${vehicle.targetDate} → ${nextDate}`,
          buttons: [{ title: "Kabul" }, { title: "Red" }],
          requireInteraction: true
        });

        if (createdId) {
          notificationMeta[createdId] = {
            type: "next_day",
            vehicleId: vehicle.id,
            targetDate: vehicle.targetDate,
            createdAt: Date.now()
          };
          scanLog = appendScanLog(
            scanLog,
            "notif",
            `${vehicle.plate} için gün sonu sorusu gönderildi (${vehicle.targetDate} → ${nextDate})`
          );
        }
      }
    }

    const nextScanAt = await scheduleNextPoll();
    notificationMeta = pruneNotificationMeta(notificationMeta);
    pruneOldData(
      vehicles,
      slotSchedules,
      endOfDayPrompted,
      slotNotifCooldown,
      lastNotifiedSignature,
      todayIso
    );

    if (abortReason) {
      backoffStreak += 1;
      const waitMs = getBackoffDurationMs(backoffStreak);
      backoffUntil = Date.now() + waitMs;
      const backoffMsg =
        abortReason.code === "RATE_LIMITED"
          ? `Site hız sınırına (429) takıldı; ${formatRemainingBackoff(backoffUntil)} bekleniyor.`
          : `${abortReason.message} (${formatRemainingBackoff(backoffUntil)} bekleme)`;
      scanLog = appendScanLog(scanLog, "error", backoffMsg);
      finalStatus = {
        state: abortReason.code === "RATE_LIMITED" ? "rate_limited" : "blocked",
        message: backoffMsg,
        lastScanAt: prevSync.lastScanAt || null,
        nextScanAt,
        backoffUntil,
        scannedPairs: successCount
      };
    } else if (pairsToScan.length > 0 && successCount === 0 && fetchErrorMessage) {
      backoffUntil = 0;
      backoffStreak = 0;
      finalStatus = {
        state: "error",
        message: fetchErrorMessage,
        lastScanAt: prevSync.lastScanAt || null,
        nextScanAt,
        backoffUntil: 0,
        scannedPairs: 0
      };
      scanLog = appendScanLog(scanLog, "error", `Tarama hatası: ${fetchErrorMessage}`);
    } else {
      backoffUntil = 0;
      backoffStreak = 0;
      finalStatus = {
        state: "ok",
        message: "Canlı veri güncel",
        lastScanAt: new Date().toISOString(),
        nextScanAt,
        backoffUntil: 0,
        scannedPairs: successCount
      };
      if (trigger === "manual" || trigger === "rollover" || trigger === "midnight" || successCount > 0) {
        const prefix =
          trigger === "manual"
            ? "Manuel tarama"
            : trigger === "rollover"
              ? "Gün geçiş taraması"
              : trigger === "midnight"
                ? "00:00 yeni gün taraması"
                : "Otomatik tarama";
        const notOpenSuffix = notOpenCount > 0 ? ` (${notOpenCount} tarih takvimde henüz açılmadı)` : "";
        scanLog = appendScanLog(scanLog, "poll", `${prefix}: ${successCount}/${pairsToScan.length} kapı-tarih güncellendi${notOpenSuffix}`);
      }
    }

    await storageSet({
      [STORAGE_KEYS.SLOT_SCHEDULES]: slotSchedules,
      [STORAGE_KEYS.OPENED_SLOTS]: openedSlots,
      [STORAGE_KEYS.NOTIFICATION_META]: notificationMeta,
      [STORAGE_KEYS.END_OF_DAY_PROMPTED]: endOfDayPrompted,
      [STORAGE_KEYS.BACKOFF_UNTIL]: backoffUntil,
      [STORAGE_KEYS.BACKOFF_STREAK]: backoffStreak,
      [STORAGE_KEYS.SYNC_STATUS]: finalStatus,
      [STORAGE_KEYS.SCAN_LOG]: scanLog,
      [STORAGE_KEYS.SLOT_NOTIF_COOLDOWN]: slotNotifCooldown,
      [STORAGE_KEYS.SIMULATED_BACKUPS]: simulatedBackups,
      [STORAGE_KEYS.LAST_NOTIFIED_SIGNATURE]: lastNotifiedSignature
    });

    await updateActionBadge(vehicles, slotSchedules, finalStatus, pollingPaused);
    return finalStatus;
  } finally {
    isPolling = false;
    pollStartedAt = 0;
  }
}

/* ============================================================================
 * 00:00:02 Yeni Gün Tetikleyicisi (Cron Job)
 * ========================================================================== */

async function runMidnightNewDayCheck({ force = false } = {}) {
  try {
    const initial = await storageGet([
      STORAGE_KEYS.MIDNIGHT_WATCH,
      STORAGE_KEYS.LAST_MIDNIGHT_RUN,
      STORAGE_KEYS.BACKOFF_UNTIL,
      STORAGE_KEYS.POLLING_PAUSED,
      STORAGE_KEYS.SCAN_LOG
    ]);

    const midnightWatch = initial[STORAGE_KEYS.MIDNIGHT_WATCH] || {
      enabled: true,
      gates: ["Hamzabeyli", "Cilvegözü"]
    };
    const todayIso = getTodayIso();
    const pollingPaused = Boolean(initial[STORAGE_KEYS.POLLING_PAUSED]);
    const backoffUntil = Number(initial[STORAGE_KEYS.BACKOFF_UNTIL]) || 0;

    if (!force && (!midnightWatch.enabled || pollingPaused)) {
      return { ok: true, skipped: true };
    }

    if (!force && initial[STORAGE_KEYS.LAST_MIDNIGHT_RUN] === todayIso) {
      return { ok: true, alreadyRan: true };
    }

    if (backoffUntil > Date.now()) {
      return {
        ok: false,
        error: `Hız sınırı beklemesi aktif (${formatRemainingBackoff(backoffUntil)} kaldı).`
      };
    }

    let initLog = Array.isArray(initial[STORAGE_KEYS.SCAN_LOG]) ? [...initial[STORAGE_KEYS.SCAN_LOG]] : [];
    initLog = appendScanLog(
      initLog,
      "poll",
      force ? "[TEST] 00:00:02 yeni gün kontrolü manuel başlatıldı" : "00:00:02 yeni gün kontrolü başlatıldı"
    );
    const initUpdate = {
      [STORAGE_KEYS.SCAN_LOG]: initLog
    };
    if (!force) {
      initUpdate[STORAGE_KEYS.LAST_MIDNIGHT_RUN] = todayIso;
    }
    await storageSet(initUpdate);

    // Adım A: Takipteki araçların (önceden açılmamış tarihler dahil) durumunu hemen tazele
    await runPollCycle({ trigger: "midnight" });

    if (isPolling && Date.now() - pollStartedAt < STALE_SCAN_MS) {
      return {
        ok: false,
        error: "Arka plan taraması sürüyor, birkaç saniye sonra tekrar deneyin."
      };
    }

    // Adım B: Kayan takvimde yeni açılan ufuk günlerini (+3 ve +4 gün) kontrol et
    const stored = await storageGet([
      STORAGE_KEYS.SLOT_SCHEDULES,
      STORAGE_KEYS.BACKOFF_UNTIL,
      STORAGE_KEYS.BACKOFF_STREAK,
      STORAGE_KEYS.NOTIFICATION_META,
      STORAGE_KEYS.SCAN_LOG,
      STORAGE_KEYS.VEHICLES,
      STORAGE_KEYS.SYNC_STATUS,
      STORAGE_KEYS.POLLING_PAUSED
    ]);

    let postBackoff = Number(stored[STORAGE_KEYS.BACKOFF_UNTIL]) || 0;
    let backoffStreak = Number(stored[STORAGE_KEYS.BACKOFF_STREAK]) || 0;
    if (postBackoff > Date.now()) {
      return {
        ok: false,
        error: `Hız sınırı beklemesi aktif (${formatRemainingBackoff(postBackoff)} kaldı).`
      };
    }

    if (!midnightWatch.enabled && !force) {
      return { ok: true, skipped: true };
    }

    const slotSchedules = { ...(stored[STORAGE_KEYS.SLOT_SCHEDULES] || {}) };
    let notificationMeta = { ...(stored[STORAGE_KEYS.NOTIFICATION_META] || {}) };
    let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];
    const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
    const prevSync = stored[STORAGE_KEYS.SYNC_STATUS] || {};
    const watchGates = Array.isArray(midnightWatch.gates) && midnightWatch.gates.length > 0
      ? midnightWatch.gates
      : ["Hamzabeyli", "Cilvegözü"];
    const horizonDates = [addDaysIso(todayIso, 4), addDaysIso(todayIso, 3)];

    let openedCount = 0;
    let abortErr = null;

    isPolling = true;
    pollStartedAt = Date.now();
    try {
      outerLoop:
      for (const probeDate of horizonDates) {
        for (const gate of watchGates) {
          const slug = GATE_SLUGS[gate];
          if (!slug) {
            continue;
          }

          const key = getScheduleKey(gate, probeDate);
          const prev = slotSchedules[key];

          // Son 60 sn içinde zaten çekildiyse tekrar istek atma
          if (!force && prev && prev.source === "live" && prev.updatedAt) {
            const ageMs = Date.now() - Date.parse(prev.updatedAt);
            if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 60 * 1000) {
              continue;
            }
          }

          try {
            const sched = await fetchGateDateSchedule(gate, probeDate);
            slotSchedules[key] = sched;

            const wasUnopened = !prev || prev.notOpenYet === true || !prev.dayOpened;
            if (!sched.notOpenYet && sched.availableCount > 0 && (wasUnopened || force)) {
              openedCount += 1;
              const notifId = `new_day_${slug}_${probeDate}`;
              const createdId = await createDeterministicNotification(notifId, {
                type: "basic",
                iconUrl: chrome.runtime.getURL("icons/icon128.png"),
                title: force ? "Yeni Gün Açıldı (00:00) [TEST]" : "Yeni Gün Açıldı (00:00)",
                message: `${gate} · ${probeDate} için boş ${sched.availableCount} randevu açıldı, git`,
                contextMessage: "Takvimde yeni gün kontrolü",
                requireInteraction: true
              });

              if (createdId) {
                notificationMeta[createdId] = {
                  type: "new_day",
                  gate,
                  targetDate: probeDate,
                  createdAt: Date.now()
                };
              }
              scanLog = appendScanLog(
                scanLog,
                "notif",
                `00:00 yeni gün: ${gate} · ${probeDate} için ${sched.availableCount} boş saat bulundu`
              );
            }
          } catch (err) {
            if (err && (err.code === "RATE_LIMITED" || err.code === "BLOCKED")) {
              abortErr = err;
              break outerLoop;
            }
          }

          await sleep(REQUEST_SPACING_MS);
        }
      }
    } finally {
      isPolling = false;
      pollStartedAt = 0;
    }

    notificationMeta = pruneNotificationMeta(notificationMeta);
    let finalSync = prevSync;

    if (abortErr) {
      backoffStreak += 1;
      const waitMs = getBackoffDurationMs(backoffStreak);
      postBackoff = Date.now() + waitMs;
      const backoffMsg =
        abortErr.code === "RATE_LIMITED"
          ? `Site hız sınırına (429) takıldı; ${formatRemainingBackoff(postBackoff)} bekleniyor.`
          : `${abortErr.message} (${formatRemainingBackoff(postBackoff)} bekleme)`;
      scanLog = appendScanLog(scanLog, "error", backoffMsg);
      finalSync = {
        ...prevSync,
        state: abortErr.code === "RATE_LIMITED" ? "rate_limited" : "blocked",
        message: backoffMsg,
        backoffUntil: postBackoff
      };
    } else if (openedCount === 0) {
      scanLog = appendScanLog(
        scanLog,
        "poll",
        "00:00 yeni gün kontrolü tamamlandı: ufuk tarihlerde yeni boşluk yok"
      );
    }

    await storageSet({
      [STORAGE_KEYS.SLOT_SCHEDULES]: slotSchedules,
      [STORAGE_KEYS.NOTIFICATION_META]: notificationMeta,
      [STORAGE_KEYS.SCAN_LOG]: scanLog,
      [STORAGE_KEYS.BACKOFF_UNTIL]: postBackoff,
      [STORAGE_KEYS.BACKOFF_STREAK]: backoffStreak,
      [STORAGE_KEYS.SYNC_STATUS]: finalSync
    });
    await updateActionBadge(vehicles, slotSchedules, finalSync, Boolean(stored[STORAGE_KEYS.POLLING_PAUSED]));

    if (abortErr) {
      return { ok: false, error: finalSync.message };
    }
    return { ok: true, openedCount };
  } finally {
    await scheduleMidnightAlarm();
  }
}

/* ============================================================================
 * Test & Simülasyon Yardımcıları
 * ========================================================================== */

function buildSimulatedSchedule(gate, date) {
  const slots = {};
  const slotDetails = {};
  const nowHour = new Date().getHours();
  const simulatedSlots =
    date === getTodayIso() && nowHour >= 18
      ? ["22:30", "23:00", "23:30"]
      : ["10:00", "14:30", "18:00"];
  const openSet = new Set(simulatedSlots);

  for (const start of SLOT_STARTS) {
    const isOpen = openSet.has(start);
    slots[start] = isOpen ? "available" : "full";
    slotDetails[start] = {
      status: isOpen ? "available" : "full",
      reason: isOpen ? "available" : "full",
      remaining: isOpen ? 2 : 0,
      capacity: 15
    };
  }

  return {
    simulatedSlots,
    schedule: {
      gate,
      date,
      slots,
      slotDetails,
      gunKapasite: 720,
      gunKalan: 6,
      gunAlinabilir: 6,
      dayOpened: true,
      availableCount: simulatedSlots.length,
      source: "simulated",
      updatedAt: new Date().toISOString()
    }
  };
}

async function createPendingSelectionTab(selection) {
  const slug = GATE_SLUGS[selection.gate];
  if (!slug) {
    throw new Error("Geçersiz sınır kapısı");
  }

  const targetUrl = `${BASE_ORIGIN}/randevu/al?park=${slug}&lang=tr`;
  const tab = await chrome.tabs.create({ url: targetUrl, active: true });

  const stored = await storageGet([STORAGE_KEYS.PENDING_SELECTIONS]);
  const pending = { ...(stored[STORAGE_KEYS.PENDING_SELECTIONS] || {}) };
  const now = Date.now();

  for (const [k, v] of Object.entries(pending)) {
    if (!v || now - (v.createdAt || 0) > PENDING_SELECTION_PRUNE_MS) {
      delete pending[k];
    }
  }

  pending[String(tab.id)] = {
    ...selection,
    createdAt: now
  };

  await storageSet({ [STORAGE_KEYS.PENDING_SELECTIONS]: pending });
  return tab.id;
}

/* ============================================================================
 * Bildirim ve Mesaj Dinleyicileri
 * ========================================================================== */

chrome.notifications.onClicked.addListener(async (notificationId) => {
  try {
    const stored = await storageGet([
      STORAGE_KEYS.NOTIFICATION_META,
      STORAGE_KEYS.VEHICLES
    ]);
    const metaMap = stored[STORAGE_KEYS.NOTIFICATION_META] || {};
    const meta = metaMap[notificationId];
    const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];

    chrome.notifications.clear(notificationId);
    if (meta && meta.vehicleId) {
      await openOrFocusDashboard(meta.vehicleId);
      return;
    }

    if (meta && meta.type === "new_day" && meta.gate) {
      const matched =
        vehicles.find((v) => v && v.gate === meta.gate && v.targetDate === meta.targetDate) ||
        vehicles.find((v) => v && v.gate === meta.gate && !isDemoVehicle(v)) ||
        vehicles.find((v) => v && v.gate === meta.gate);
      if (matched && matched.id) {
        await openOrFocusDashboard(matched.id);
        return;
      }
    }

    await openOrFocusDashboard();
  } catch (err) {
    console.error("[TirTakip][notifications] Tıklama hatası:", err);
  }
});

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
  try {
    const stored = await storageGet([
      STORAGE_KEYS.NOTIFICATION_META,
      STORAGE_KEYS.VEHICLES,
      STORAGE_KEYS.OPENED_SLOTS,
      STORAGE_KEYS.SCAN_LOG
    ]);
    const metaMap = stored[STORAGE_KEYS.NOTIFICATION_META] || {};
    const meta = metaMap[notificationId];
    let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];

    chrome.notifications.clear(notificationId);

    if (!meta || meta.type !== "next_day") {
      return;
    }

    const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
    const vehicle = vehicles.find((v) => v.id === meta.vehicleId);

    if (buttonIndex !== 0) {
      if (vehicle) {
        scanLog = appendScanLog(scanLog, "rollover", `${vehicle.plate} ertesi gün geçişi reddedildi`);
        await storageSet({ [STORAGE_KEYS.SCAN_LOG]: scanLog });
      }
      return;
    }

    if (!vehicle) {
      return;
    }

    const openedSlots = { ...(stored[STORAGE_KEYS.OPENED_SLOTS] || {}) };
    const todayIso = getTodayIso();
    const candidateNext = addOneDay(vehicle.targetDate);
    const nextDate = candidateNext < todayIso ? todayIso : candidateNext;

    const prevDate = vehicle.targetDate;
    vehicle.targetDate = nextDate;
    vehicle.updatedAt = new Date().toISOString();

    const prefix = `${vehicle.id}|`;
    for (const key of Object.keys(openedSlots)) {
      if (key.startsWith(prefix)) {
        delete openedSlots[key];
      }
    }

    scanLog = appendScanLog(
      scanLog,
      "rollover",
      `${vehicle.plate} tarihi Kabul ile güncellendi (${prevDate} → ${nextDate})`
    );

    await storageSet({
      [STORAGE_KEYS.VEHICLES]: vehicles,
      [STORAGE_KEYS.OPENED_SLOTS]: openedSlots,
      [STORAGE_KEYS.SCAN_LOG]: scanLog
    });

    await runPollCycle({
      trigger: "rollover",
      onlyKeys: [getScheduleKey(vehicle.gate, nextDate)]
    });
  } catch (err) {
    console.error("[TirTakip][notifications] Buton işlem hatası:", err);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  if (message.type === "OPEN_BOOKING_SLOT") {
    (async () => {
      try {
        const tabId = await createPendingSelectionTab({
          vehicleId: message.vehicleId,
          plate: message.plate,
          gate: message.gate,
          date: message.date,
          slotStart: message.slotStart
        });
        sendResponse({ ok: true, tabId });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Sekme açılamadı" });
      }
    })();
    return true;
  }

  if (message.type === "GET_PENDING_SELECTION") {
    (async () => {
      try {
        const tabId = sender && sender.tab && typeof sender.tab.id === "number"
          ? String(sender.tab.id)
          : null;

        if (!tabId) {
          sendResponse({ selection: null });
          return;
        }

        const stored = await storageGet([STORAGE_KEYS.PENDING_SELECTIONS]);
        const pending = { ...(stored[STORAGE_KEYS.PENDING_SELECTIONS] || {}) };
        const entry = pending[tabId];

        if (!entry) {
          sendResponse({ selection: null });
          return;
        }

        delete pending[tabId];
        await storageSet({ [STORAGE_KEYS.PENDING_SELECTIONS]: pending });

        if (Date.now() - (entry.createdAt || 0) > PENDING_SELECTION_TTL_MS) {
          sendResponse({ selection: null });
          return;
        }

        sendResponse({ selection: entry });
      } catch (_err) {
        sendResponse({ selection: null });
      }
    })();
    return true;
  }

  if (message.type === "TRIGGER_MANUAL_SCAN") {
    (async () => {
      try {
        const syncStatus = await runPollCycle({ trigger: "manual" });
        sendResponse({ ok: true, syncStatus });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err && err.message ? err.message : "Tarama başarısız"
        });
      }
    })();
    return true;
  }

  if (message.type === "SET_POLLING_PAUSED") {
    (async () => {
      try {
        const paused = Boolean(message.paused);
        const stored = await storageGet([
          STORAGE_KEYS.VEHICLES,
          STORAGE_KEYS.SLOT_SCHEDULES,
          STORAGE_KEYS.SYNC_STATUS,
          STORAGE_KEYS.SCAN_LOG
        ]);
        const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
        const slotSchedules = stored[STORAGE_KEYS.SLOT_SCHEDULES] || {};
        const prevSync = stored[STORAGE_KEYS.SYNC_STATUS] || {};
        let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];

        scanLog = appendScanLog(
          scanLog,
          "poll",
          paused ? "Otomatik tarama kullanıcı tarafından duraklatıldı" : "Otomatik tarama yeniden başlatıldı"
        );

        let nextSync = prevSync;
        if (paused) {
          nextSync = {
            ...prevSync,
            state: "paused",
            message: "Otomatik tarama duraklatıldı"
          };
        }

        await storageSet({
          [STORAGE_KEYS.POLLING_PAUSED]: paused,
          [STORAGE_KEYS.SYNC_STATUS]: nextSync,
          [STORAGE_KEYS.SCAN_LOG]: scanLog
        });
        await updateActionBadge(vehicles, slotSchedules, nextSync, paused);

        if (!paused) {
          const updatedSync = await runPollCycle({ trigger: "manual" });
          sendResponse({ ok: true, paused, syncStatus: updatedSync });
          return;
        }

        sendResponse({ ok: true, paused, syncStatus: nextSync });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Durum güncellenemedi" });
      }
    })();
    return true;
  }

  if (message.type === "SIMULATE_AVAILABILITY") {
    (async () => {
      try {
        const stored = await storageGet([
          STORAGE_KEYS.VEHICLES,
          STORAGE_KEYS.SLOT_SCHEDULES,
          STORAGE_KEYS.NOTIFICATION_META,
          STORAGE_KEYS.SCAN_LOG,
          STORAGE_KEYS.SYNC_STATUS,
          STORAGE_KEYS.POLLING_PAUSED,
          STORAGE_KEYS.SIMULATED_BACKUPS
        ]);
        const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
        const vehicle = vehicles.find((v) => v.id === message.vehicleId) || vehicles[0];
        if (!vehicle) {
          sendResponse({ ok: false, error: "Simülasyon için önce en az bir araç ekleyin." });
          return;
        }

        const slotSchedules = { ...(stored[STORAGE_KEYS.SLOT_SCHEDULES] || {}) };
        const simulatedBackups = { ...(stored[STORAGE_KEYS.SIMULATED_BACKUPS] || {}) };
        let notificationMeta = { ...(stored[STORAGE_KEYS.NOTIFICATION_META] || {}) };
        let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];

        const simKey = getScheduleKey(vehicle.gate, vehicle.targetDate);
        if (slotSchedules[simKey] && slotSchedules[simKey].source !== "simulated") {
          simulatedBackups[simKey] = slotSchedules[simKey];
        }

        const built = buildSimulatedSchedule(vehicle.gate, vehicle.targetDate);
        slotSchedules[simKey] = built.schedule;

        const slotPreview = built.simulatedSlots.join(", ");
        const notifId = `slot_avail_${vehicle.id}`;
        const createdId = await createDeterministicNotification(notifId, {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title: "Tır Parkı Randevu Bulundu [TEST]",
          message: `${vehicle.plate} için boş ${built.simulatedSlots.length} randevu var, git`,
          contextMessage: `${vehicle.gate} · ${vehicle.targetDate} (${slotPreview})`,
          requireInteraction: true
        });

        if (createdId) {
          notificationMeta[createdId] = {
            type: "slot_available",
            vehicleId: vehicle.id,
            targetDate: vehicle.targetDate,
            createdAt: Date.now()
          };
        }
        notificationMeta = pruneNotificationMeta(notificationMeta);
        scanLog = appendScanLog(scanLog, "sim", `[TEST] ${vehicle.plate} için ${built.simulatedSlots.length} boş saat simüle edildi`);

        await storageSet({
          [STORAGE_KEYS.SLOT_SCHEDULES]: slotSchedules,
          [STORAGE_KEYS.SIMULATED_BACKUPS]: simulatedBackups,
          [STORAGE_KEYS.NOTIFICATION_META]: notificationMeta,
          [STORAGE_KEYS.SCAN_LOG]: scanLog
        });
        await updateActionBadge(
          vehicles,
          slotSchedules,
          stored[STORAGE_KEYS.SYNC_STATUS],
          Boolean(stored[STORAGE_KEYS.POLLING_PAUSED])
        );

        sendResponse({ ok: true, plate: vehicle.plate, slots: built.simulatedSlots });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Simülasyon başarısız" });
      }
    })();
    return true;
  }

  if (message.type === "CLEAR_SIMULATION") {
    (async () => {
      try {
        const stored = await storageGet([
          STORAGE_KEYS.VEHICLES,
          STORAGE_KEYS.SLOT_SCHEDULES,
          STORAGE_KEYS.SIMULATED_BACKUPS,
          STORAGE_KEYS.OPENED_SLOTS,
          STORAGE_KEYS.SYNC_STATUS,
          STORAGE_KEYS.POLLING_PAUSED,
          STORAGE_KEYS.SCAN_LOG
        ]);
        const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
        const slotSchedules = { ...(stored[STORAGE_KEYS.SLOT_SCHEDULES] || {}) };
        const simulatedBackups = { ...(stored[STORAGE_KEYS.SIMULATED_BACKUPS] || {}) };
        const openedSlots = { ...(stored[STORAGE_KEYS.OPENED_SLOTS] || {}) };
        let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];

        let clearedCount = 0;
        for (const [key, sched] of Object.entries(slotSchedules)) {
          if (!sched || sched.source !== "simulated") {
            continue;
          }
          clearedCount += 1;

          const restored = simulatedBackups[key] || null;
          if (restored) {
            slotSchedules[key] = restored;
          } else {
            delete slotSchedules[key];
          }
          delete simulatedBackups[key];

          const parsed = parseScheduleKey(key);
          if (parsed) {
            const matchingVehicles = vehicles.filter(
              (v) => v.gate === parsed.gate && v.targetDate === parsed.date
            );
            for (const v of matchingVehicles) {
              for (const slotStart of SLOT_STARTS) {
                const isAvail = restored && restored.slots && restored.slots[slotStart] === "available";
                if (!isAvail) {
                  delete openedSlots[`${v.id}|${slotStart}`];
                }
              }
            }
          }
        }

        if (clearedCount > 0) {
          scanLog = appendScanLog(scanLog, "sim", `[TEST] Simülasyon verileri temizlendi (${clearedCount} kayıt)`);
        }

        await storageSet({
          [STORAGE_KEYS.SLOT_SCHEDULES]: slotSchedules,
          [STORAGE_KEYS.SIMULATED_BACKUPS]: simulatedBackups,
          [STORAGE_KEYS.OPENED_SLOTS]: openedSlots,
          [STORAGE_KEYS.SCAN_LOG]: scanLog
        });
        await updateActionBadge(
          vehicles,
          slotSchedules,
          stored[STORAGE_KEYS.SYNC_STATUS],
          Boolean(stored[STORAGE_KEYS.POLLING_PAUSED])
        );

        sendResponse({ ok: true, clearedCount });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Simülasyon temizlenemedi" });
      }
    })();
    return true;
  }

  if (message.type === "SIMULATE_NEXT_DAY_PROMPT") {
    (async () => {
      try {
        const stored = await storageGet([
          STORAGE_KEYS.VEHICLES,
          STORAGE_KEYS.NOTIFICATION_META,
          STORAGE_KEYS.SCAN_LOG
        ]);
        const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
        const vehicle = vehicles.find((v) => v.id === message.vehicleId) || vehicles[0];
        if (!vehicle) {
          sendResponse({ ok: false, error: "Test için önce en az bir araç ekleyin." });
          return;
        }

        let notificationMeta = { ...(stored[STORAGE_KEYS.NOTIFICATION_META] || {}) };
        let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];

        const todayIso = getTodayIso();
        const candidateNext = addOneDay(vehicle.targetDate);
        const nextDate = candidateNext < todayIso ? todayIso : candidateNext;

        const notifId = `next_day_${vehicle.id}`;
        const createdId = await createDeterministicNotification(notifId, {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title: `${vehicle.plate} · Gün Sonu [TEST]`,
          message: "Yeni güne randevu ister misin?",
          contextMessage: `${vehicle.gate} · ${vehicle.targetDate} → ${nextDate}`,
          buttons: [{ title: "Kabul" }, { title: "Red" }],
          requireInteraction: true
        });

        if (createdId) {
          notificationMeta[createdId] = {
            type: "next_day",
            vehicleId: vehicle.id,
            targetDate: vehicle.targetDate,
            createdAt: Date.now()
          };
        }
        notificationMeta = pruneNotificationMeta(notificationMeta);
        scanLog = appendScanLog(scanLog, "sim", `[TEST] ${vehicle.plate} için gün sonu (Kabul/Red) bildirimi gönderildi`);

        await storageSet({
          [STORAGE_KEYS.NOTIFICATION_META]: notificationMeta,
          [STORAGE_KEYS.SCAN_LOG]: scanLog
        });

        sendResponse({ ok: true, plate: vehicle.plate });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Test bildirimi başarısız" });
      }
    })();
    return true;
  }

  if (message.type === "TEST_CONTENT_SCRIPT_LIVE") {
    (async () => {
      if (isPolling && Date.now() - pollStartedAt < STALE_SCAN_MS) {
        sendResponse({ ok: false, error: "Arka plan taraması sürüyor, birkaç saniye sonra tekrar deneyin." });
        return;
      }

      isPolling = true;
      pollStartedAt = Date.now();
      try {
        const stored = await storageGet([
          STORAGE_KEYS.VEHICLES,
          STORAGE_KEYS.SLOT_SCHEDULES,
          STORAGE_KEYS.BACKOFF_UNTIL,
          STORAGE_KEYS.BACKOFF_STREAK,
          STORAGE_KEYS.SCAN_LOG,
          STORAGE_KEYS.SYNC_STATUS,
          STORAGE_KEYS.POLLING_PAUSED
        ]);
        const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
        const targetVehicle = vehicles.find((v) => v.id === message.vehicleId) || vehicles[0] || null;
        const slotSchedules = stored[STORAGE_KEYS.SLOT_SCHEDULES] || {};
        const backoffUntil = Number(stored[STORAGE_KEYS.BACKOFF_UNTIL]) || 0;
        let backoffStreak = Number(stored[STORAGE_KEYS.BACKOFF_STREAK]) || 0;
        const prevSync = stored[STORAGE_KEYS.SYNC_STATUS] || {};
        const pollingPaused = Boolean(stored[STORAGE_KEYS.POLLING_PAUSED]);
        let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];

        if (backoffUntil > Date.now()) {
          sendResponse({
            ok: false,
            error: `Hız sınırı beklemesi aktif (${formatRemainingBackoff(backoffUntil)} kaldı).`
          });
          return;
        }

        let foundMatch = null;

        // 1. Seçili araçta canlı boş saat varsa doğrudan onu kullan
        if (targetVehicle && targetVehicle.targetDate >= getTodayIso()) {
          const existing = slotSchedules[getScheduleKey(targetVehicle.gate, targetVehicle.targetDate)];
          if (existing && existing.source === "live" && existing.availableCount > 0) {
            const firstSlot = SLOT_STARTS.find((s) => existing.slots[s] === "available");
            if (firstSlot) {
              foundMatch = {
                gate: targetVehicle.gate,
                date: targetVehicle.targetDate,
                slotStart: firstSlot
              };
            }
          }
        }

        // 2. Yoksa bugünden +4 güne kadar Cilvegözü ve Hamzabeyli'yi nazikçe kontrol et
        if (!foundMatch) {
          const todayIso = getTodayIso();
          const probeGates = ["Cilvegözü", "Hamzabeyli"];
          let abortErr = null;

          outerLoop:
          for (let dayOffset = 0; dayOffset <= 4; dayOffset += 1) {
            const probeDate = addDaysIso(todayIso, dayOffset);
            for (const gate of probeGates) {
              try {
                const sched = await fetchGateDateSchedule(gate, probeDate);
                if (!sched.notOpenYet && sched.availableCount > 0) {
                  const firstSlot = SLOT_STARTS.find((s) => sched.slots[s] === "available");
                  if (firstSlot) {
                    foundMatch = { gate, date: probeDate, slotStart: firstSlot };
                    break outerLoop;
                  }
                }
              } catch (err) {
                if (err && (err.code === "RATE_LIMITED" || err.code === "BLOCKED")) {
                  abortErr = err;
                  break outerLoop;
                }
              }
              await sleep(TEST_PROBE_SPACING_MS);
            }
          }

          if (abortErr) {
            backoffStreak += 1;
            const waitMs = getBackoffDurationMs(backoffStreak);
            const nextBackoff = Date.now() + waitMs;
            const backoffMsg =
              abortErr.code === "RATE_LIMITED"
                ? `Site hız sınırına (429) takıldı; ${formatRemainingBackoff(nextBackoff)} bekleniyor.`
                : `${abortErr.message} (${formatRemainingBackoff(nextBackoff)} bekleme)`;
            const nextSync = {
              state: abortErr.code === "RATE_LIMITED" ? "rate_limited" : "blocked",
              message: backoffMsg,
              lastScanAt: prevSync.lastScanAt || null,
              nextScanAt: prevSync.nextScanAt || null,
              backoffUntil: nextBackoff,
              scannedPairs: 0
            };
            scanLog = appendScanLog(scanLog, "error", backoffMsg);
            await storageSet({
              [STORAGE_KEYS.BACKOFF_UNTIL]: nextBackoff,
              [STORAGE_KEYS.BACKOFF_STREAK]: backoffStreak,
              [STORAGE_KEYS.SYNC_STATUS]: nextSync,
              [STORAGE_KEYS.SCAN_LOG]: scanLog
            });
            await updateActionBadge(vehicles, slotSchedules, nextSync, pollingPaused);
            sendResponse({ ok: false, error: backoffMsg });
            return;
          }
        }

        if (!foundMatch) {
          scanLog = appendScanLog(scanLog, "sim", "[TEST] Önümüzdeki 5 gün için canlı boş saat bulunamadı");
          await storageSet({ [STORAGE_KEYS.SCAN_LOG]: scanLog });
          sendResponse({
            ok: false,
            error: "Önümüzdeki 5 gün için Hamzabeyli ve Cilvegözü'nde boş saat bulunamadı."
          });
          return;
        }

        const tabId = await createPendingSelectionTab({
          vehicleId: targetVehicle ? targetVehicle.id : "test_live",
          plate: targetVehicle ? targetVehicle.plate : "TEST CANLI",
          gate: foundMatch.gate,
          date: foundMatch.date,
          slotStart: foundMatch.slotStart
        });

        scanLog = appendScanLog(
          scanLog,
          "sim",
          `[TEST] Canlı seçici başlatıldı: ${foundMatch.gate} · ${foundMatch.date} · ${foundMatch.slotStart}`
        );
        await storageSet({ [STORAGE_KEYS.SCAN_LOG]: scanLog });

        sendResponse({
          ok: true,
          gate: foundMatch.gate,
          date: foundMatch.date,
          slotStart: foundMatch.slotStart,
          tabId
        });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Canlı test başlatılamadı" });
      } finally {
        isPolling = false;
        pollStartedAt = 0;
      }
    })();
    return true;
  }

  if (message.type === "RUN_MIDNIGHT_CHECK_NOW") {
    (async () => {
      try {
        const res = await runMidnightNewDayCheck({ force: true });
        sendResponse(res);
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "00:00 kontrolü başarısız" });
      }
    })();
    return true;
  }

  if (message.type === "SET_MIDNIGHT_WATCH") {
    (async () => {
      try {
        const stored = await storageGet([STORAGE_KEYS.MIDNIGHT_WATCH, STORAGE_KEYS.SCAN_LOG]);
        const current = stored[STORAGE_KEYS.MIDNIGHT_WATCH] || {
          enabled: true,
          gates: ["Hamzabeyli", "Cilvegözü"]
        };
        const nextWatch = {
          ...current,
          enabled: Boolean(message.enabled)
        };
        let scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? [...stored[STORAGE_KEYS.SCAN_LOG]] : [];
        scanLog = appendScanLog(
          scanLog,
          "poll",
          nextWatch.enabled
            ? "00:00:02 yeni gün takibi etkinleştirildi"
            : "00:00:02 yeni gün takibi kapatıldı"
        );

        await storageSet({
          [STORAGE_KEYS.MIDNIGHT_WATCH]: nextWatch,
          [STORAGE_KEYS.SCAN_LOG]: scanLog
        });
        await ensureMidnightAlarm();
        sendResponse({ ok: true, midnightWatch: nextWatch });
      } catch (err) {
        sendResponse({ ok: false, error: err && err.message ? err.message : "Ayar güncellenemedi" });
      }
    })();
    return true;
  }

  return false;
});

/* ============================================================================
 * Yaşam Döngüsü ve Depolama Değişiklikleri
 * ========================================================================== */

chrome.action.onClicked.addListener(() => {
  openOrFocusDashboard();
});

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarms();
  const stored = await storageGet([
    STORAGE_KEYS.VEHICLES,
    STORAGE_KEYS.SLOT_SCHEDULES,
    STORAGE_KEYS.SYNC_STATUS,
    STORAGE_KEYS.POLLING_PAUSED
  ]);
  await updateActionBadge(
    stored[STORAGE_KEYS.VEHICLES],
    stored[STORAGE_KEYS.SLOT_SCHEDULES],
    stored[STORAGE_KEYS.SYNC_STATUS],
    Boolean(stored[STORAGE_KEYS.POLLING_PAUSED])
  );
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarms();
  const stored = await storageGet([
    STORAGE_KEYS.VEHICLES,
    STORAGE_KEYS.SLOT_SCHEDULES,
    STORAGE_KEYS.SYNC_STATUS,
    STORAGE_KEYS.POLLING_PAUSED
  ]);
  await updateActionBadge(
    stored[STORAGE_KEYS.VEHICLES],
    stored[STORAGE_KEYS.SLOT_SCHEDULES],
    stored[STORAGE_KEYS.SYNC_STATUS],
    Boolean(stored[STORAGE_KEYS.POLLING_PAUSED])
  );
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm) {
    return;
  }
  if (alarm.name === POLL_ALARM) {
    await runPollCycle({ trigger: "alarm" });
  } else if (alarm.name === MIDNIGHT_ALARM) {
    await runMidnightNewDayCheck({ force: false });
  } else if (alarm.name === WATCHDOG_ALARM) {
    await ensureAlarms();
  }
});

// Araç eklendiğinde/değiştiğinde eksik canlı takvimi hemen çek ve rozeti güncelle
chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName !== "local" || internalWriteDepth > 0) {
    return;
  }
  if (!changes[STORAGE_KEYS.VEHICLES] && !changes[STORAGE_KEYS.POLLING_PAUSED]) {
    return;
  }

  const stored = await storageGet([
    STORAGE_KEYS.VEHICLES,
    STORAGE_KEYS.SLOT_SCHEDULES,
    STORAGE_KEYS.SYNC_STATUS,
    STORAGE_KEYS.BACKOFF_UNTIL,
    STORAGE_KEYS.POLLING_PAUSED
  ]);

  const vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES]) ? stored[STORAGE_KEYS.VEHICLES] : [];
  const slotSchedules = stored[STORAGE_KEYS.SLOT_SCHEDULES] || {};
  const pollingPaused = Boolean(stored[STORAGE_KEYS.POLLING_PAUSED]);

  await updateActionBadge(vehicles, slotSchedules, stored[STORAGE_KEYS.SYNC_STATUS], pollingPaused);

  if (!changes[STORAGE_KEYS.VEHICLES] || pollingPaused || vehicles.length === 0) {
    return;
  }

  const backoffUntil = Number(stored[STORAGE_KEYS.BACKOFF_UNTIL]) || 0;
  if (backoffUntil > Date.now()) {
    return;
  }

  const todayIso = getTodayIso();
  const hasRealVehicles = vehicles.some((v) => !isDemoVehicle(v));
  const missingKeys = [];
  for (const v of vehicles) {
    if (!v || !GATE_SLUGS[v.gate] || !v.targetDate || v.targetDate < todayIso) {
      continue;
    }
    if (hasRealVehicles && isDemoVehicle(v)) {
      continue;
    }
    const key = getScheduleKey(v.gate, v.targetDate);
    const existing = slotSchedules[key];
    if (!existing || existing.source !== "live") {
      if (!missingKeys.includes(key)) {
        missingKeys.push(key);
      }
    }
  }

  if (missingKeys.length > 0) {
    await runPollCycle({ trigger: "auto", onlyKeys: missingKeys });
  }
});
