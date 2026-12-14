"use strict";

/**
 * Tır Parkı Randevu Takip Paneli - 1. Aşama (Deney Prototipi)
 * Tamamen yerel chrome.storage.local üzerinde çalışır.
 * 2. Aşamada background.js tarafından yazılacak canlı slotSchedules verileriyle uyumludur.
 */

const SCHEMA_VERSION = 1;
const GATES = ["Hamzabeyli", "Cilvegözü"];
const NOTES_DEBOUNCE_MS = 250;

const STORAGE_KEYS = {
  SCHEMA_VERSION: "schemaVersion",
  USER_PROFILE: "userProfile",
  VEHICLES: "vehicles",
  SLOT_SCHEDULES: "slotSchedules",
  OPENED_SLOTS: "openedSlots",
  DEMO_SEEDED: "demoSeeded",
  SYNC_STATUS: "syncStatus",
  POLLING_PAUSED: "pollingPaused",
  SCAN_LOG: "scanLog",
  MIDNIGHT_WATCH: "midnightWatch"
};

/**
 * 00:00 - 24:00 arası 30 dakikalık 48 dilimi üretir.
 */
function buildTimeSlots() {
  const slots = [];
  for (let i = 0; i < 48; i += 1) {
    const startTotal = i * 30;
    const endTotal = startTotal + 30;
    const startH = String(Math.floor(startTotal / 60)).padStart(2, "0");
    const startM = String(startTotal % 60).padStart(2, "0");
    const endH = String(Math.floor(endTotal / 60)).padStart(2, "0");
    const endM = String(endTotal % 60).padStart(2, "0");
    const start = `${startH}:${startM}`;
    const end = `${endH}:${endM}`;
    slots.push({
      start,
      end,
      range: `${start} - ${end}`
    });
  }
  return slots;
}

const TIME_SLOTS = buildTimeSlots();

/* ============================================================================
 * Yardımcı Tarih ve Metin Fonksiyonları
 * ========================================================================== */

function getIsoDateWithOffset(offsetDays = 0) {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() + offsetDays);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatTurkishDate(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return isoDate || "—";
  }
  const [y, m, d] = isoDate.split("-").map(Number);
  const dateObj = new Date(y, m - 1, d);
  const formatted = new Intl.DateTimeFormat("tr-TR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    weekday: "short"
  }).format(dateObj);

  const todayIso = getIsoDateWithOffset(0);
  const tomorrowIso = getIsoDateWithOffset(1);
  if (isoDate === todayIso) {
    return `Bugün · ${formatted}`;
  }
  if (isoDate === tomorrowIso) {
    return `Yarın · ${formatted}`;
  }
  return formatted;
}

function normalizePlate(rawPlate) {
  return String(rawPlate || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleUpperCase("tr-TR");
}

function compactSearchText(value) {
  return String(value || "")
    .toLocaleLowerCase("tr-TR")
    .replace(/\s+/g, "");
}

function normalizeSearchText(value) {
  return String(value || "")
    .trim()
    .toLocaleLowerCase("tr-TR");
}

function getScheduleKey(gate, date) {
  return `${gate}|${date}`;
}

function getOpenedSlotKey(vehicleId, slotStart) {
  return `${vehicleId}|${slotStart}`;
}

function getInitials(fullName) {
  const parts = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) {
    return "?";
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toLocaleUpperCase("tr-TR");
  }
  return (parts[0][0] + parts[parts.length - 1][0]).toLocaleUpperCase("tr-TR");
}

function generateId(prefix = "veh") {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/* ============================================================================
 * Depolama Katmanı (chrome.storage.local birincil)
 * ========================================================================== */

const StorageService = (() => {
  const hasChromeStorage =
    typeof chrome !== "undefined" &&
    chrome.storage &&
    chrome.storage.local;

  let localWriteDepth = 0;

  async function get(keys) {
    if (hasChromeStorage) {
      return chrome.storage.local.get(keys);
    }

    const result = {};
    const keyList = Array.isArray(keys) ? keys : [keys];
    for (const key of keyList) {
      try {
        const raw = window.localStorage.getItem(`tir_takip_${key}`);
        result[key] = raw ? JSON.parse(raw) : undefined;
      } catch (_err) {
        result[key] = undefined;
      }
    }
    return result;
  }

  async function set(items) {
    localWriteDepth += 1;
    try {
      if (hasChromeStorage) {
        await chrome.storage.local.set(items);
        return;
      }
      for (const [key, value] of Object.entries(items)) {
        window.localStorage.setItem(`tir_takip_${key}`, JSON.stringify(value));
      }
    } finally {
      window.setTimeout(() => {
        localWriteDepth = Math.max(0, localWriteDepth - 1);
      }, 0);
    }
  }

  function onExternalChange(callback) {
    if (!hasChromeStorage || !chrome.storage.onChanged) {
      return;
    }
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || localWriteDepth > 0) {
        return;
      }
      callback(changes);
    });
  }

  return {
    get,
    set,
    onExternalChange
  };
})();

/* ============================================================================
 * Örnek Veri ve Prototip Takvim Üreticisi (1. Aşama)
 * ========================================================================== */

function createAllFullSlotMap() {
  const map = {};
  for (const slot of TIME_SLOTS) {
    map[slot.start] = "full";
  }
  return map;
}

function createScheduleWithAvailableSlots(gate, date, availableTimes) {
  const slots = createAllFullSlotMap();
  for (const time of availableTimes) {
    if (Object.prototype.hasOwnProperty.call(slots, time)) {
      slots[time] = "available";
    }
  }
  return {
    gate,
    date,
    slots,
    source: "demo",
    updatedAt: new Date().toISOString()
  };
}

/**
 * Yeni eklenen/düzenlenen bir araç için 1. aşamada test edilebilir örnek takvim üretir.
 * 2. aşamada aynı anahtara canlı site verisi yazıldığında otomatik üzerine yazar.
 */
function buildDeterministicPrototypeSchedule(gate, date) {
  const seedStr = `${gate}|${date}`;
  let hash = 0;
  for (let i = 0; i < seedStr.length; i += 1) {
    hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
  }

  // Bazı günler tümü dolu, çoğu gün karma (4-7 yeşil saat) gelsin
  if (hash % 5 === 0) {
    return createScheduleWithAvailableSlots(gate, date, []);
  }

  const availableTimes = [];
  const count = 4 + (hash % 4);
  for (let k = 0; k < count; k += 1) {
    const idx = (hash + k * 7 + 5) % TIME_SLOTS.length;
    availableTimes.push(TIME_SLOTS[idx].start);
  }
  return createScheduleWithAvailableSlots(gate, date, availableTimes);
}

const DemoSeedService = (() => {
  function createInitialSeedData() {
    const nowIso = new Date().toISOString();
    const day0 = getIsoDateWithOffset(0);
    const day1 = getIsoDateWithOffset(1);
    const day2 = getIsoDateWithOffset(2);

    const vehicles = [
      {
        id: "veh_demo_1",
        isDemo: true,
        plate: "41 SRL 581",
        gate: "Hamzabeyli",
        targetDate: day0,
        trailer: "41 ABC 912",
        driver: "Mehmet Kaya",
        phone: "0532 410 22 18",
        notes: "İhracat yükü: Otomotiv yedek parça, T1 hazır.",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: "veh_demo_2",
        isDemo: true,
        plate: "34 KLM 209",
        gate: "Cilvegözü",
        targetDate: day0,
        trailer: "34 TR 774",
        driver: "Hasan Demir",
        phone: "0544 612 89 03",
        notes: "Gıda soğuk zincir, öncelikli çıkış.",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: "veh_demo_3",
        isDemo: true,
        plate: "31 ADN 842",
        gate: "Hamzabeyli",
        targetDate: day1,
        trailer: "31 KLP 115",
        driver: "Ali Öztürk",
        phone: "0533 789 44 51",
        notes: "Tüm gün dolu görünüyor, iptal takibinde.",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: "veh_demo_4",
        isDemo: true,
        plate: "06 TRK 415",
        gate: "Cilvegözü",
        targetDate: day1,
        trailer: "06 ANK 602",
        driver: "Mustafa Çelik",
        phone: "0535 290 14 67",
        notes: "Makine aksamı, gümrük beyannamesi onaylı.",
        createdAt: nowIso,
        updatedAt: nowIso
      },
      {
        id: "veh_demo_5",
        isDemo: true,
        plate: "16 BRS 903",
        gate: "Hamzabeyli",
        targetDate: day2,
        trailer: "16 ULD 338",
        driver: "İbrahim Şahin",
        phone: "0542 501 73 90",
        notes: "Tekstil yükü, 2 gün sonrası için takip.",
        createdAt: nowIso,
        updatedAt: nowIso
      }
    ];

    // Her (Kapı, Tarih) kombinasyonu çakışmasız tanımlanır:
    // 1) Hamzabeyli + day0: Karma (6 yeşil saat + 1 önceden açılmış sarı) -> Sol ışık Yeşil
    // 2) Cilvegözü  + day0: Karma (8 yeşil saat, sarı yok)                -> Sol ışık Yeşil
    // 3) Hamzabeyli + day1: Tümü dolu (48 kırmızı)                         -> Sol ışık Kırmızı
    // 4) Cilvegözü  + day1: Karma (4 yeşil saat + 2 önceden açılmış sarı) -> Sol ışık Yeşil
    // 5) Hamzabeyli + day2: Tümü dolu (48 kırmızı)                         -> Sol ışık Kırmızı
    const slotSchedules = {
      [getScheduleKey("Hamzabeyli", day0)]: createScheduleWithAvailableSlots(
        "Hamzabeyli",
        day0,
        ["02:30", "08:00", "10:30", "14:00", "17:30", "21:00", "22:30"]
      ),
      [getScheduleKey("Cilvegözü", day0)]: createScheduleWithAvailableSlots(
        "Cilvegözü",
        day0,
        ["01:00", "06:30", "09:00", "11:30", "13:00", "15:30", "19:00", "23:00"]
      ),
      [getScheduleKey("Hamzabeyli", day1)]: createScheduleWithAvailableSlots(
        "Hamzabeyli",
        day1,
        []
      ),
      [getScheduleKey("Cilvegözü", day1)]: createScheduleWithAvailableSlots(
        "Cilvegözü",
        day1,
        ["04:00", "09:30", "12:00", "16:30", "18:00", "20:30"]
      ),
      [getScheduleKey("Hamzabeyli", day2)]: createScheduleWithAvailableSlots(
        "Hamzabeyli",
        day2,
        []
      )
    };

    const openedSlots = {
      [getOpenedSlotKey("veh_demo_1", "10:30")]: {
        vehicleId: "veh_demo_1",
        gate: "Hamzabeyli",
        date: day0,
        slot: "10:30",
        openedAt: nowIso
      },
      [getOpenedSlotKey("veh_demo_4", "09:30")]: {
        vehicleId: "veh_demo_4",
        gate: "Cilvegözü",
        date: day1,
        slot: "09:30",
        openedAt: nowIso
      },
      [getOpenedSlotKey("veh_demo_4", "16:30")]: {
        vehicleId: "veh_demo_4",
        gate: "Cilvegözü",
        date: day1,
        slot: "16:30",
        openedAt: nowIso
      }
    };

    return {
      vehicles,
      slotSchedules,
      openedSlots
    };
  }

  return {
    createInitialSeedData
  };
})();

/* ============================================================================
 * Uygulama Durumu
 * ========================================================================== */

const state = {
  userProfile: null,
  vehicles: [],
  slotSchedules: {},
  openedSlots: {},
  syncStatus: null,
  pollingPaused: false,
  midnightWatch: { enabled: true, gates: ["Hamzabeyli", "Cilvegözü"] },
  scanLog: [],
  searchQuery: "",
  selectedVehicleId: null,
  pendingDeleteVehicleId: null,
  isProfileMandatory: false,
  notesSaveTimer: null,
  notesDirtyVehicleId: null,
  copyResetTimer: null
};

/* ============================================================================
 * DOM Referansları
 * ========================================================================== */

const els = {
  searchInput: document.getElementById("searchInput"),
  clearSearchBtn: document.getElementById("clearSearchBtn"),
  syncStatusBadge: document.getElementById("syncStatusBadge"),
  scanNowBtn: document.getElementById("scanNowBtn"),
  togglePollingBtn: document.getElementById("togglePollingBtn"),
  openTestToolsBtn: document.getElementById("openTestToolsBtn"),
  addVehicleBtn: document.getElementById("addVehicleBtn"),
  profileBtn: document.getElementById("profileBtn"),
  profileAvatar: document.getElementById("profileAvatar"),
  profileNameLabel: document.getElementById("profileNameLabel"),
  profileMenu: document.getElementById("profileMenu"),
  menuEditProfileBtn: document.getElementById("menuEditProfileBtn"),
  menuMidnightToggleBtn: document.getElementById("menuMidnightToggleBtn"),
  menuClearDemoBtn: document.getElementById("menuClearDemoBtn"),

  vehicleCountBadge: document.getElementById("vehicleCountBadge"),
  sidebarSummary: document.getElementById("sidebarSummary"),
  vehicleList: document.getElementById("vehicleList"),
  sidebarEmptyState: document.getElementById("sidebarEmptyState"),

  detailEmptyState: document.getElementById("detailEmptyState"),
  detailContent: document.getElementById("detailContent"),
  detailPlate: document.getElementById("detailPlate"),
  detailGate: document.getElementById("detailGate"),
  detailDate: document.getElementById("detailDate"),
  detailStats: document.getElementById("detailStats"),
  detailSourceBadge: document.getElementById("detailSourceBadge"),
  editVehicleBtn: document.getElementById("editVehicleBtn"),
  deleteVehicleBtn: document.getElementById("deleteVehicleBtn"),
  simulationBanner: document.getElementById("simulationBanner"),
  clearSimulationBtn: document.getElementById("clearSimulationBtn"),
  slotsGrid: document.getElementById("slotsGrid"),

  notesSaveStatus: document.getElementById("notesSaveStatus"),
  copyNotesBtn: document.getElementById("copyNotesBtn"),
  vehicleTrailerInput: document.getElementById("vehicleTrailerInput"),
  vehicleDriverInput: document.getElementById("vehicleDriverInput"),
  vehiclePhoneInput: document.getElementById("vehiclePhoneInput"),
  vehicleNotesInput: document.getElementById("vehicleNotesInput"),

  profileModal: document.getElementById("profileModal"),
  profileModalTitle: document.getElementById("profileModalTitle"),
  closeProfileModalBtn: document.getElementById("closeProfileModalBtn"),
  profileForm: document.getElementById("profileForm"),
  profileFullNameInput: document.getElementById("profileFullNameInput"),
  profileError: document.getElementById("profileError"),
  cancelProfileBtn: document.getElementById("cancelProfileBtn"),

  vehicleModal: document.getElementById("vehicleModal"),
  vehicleModalTitle: document.getElementById("vehicleModalTitle"),
  closeVehicleModalBtn: document.getElementById("closeVehicleModalBtn"),
  vehicleForm: document.getElementById("vehicleForm"),
  vehicleEditId: document.getElementById("vehicleEditId"),
  plateInput: document.getElementById("plateInput"),
  gateSelect: document.getElementById("gateSelect"),
  targetDateInput: document.getElementById("targetDateInput"),
  modalNotesInput: document.getElementById("modalNotesInput"),
  vehicleFormError: document.getElementById("vehicleFormError"),
  cancelVehicleBtn: document.getElementById("cancelVehicleBtn"),
  saveVehicleBtn: document.getElementById("saveVehicleBtn"),

  deleteModal: document.getElementById("deleteModal"),
  deleteConfirmText: document.getElementById("deleteConfirmText"),
  cancelDeleteBtn: document.getElementById("cancelDeleteBtn"),
  confirmDeleteBtn: document.getElementById("confirmDeleteBtn"),

  testToolsModal: document.getElementById("testToolsModal"),
  closeTestToolsBtn: document.getElementById("closeTestToolsBtn"),
  testTargetLabel: document.getElementById("testTargetLabel"),
  simAvailabilityBtn: document.getElementById("simAvailabilityBtn"),
  simNextDayBtn: document.getElementById("simNextDayBtn"),
  testLiveSelectorBtn: document.getElementById("testLiveSelectorBtn"),
  testMidnightBtn: document.getElementById("testMidnightBtn"),
  resetLiveScanBtn: document.getElementById("resetLiveScanBtn"),
  scanLogList: document.getElementById("scanLogList"),

  toastContainer: document.getElementById("toastContainer")
};

/* ============================================================================
 * İş Mantığı Yardımcıları
 * ========================================================================== */

function getFilteredVehicles() {
  const query = normalizeSearchText(state.searchQuery);
  if (!query) {
    return state.vehicles;
  }

  const compactQuery = compactSearchText(query);
  return state.vehicles.filter((vehicle) => {
    const plateMatch =
      normalizeSearchText(vehicle.plate).includes(query) ||
      compactSearchText(vehicle.plate).includes(compactQuery);
    const trailerMatch =
      normalizeSearchText(vehicle.trailer).includes(query) ||
      compactSearchText(vehicle.trailer).includes(compactQuery);
    const driverMatch = normalizeSearchText(vehicle.driver).includes(query);
    const gateMatch = normalizeSearchText(vehicle.gate).includes(query);
    const notesMatch = normalizeSearchText(vehicle.notes).includes(query);
    return plateMatch || trailerMatch || driverMatch || gateMatch || notesMatch;
  });
}

function getVehicleById(vehicleId) {
  return state.vehicles.find((v) => v.id === vehicleId) || null;
}

function getSlotState(vehicle, slotStart) {
  const scheduleKey = getScheduleKey(vehicle.gate, vehicle.targetDate);
  const schedule = state.slotSchedules[scheduleKey];
  const baseStatus = schedule && schedule.slots ? schedule.slots[slotStart] : "full";

  if (baseStatus !== "available") {
    return "full";
  }

  const openedKey = getOpenedSlotKey(vehicle.id, slotStart);
  if (state.openedSlots[openedKey]) {
    return "opened";
  }

  return "available";
}

function getVehicleSummary(vehicle) {
  let available = 0;
  let opened = 0;
  let full = 0;

  for (const slot of TIME_SLOTS) {
    const slotState = getSlotState(vehicle, slot.start);
    if (slotState === "available") {
      available += 1;
    } else if (slotState === "opened") {
      opened += 1;
    } else {
      full += 1;
    }
  }

  let light = "red";
  if (available > 0) {
    light = "green";
  } else if (opened > 0) {
    light = "yellow";
  }

  return { available, opened, full, light };
}

function ensureScheduleExists(gate, date) {
  const key = getScheduleKey(gate, date);
  if (!state.slotSchedules[key]) {
    state.slotSchedules[key] = buildDeterministicPrototypeSchedule(gate, date);
    return true;
  }
  return false;
}

function cleanupVehicleOpenedSlots(vehicleId) {
  const prefix = `${vehicleId}|`;
  let removed = false;
  for (const key of Object.keys(state.openedSlots)) {
    if (key.startsWith(prefix)) {
      delete state.openedSlots[key];
      removed = true;
    }
  }
  return removed;
}

/**
 * 2. Aşama: Yeşil bir saate tıklandığında tirparklari.com.tr sekmesini açar
 * ve content.js aracılığıyla yalnızca tarih/saat kutusunu seçer.
 */
function notifyPhase2SlotOpened(vehicle, slotStart) {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
    return;
  }

  chrome.runtime.sendMessage(
    {
      type: "OPEN_BOOKING_SLOT",
      vehicleId: vehicle.id,
      plate: vehicle.plate,
      gate: vehicle.gate,
      date: vehicle.targetDate,
      slotStart
    },
    (res) => {
      if (chrome.runtime.lastError) {
        showToast("Randevu sayfası açılamadı.", "warning");
        return;
      }
      if (res && !res.ok && res.error) {
        showToast(res.error, "warning");
      }
    }
  );
}

/* ============================================================================
 * Toast Bildirimleri
 * ========================================================================== */

function showToast(message, variant = "info") {
  const toast = document.createElement("div");
  toast.className = `toast${variant === "success" ? " toast-success" : variant === "warning" ? " toast-warning" : ""}`;
  toast.textContent = message;
  els.toastContainer.appendChild(toast);

  window.setTimeout(() => {
    toast.remove();
  }, 2600);
}

/* ============================================================================
 * Notlar Otomatik Kayıt & Kopyalama
 * ========================================================================== */

function setNotesSaveIndicator(text, isSaving = false) {
  els.notesSaveStatus.textContent = text;
  els.notesSaveStatus.classList.toggle("is-saving", isSaving);
}

function isEditingOperationalInput() {
  const active = document.activeElement;
  return (
    active === els.vehicleNotesInput ||
    active === els.vehicleTrailerInput ||
    active === els.vehicleDriverInput ||
    active === els.vehiclePhoneInput
  );
}

async function flushPendingNoteSave() {
  if (state.notesSaveTimer) {
    window.clearTimeout(state.notesSaveTimer);
    state.notesSaveTimer = null;
  }

  const targetId = state.notesDirtyVehicleId;
  if (!targetId) {
    return;
  }
  state.notesDirtyVehicleId = null;

  const vehicle = getVehicleById(targetId);
  if (!vehicle) {
    return;
  }

  const nextTrailer = normalizePlate(els.vehicleTrailerInput.value);
  const nextDriver = els.vehicleDriverInput.value.trim();
  const nextPhone = els.vehiclePhoneInput.value.trim();
  const nextNotes = els.vehicleNotesInput.value;

  if (
    (vehicle.trailer || "") === nextTrailer &&
    (vehicle.driver || "") === nextDriver &&
    (vehicle.phone || "") === nextPhone &&
    (vehicle.notes || "") === nextNotes
  ) {
    setNotesSaveIndicator("Kaydedildi", false);
    return;
  }

  vehicle.trailer = nextTrailer;
  vehicle.driver = nextDriver;
  vehicle.phone = nextPhone;
  vehicle.notes = nextNotes;
  vehicle.updatedAt = new Date().toISOString();
  await StorageService.set({ [STORAGE_KEYS.VEHICLES]: state.vehicles });
  setNotesSaveIndicator("Kaydedildi", false);
}

function handleNotesInput() {
  const selected = getVehicleById(state.selectedVehicleId);
  if (!selected) {
    return;
  }

  state.notesDirtyVehicleId = selected.id;
  setNotesSaveIndicator("Kaydediliyor...", true);

  if (state.notesSaveTimer) {
    window.clearTimeout(state.notesSaveTimer);
  }

  state.notesSaveTimer = window.setTimeout(() => {
    flushPendingNoteSave();
  }, NOTES_DEBOUNCE_MS);
}

function buildCopyPayload(vehicle) {
  const trailer = normalizePlate(els.vehicleTrailerInput.value);
  const driver = els.vehicleDriverInput.value.trim();
  const phone = els.vehiclePhoneInput.value.trim();
  const notes = els.vehicleNotesInput.value.trim();

  if (!trailer && !driver && !phone) {
    return notes;
  }

  const lines = [`Plaka: ${vehicle ? vehicle.plate : ""}`];
  if (trailer) lines.push(`Dorse: ${trailer}`);
  if (driver) lines.push(`Şoför: ${driver}`);
  if (phone) lines.push(`Telefon: ${phone}`);
  if (notes) lines.push(`Not: ${notes}`);
  return lines.join("\n");
}

async function handleCopyNotes() {
  const vehicle = getVehicleById(state.selectedVehicleId);
  const text = buildCopyPayload(vehicle);
  if (!text.trim()) {
    showToast("Kopyalanacak araç bilgisi veya not bulunmuyor.", "warning");
    return;
  }

  let copied = false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (_err) {
      copied = false;
    }
  }

  if (!copied) {
    try {
      const tempArea = document.createElement("textarea");
      tempArea.value = text;
      tempArea.setAttribute("readonly", "");
      tempArea.style.position = "fixed";
      tempArea.style.opacity = "0";
      document.body.appendChild(tempArea);
      tempArea.select();
      copied = document.execCommand("copy");
      tempArea.remove();
    } catch (_err) {
      copied = false;
    }
  }

  if (!copied) {
    showToast("Panoya kopyalama başarısız oldu.", "warning");
    return;
  }

  if (state.copyResetTimer) {
    window.clearTimeout(state.copyResetTimer);
  }
  els.copyNotesBtn.textContent = "Kopyalandı ✓";
  els.copyNotesBtn.classList.add("btn-copied");
  showToast("Araç bilgileri panoya kopyalandı.", "success");

  state.copyResetTimer = window.setTimeout(() => {
    els.copyNotesBtn.textContent = "Tümünü Kopyala";
    els.copyNotesBtn.classList.remove("btn-copied");
  }, 1600);
}

/* ============================================================================
 * Arayüz Çizimi (Render)
 * ========================================================================== */

function formatSyncTime(isoString) {
  if (!isoString) {
    return "";
  }
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) {
    return "";
  }
  return new Intl.DateTimeFormat("tr-TR", {
    hour: "2-digit",
    minute: "2-digit"
  }).format(dt);
}

function renderSyncStatus() {
  const sync = state.syncStatus;
  const badge = els.syncStatusBadge;
  const btn = els.scanNowBtn;
  const toggleBtn = els.togglePollingBtn;

  badge.className = "sync-status-pill";
  btn.disabled = false;

  if (state.pollingPaused) {
    toggleBtn.textContent = "Devam Et";
    toggleBtn.classList.add("btn-paused");
  } else {
    toggleBtn.textContent = "Duraklat";
    toggleBtn.classList.remove("btn-paused");
  }

  if (sync && sync.state === "scanning") {
    badge.classList.add("is-scanning");
    badge.textContent = "Taranıyor...";
    badge.title = sync.message || "Canlı veriler taranıyor";
    btn.disabled = true;
    return;
  }

  if (state.pollingPaused || (sync && sync.state === "paused")) {
    badge.classList.add("is-error");
    badge.textContent = "Duraklatıldı";
    badge.title = "Otomatik arka plan taraması duraklatıldı";
    return;
  }

  if (!sync || !sync.state) {
    badge.textContent = "Tarama bekleniyor";
    badge.title = "Arka plan taraması bekleniyor";
    return;
  }

  if (sync.state === "ok") {
    badge.classList.add("is-ok");
    const timeStr = formatSyncTime(sync.lastScanAt);
    badge.textContent = timeStr ? `Canlı · ${timeStr}` : "Canlı";
    badge.title = sync.nextScanAt
      ? `Sonraki tarama: ${formatSyncTime(sync.nextScanAt)}`
      : "Canlı veri güncel";
    return;
  }

  if (sync.state === "rate_limited") {
    badge.classList.add("is-error");
    if (Number(sync.backoffUntil) > Date.now()) {
      const remSec = Math.max(1, Math.ceil((sync.backoffUntil - Date.now()) / 1000));
      badge.textContent =
        remSec < 60
          ? `Hız sınırı · ${remSec} sn`
          : `Hız sınırı · ${Math.ceil(remSec / 60)} dk`;
    } else {
      badge.textContent = "Hız sınırı · Bekleniyor";
    }
    badge.title = sync.message || "Site hız sınırına takıldı";
    return;
  }

  if (sync.state === "blocked") {
    badge.classList.add("is-error");
    badge.textContent = "Erişim engeli · Duraklatıldı";
    badge.title = sync.message || "Otomatik tarama duraklatıldı";
    return;
  }

  badge.classList.add("is-error");
  badge.textContent = "Bağlantı hatası";
  badge.title = sync.message || "Bağlantı hatası";
}

function renderMidnightToggle() {
  const enabled = !(state.midnightWatch && state.midnightWatch.enabled === false);
  els.menuMidnightToggleBtn.textContent = enabled
    ? "Yeni Gün (00:00): Açık"
    : "Yeni Gün (00:00): Kapalı";
}

function renderProfileButton() {
  renderMidnightToggle();
  const fullName = state.userProfile && state.userProfile.fullName
    ? state.userProfile.fullName.trim()
    : "";

  if (!fullName) {
    els.profileAvatar.textContent = "?";
    els.profileNameLabel.textContent = "Profil";
    return;
  }

  els.profileAvatar.textContent = getInitials(fullName);
  els.profileNameLabel.textContent = fullName;
}

function renderSidebar(filteredVehicles) {
  const totalCount = state.vehicles.length;
  const shownCount = filteredVehicles.length;
  els.vehicleCountBadge.textContent = state.searchQuery.trim()
    ? `${shownCount} / ${totalCount}`
    : String(totalCount);

  let greenVehicles = 0;
  let redVehicles = 0;
  for (const v of filteredVehicles) {
    const summary = getVehicleSummary(v);
    if (summary.light === "green") {
      greenVehicles += 1;
    } else if (summary.light === "red") {
      redVehicles += 1;
    }
  }
  els.sidebarSummary.textContent = `${greenVehicles} uygun · ${redVehicles} dolu`;

  els.vehicleList.textContent = "";

  if (filteredVehicles.length === 0) {
    els.sidebarEmptyState.classList.remove("hidden");
    return;
  }

  els.sidebarEmptyState.classList.add("hidden");

  const fragment = document.createDocumentFragment();
  filteredVehicles.forEach((vehicle) => {
    const summary = getVehicleSummary(vehicle);
    const isSelected = vehicle.id === state.selectedVehicleId;

    const card = document.createElement("div");
    card.className = `vehicle-card${isSelected ? " is-selected" : ""}`;
    card.setAttribute("role", "option");
    card.setAttribute("aria-selected", isSelected ? "true" : "false");
    card.tabIndex = 0;
    card.dataset.vehicleId = vehicle.id;

    const main = document.createElement("div");
    main.className = "vehicle-card-main";

    const light = document.createElement("span");
    light.className = `status-light status-${summary.light}`;
    light.title =
      summary.light === "green"
        ? `${summary.available} boş saat var`
        : summary.light === "yellow"
          ? `${summary.opened} açık saat sizde`
          : "Tüm saatler dolu";

    const info = document.createElement("div");
    info.className = "vehicle-card-info";

    const topRow = document.createElement("div");
    topRow.className = "vehicle-card-top";

    const plateEl = document.createElement("span");
    plateEl.className = "vehicle-plate";
    plateEl.textContent = vehicle.plate;

    const gateEl = document.createElement("span");
    const gateClass = vehicle.gate === "Hamzabeyli" ? "gate-hamzabeyli" : "gate-cilvegozu";
    gateEl.className = `gate-badge ${gateClass}`;
    gateEl.textContent = vehicle.gate;

    topRow.append(plateEl, gateEl);

    const bottomRow = document.createElement("div");
    bottomRow.className = "vehicle-card-bottom";

    const dateEl = document.createElement("span");
    dateEl.textContent = formatTurkishDate(vehicle.targetDate);

    const statusTextEl = document.createElement("span");
    statusTextEl.className = `vehicle-card-status-text is-${summary.light}`;
    if (summary.available > 0) {
      statusTextEl.textContent = `${summary.available} boş`;
    } else if (summary.opened > 0) {
      statusTextEl.textContent = `${summary.opened} açık`;
    } else {
      statusTextEl.textContent = "Dolu";
    }

    bottomRow.append(dateEl, statusTextEl);
    info.append(topRow, bottomRow);
    main.append(light, info);

    const actions = document.createElement("div");
    actions.className = "vehicle-card-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "icon-action-btn";
    editBtn.title = "Aracı düzenle";
    editBtn.setAttribute("aria-label", `${vehicle.plate} düzenle`);
    editBtn.textContent = "✎";
    editBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openVehicleModalForEdit(vehicle.id);
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "icon-action-btn is-delete";
    deleteBtn.title = "Aracı sil";
    deleteBtn.setAttribute("aria-label", `${vehicle.plate} sil`);
    deleteBtn.textContent = "✕";
    deleteBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openDeleteModal(vehicle.id);
    });

    actions.append(editBtn, deleteBtn);
    card.append(main, actions);

    card.addEventListener("click", () => {
      selectVehicle(vehicle.id);
    });
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectVehicle(vehicle.id);
      }
    });

    fragment.appendChild(card);
  });

  els.vehicleList.appendChild(fragment);
}

function renderDetailPanel(options = {}) {
  const { preserveNotesInput = false } = options;
  const vehicle = getVehicleById(state.selectedVehicleId);

  if (!vehicle) {
    els.detailEmptyState.classList.remove("hidden");
    els.detailContent.classList.add("hidden");
    return;
  }

  els.detailEmptyState.classList.add("hidden");
  els.detailContent.classList.remove("hidden");

  const summary = getVehicleSummary(vehicle);
  const schedule = state.slotSchedules[getScheduleKey(vehicle.gate, vehicle.targetDate)];
  const slotDetails = schedule && schedule.slotDetails ? schedule.slotDetails : null;
  const sourceType = schedule && schedule.source ? schedule.source : "demo";

  els.detailPlate.textContent = vehicle.plate;
  els.detailGate.textContent = vehicle.gate;
  els.detailGate.className = `gate-badge ${vehicle.gate === "Hamzabeyli" ? "gate-hamzabeyli" : "gate-cilvegozu"}`;
  els.detailDate.textContent = formatTurkishDate(vehicle.targetDate);
  els.detailStats.textContent =
    schedule && schedule.notOpenYet
      ? "Takvimde henüz açılmadı — açılınca bildirilecek"
      : `${summary.available} Boş · ${summary.opened} Açık · ${summary.full} Dolu`;

  els.simulationBanner.classList.toggle("hidden", sourceType !== "simulated");
  els.slotsGrid.textContent = "";
  const fragment = document.createDocumentFragment();

  if (sourceType === "live") {
    els.detailSourceBadge.textContent = "Canlı";
    els.detailSourceBadge.className = "source-badge source-live";
  } else if (sourceType === "simulated") {
    els.detailSourceBadge.textContent = "Simülasyon";
    els.detailSourceBadge.className = "source-badge source-simulated";
  } else {
    els.detailSourceBadge.textContent = "Örnek";
    els.detailSourceBadge.className = "source-badge source-demo";
  }

  for (const slot of TIME_SLOTS) {
    const slotState = getSlotState(vehicle, slot.start);
    const detail = slotDetails ? slotDetails[slot.start] : null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `slot-btn slot-${slotState}`;
    btn.dataset.slotStart = slot.start;

    if (slotState === "available" && sourceType === "simulated") {
      btn.title = `${slot.range} (Simülasyon — yerel Sarı/Yeşil geçişini test etmek için tıklayın)`;
    } else if (slotState === "available" && detail && detail.remaining > 0) {
      btn.title = `${slot.range} (Boş: ${detail.remaining}/${detail.capacity} — açmak için tıklayın)`;
    } else if (slotState === "opened") {
      btn.title = `${slot.range} (Şu an açtığın — kapatmak için tıklayın)`;
    } else if (slotState === "available") {
      btn.title = `${slot.range} (Boş — açmak için tıklayın)`;
    } else if (detail && detail.reason === "not_open_yet") {
      btn.title = `${slot.range} (Bu tarih takvimde henüz açılmadı)`;
    } else if (detail && detail.reason === "past") {
      btn.title = `${slot.range} (Geçti)`;
    } else if (detail && detail.reason === "closed") {
      btn.title = `${slot.range} (Kapalı)`;
    } else {
      btn.title = `${slot.range} (Dolu)`;
    }

    if (slotState === "full") {
      btn.disabled = true;
    } else {
      btn.addEventListener("click", () => {
        handleSlotClick(vehicle.id, slot.start);
      });
    }

    const timeSpan = document.createElement("span");
    timeSpan.className = "slot-time";
    timeSpan.textContent = slot.start;

    const labelSpan = document.createElement("span");
    labelSpan.className = "slot-label";
    if (slotState === "available" && sourceType === "simulated") {
      labelSpan.textContent =
        detail && detail.remaining > 0 ? `TEST: ${detail.remaining}` : "TEST";
    } else if (slotState === "available") {
      labelSpan.textContent =
        detail && detail.remaining > 0 ? `Boş: ${detail.remaining}` : "Boş";
    } else if (slotState === "opened") {
      labelSpan.textContent = "Açık";
    } else if (detail && detail.reason === "not_open_yet") {
      labelSpan.textContent = "Açılmadı";
    } else if (detail && detail.reason === "past") {
      labelSpan.textContent = "Geçti";
    } else if (detail && detail.reason === "closed") {
      labelSpan.textContent = "Kapalı";
    } else {
      labelSpan.textContent = "Dolu";
    }

    btn.append(timeSpan, labelSpan);
    fragment.appendChild(btn);
  }

  els.slotsGrid.appendChild(fragment);

  if (!preserveNotesInput) {
    els.vehicleTrailerInput.value = vehicle.trailer || "";
    els.vehicleDriverInput.value = vehicle.driver || "";
    els.vehiclePhoneInput.value = vehicle.phone || "";
    els.vehicleNotesInput.value = vehicle.notes || "";
    setNotesSaveIndicator("Kaydedildi", false);
  }
}

function renderAll(options = {}) {
  renderSyncStatus();
  renderProfileButton();

  const filteredVehicles = getFilteredVehicles();
  const stillVisible = filteredVehicles.some((v) => v.id === state.selectedVehicleId);

  if (!stillVisible) {
    state.selectedVehicleId = filteredVehicles.length > 0 ? filteredVehicles[0].id : null;
  }

  renderSidebar(filteredVehicles);
  renderDetailPanel(options);
}

/* ============================================================================
 * Kullanıcı Etkileşimleri
 * ========================================================================== */

async function selectVehicle(vehicleId) {
  if (state.selectedVehicleId === vehicleId) {
    return;
  }
  await flushPendingNoteSave();
  state.selectedVehicleId = vehicleId;
  renderAll();
}

async function handleSearchInput() {
  await flushPendingNoteSave();
  state.searchQuery = els.searchInput.value;
  els.clearSearchBtn.classList.toggle("hidden", state.searchQuery.length === 0);

  const filtered = getFilteredVehicles();
  // Yazdıkça sol listeyi anlık filtreler ve ilk eşleşen aracı sağda otomatik seçer
  state.selectedVehicleId = filtered.length > 0 ? filtered[0].id : null;

  renderSidebar(filtered);
  renderDetailPanel();
}

async function clearSearch() {
  els.searchInput.value = "";
  await handleSearchInput();
  els.searchInput.focus();
}

async function handleSlotClick(vehicleId, slotStart) {
  const vehicle = getVehicleById(vehicleId);
  if (!vehicle) {
    return;
  }

  const currentState = getSlotState(vehicle, slotStart);
  if (currentState === "full") {
    return;
  }

  const openedKey = getOpenedSlotKey(vehicle.id, slotStart);

  const schedule = state.slotSchedules[getScheduleKey(vehicle.gate, vehicle.targetDate)];
  const isSimulated = Boolean(schedule && schedule.source === "simulated");

  if (currentState === "available") {
    state.openedSlots[openedKey] = {
      vehicleId: vehicle.id,
      gate: vehicle.gate,
      date: vehicle.targetDate,
      slot: slotStart,
      openedAt: new Date().toISOString()
    };
    await StorageService.set({ [STORAGE_KEYS.OPENED_SLOTS]: state.openedSlots });
    if (isSimulated) {
      showToast(`${vehicle.plate} · ${slotStart} simülasyon saati açıldı (Sarı — canlı site açılmaz).`, "warning");
    } else {
      notifyPhase2SlotOpened(vehicle, slotStart);
      showToast(`${vehicle.plate} · ${slotStart} saati açıldı (Sarı).`, "warning");
    }
  } else if (currentState === "opened") {
    delete state.openedSlots[openedKey];
    await StorageService.set({ [STORAGE_KEYS.OPENED_SLOTS]: state.openedSlots });
    showToast(`${vehicle.plate} · ${slotStart} tekrar Boş (Yeşil) durumuna alındı.`, "info");
  }

  renderAll({ preserveNotesInput: isEditingOperationalInput() });
}

/* ============================================================================
 * Profil Modalı
 * ========================================================================== */

function openProfileModal(mandatory = false) {
  state.isProfileMandatory = mandatory;
  els.profileError.classList.add("hidden");
  els.profileError.textContent = "";

  if (mandatory) {
    els.profileModalTitle.textContent = "Hoş Geldiniz";
    els.closeProfileModalBtn.classList.add("hidden");
    els.cancelProfileBtn.classList.add("hidden");
  } else {
    els.profileModalTitle.textContent = "Profili Düzenle";
    els.closeProfileModalBtn.classList.remove("hidden");
    els.cancelProfileBtn.classList.remove("hidden");
  }

  els.profileFullNameInput.value =
    state.userProfile && state.userProfile.fullName ? state.userProfile.fullName : "";
  els.profileModal.classList.remove("hidden");
  window.setTimeout(() => els.profileFullNameInput.focus(), 20);
}

function closeProfileModal() {
  if (state.isProfileMandatory) {
    return;
  }
  els.profileModal.classList.add("hidden");
}

async function handleProfileSubmit(event) {
  event.preventDefault();
  const fullName = els.profileFullNameInput.value.trim().replace(/\s+/g, " ");

  if (fullName.length < 2) {
    els.profileError.textContent = "Lütfen en az 2 karakterlik Ad Soyad girin.";
    els.profileError.classList.remove("hidden");
    els.profileFullNameInput.focus();
    return;
  }

  const nowIso = new Date().toISOString();
  state.userProfile = {
    fullName,
    createdAt: state.userProfile && state.userProfile.createdAt ? state.userProfile.createdAt : nowIso,
    updatedAt: nowIso
  };

  await StorageService.set({ [STORAGE_KEYS.USER_PROFILE]: state.userProfile });
  state.isProfileMandatory = false;
  els.profileModal.classList.add("hidden");
  renderProfileButton();
  showToast(`Profil kaydedildi: ${fullName}`, "success");
}

/* ============================================================================
 * Araç Ekleme / Düzenleme / Silme Modalları
 * ========================================================================== */

function openVehicleModalForAdd() {
  flushPendingNoteSave();
  els.vehicleModalTitle.textContent = "Yeni Araç Ekle";
  els.saveVehicleBtn.textContent = "Aracı Ekle";
  els.vehicleEditId.value = "";
  els.plateInput.value = "";
  els.gateSelect.value = GATES[0];
  els.targetDateInput.value = getIsoDateWithOffset(0);
  els.modalNotesInput.value = "";
  els.vehicleFormError.classList.add("hidden");
  els.vehicleFormError.textContent = "";

  els.vehicleModal.classList.remove("hidden");
  window.setTimeout(() => els.plateInput.focus(), 20);
}

function openVehicleModalForEdit(vehicleId) {
  const vehicle = getVehicleById(vehicleId);
  if (!vehicle) {
    return;
  }

  flushPendingNoteSave();
  els.vehicleModalTitle.textContent = "Aracı Düzenle";
  els.saveVehicleBtn.textContent = "Değişiklikleri Kaydet";
  els.vehicleEditId.value = vehicle.id;
  els.plateInput.value = vehicle.plate;
  els.gateSelect.value = GATES.includes(vehicle.gate) ? vehicle.gate : GATES[0];
  els.targetDateInput.value = vehicle.targetDate || getIsoDateWithOffset(0);
  els.modalNotesInput.value = vehicle.notes || "";
  els.vehicleFormError.classList.add("hidden");
  els.vehicleFormError.textContent = "";

  els.vehicleModal.classList.remove("hidden");
  window.setTimeout(() => els.plateInput.focus(), 20);
}

function closeVehicleModal() {
  els.vehicleModal.classList.add("hidden");
}

async function handleVehicleSubmit(event) {
  event.preventDefault();

  const editId = els.vehicleEditId.value.trim();
  const plate = normalizePlate(els.plateInput.value);
  const gate = els.gateSelect.value;
  const targetDate = els.targetDateInput.value;
  const notes = els.modalNotesInput.value.trim();

  if (plate.length < 4) {
    els.vehicleFormError.textContent = "Lütfen geçerli bir plaka girin (örn: 41 SRL 581).";
    els.vehicleFormError.classList.remove("hidden");
    els.plateInput.focus();
    return;
  }

  if (!GATES.includes(gate)) {
    els.vehicleFormError.textContent = "Lütfen geçerli bir sınır kapısı seçin.";
    els.vehicleFormError.classList.remove("hidden");
    return;
  }

  if (!targetDate) {
    els.vehicleFormError.textContent = "Lütfen hedef tarihi seçin.";
    els.vehicleFormError.classList.remove("hidden");
    els.targetDateInput.focus();
    return;
  }

  const duplicate = state.vehicles.find(
    (v) =>
      v.id !== editId &&
      v.plate === plate &&
      v.gate === gate &&
      v.targetDate === targetDate
  );
  if (duplicate) {
    els.vehicleFormError.textContent = "Bu plaka, kapı ve tarih zaten takipte.";
    els.vehicleFormError.classList.remove("hidden");
    els.plateInput.focus();
    return;
  }

  const nowIso = new Date().toISOString();
  let scheduleChanged = ensureScheduleExists(gate, targetDate);
  let openedSlotsChanged = false;
  let targetVehicleId = editId;

  if (editId) {
    const existing = getVehicleById(editId);
    if (!existing) {
      closeVehicleModal();
      return;
    }

    const routeChanged = existing.gate !== gate || existing.targetDate !== targetDate;
    existing.plate = plate;
    existing.gate = gate;
    existing.targetDate = targetDate;
    existing.notes = notes;
    existing.updatedAt = nowIso;

    if (routeChanged) {
      openedSlotsChanged = cleanupVehicleOpenedSlots(existing.id);
    }

    showToast(`${plate} bilgileri güncellendi.`, "success");
  } else {
    targetVehicleId = generateId("veh");
    const newVehicle = {
      id: targetVehicleId,
      plate,
      gate,
      targetDate,
      trailer: "",
      driver: "",
      phone: "",
      notes,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    state.vehicles.unshift(newVehicle);
    state.selectedVehicleId = targetVehicleId;

    // Aktif arama yeni aracı gizleyecekse aramayı temizle
    if (state.searchQuery.trim()) {
      const matches = getFilteredVehicles().some((v) => v.id === targetVehicleId);
      if (!matches) {
        state.searchQuery = "";
        els.searchInput.value = "";
        els.clearSearchBtn.classList.add("hidden");
      }
    }

    showToast(`${plate} takip listesine eklendi.`, "success");
  }

  const payload = {
    [STORAGE_KEYS.VEHICLES]: state.vehicles
  };
  if (scheduleChanged) {
    payload[STORAGE_KEYS.SLOT_SCHEDULES] = state.slotSchedules;
  }
  if (openedSlotsChanged) {
    payload[STORAGE_KEYS.OPENED_SLOTS] = state.openedSlots;
  }

  await StorageService.set(payload);
  state.selectedVehicleId = targetVehicleId;
  closeVehicleModal();
  renderAll();
}

function openDeleteModal(vehicleId) {
  const vehicle = getVehicleById(vehicleId);
  if (!vehicle) {
    return;
  }
  state.pendingDeleteVehicleId = vehicle.id;
  els.deleteConfirmText.textContent = `${vehicle.plate} (${vehicle.gate} · ${formatTurkishDate(vehicle.targetDate)}) aracını takipten kaldırmak istediğinize emin misiniz?`;
  els.deleteModal.classList.remove("hidden");
}

function closeDeleteModal() {
  state.pendingDeleteVehicleId = null;
  els.deleteModal.classList.add("hidden");
}

async function confirmDeleteVehicle() {
  const deleteId = state.pendingDeleteVehicleId;
  if (!deleteId) {
    closeDeleteModal();
    return;
  }

  await flushPendingNoteSave();
  const vehicle = getVehicleById(deleteId);
  state.vehicles = state.vehicles.filter((v) => v.id !== deleteId);
  const openedRemoved = cleanupVehicleOpenedSlots(deleteId);

  if (state.selectedVehicleId === deleteId) {
    const filtered = getFilteredVehicles();
    state.selectedVehicleId = filtered.length > 0 ? filtered[0].id : null;
  }

  const payload = {
    [STORAGE_KEYS.VEHICLES]: state.vehicles
  };
  if (openedRemoved) {
    payload[STORAGE_KEYS.OPENED_SLOTS] = state.openedSlots;
  }

  await StorageService.set(payload);
  closeDeleteModal();
  renderAll();

  if (vehicle) {
    showToast(`${vehicle.plate} listeden silindi.`, "info");
  }
}

/* ============================================================================
 * Başlatma ve Olay Dinleyicileri
 * ========================================================================== */

async function handleManualScan() {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
    showToast("Canlı tarama yalnızca Chrome eklentisi içinde çalışır.", "warning");
    return;
  }

  els.scanNowBtn.disabled = true;
  els.syncStatusBadge.className = "sync-status-pill is-scanning";
  els.syncStatusBadge.textContent = "Taranıyor...";

  try {
    const response = await chrome.runtime.sendMessage({ type: "TRIGGER_MANUAL_SCAN" });
    if (response && response.syncStatus) {
      state.syncStatus = response.syncStatus;
    }
    renderSyncStatus();

    if (response && response.ok) {
      const st = response.syncStatus && response.syncStatus.state;
      if (st === "rate_limited" || st === "blocked" || st === "error") {
        showToast(response.syncStatus.message, "warning");
      } else {
        showToast("Canlı randevu verileri güncellendi.", "success");
      }
    } else {
      showToast((response && response.error) || "Tarama tamamlanamadı.", "warning");
    }
  } catch (_err) {
    renderSyncStatus();
    showToast("Arka plan servisine ulaşılamadı.", "warning");
  }
}

async function handleTogglePolling() {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
    showToast("Bu işlem yalnızca Chrome eklentisi içinde çalışır.", "warning");
    return;
  }

  const nextPaused = !state.pollingPaused;
  els.togglePollingBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "SET_POLLING_PAUSED",
      paused: nextPaused
    });
    if (res && res.ok) {
      state.pollingPaused = Boolean(res.paused);
      if (res.syncStatus) {
        state.syncStatus = res.syncStatus;
      }
      renderSyncStatus();
      showToast(
        state.pollingPaused ? "Otomatik tarama duraklatıldı." : "Otomatik tarama devam ediyor.",
        state.pollingPaused ? "warning" : "success"
      );
    } else {
      showToast((res && res.error) || "Tarama durumu değiştirilemedi.", "warning");
    }
  } catch (_err) {
    showToast("Arka plan servisine ulaşılamadı.", "warning");
  } finally {
    els.togglePollingBtn.disabled = false;
  }
}

function formatLogTime(isoString) {
  if (!isoString) {
    return "--:--:--";
  }
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) {
    return "--:--:--";
  }
  return new Intl.DateTimeFormat("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(dt);
}

function renderScanLog() {
  els.scanLogList.textContent = "";
  const logs = Array.isArray(state.scanLog) ? state.scanLog.slice(0, 15) : [];

  if (logs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "scan-log-empty";
    empty.textContent = "Henüz kaydedilmiş arka plan olayı yok.";
    els.scanLogList.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const entry of logs) {
    const row = document.createElement("div");
    row.className = "scan-log-item";

    const timeSpan = document.createElement("span");
    timeSpan.className = "scan-log-time";
    timeSpan.textContent = formatLogTime(entry.at);

    const tagSpan = document.createElement("span");
    const logType = entry.type || "poll";
    tagSpan.className = `scan-log-tag tag-${logType}`;
    tagSpan.textContent = logType;

    const msgSpan = document.createElement("span");
    msgSpan.className = "scan-log-msg";
    msgSpan.textContent = entry.message || "";

    row.append(timeSpan, tagSpan, msgSpan);
    fragment.appendChild(row);
  }
  els.scanLogList.appendChild(fragment);
}

function openTestToolsModal() {
  const selected = getVehicleById(state.selectedVehicleId) || state.vehicles[0] || null;
  els.testTargetLabel.textContent = selected
    ? `Seçili araç: ${selected.plate} (${selected.gate} · ${formatTurkishDate(selected.targetDate)})`
    : "Seçili araç yok — testler için önce bir araç ekleyin.";
  renderScanLog();
  els.testToolsModal.classList.remove("hidden");
}

function closeTestToolsModal() {
  els.testToolsModal.classList.add("hidden");
}

async function runTestAction(buttonEl, messagePayload, onSuccess) {
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
    showToast("Test araçları yalnızca Chrome eklentisi içinde çalışır.", "warning");
    return;
  }

  const originalText = buttonEl.textContent;
  buttonEl.disabled = true;
  buttonEl.textContent = "Çalışıyor...";

  try {
    const res = await chrome.runtime.sendMessage(messagePayload);
    if (res && res.ok) {
      onSuccess(res);
    } else {
      showToast((res && res.error) || "Test işlemi başarısız oldu.", "warning");
    }
  } catch (_err) {
    showToast("Arka plan servisine ulaşılamadı.", "warning");
  } finally {
    buttonEl.disabled = false;
    buttonEl.textContent = originalText;
  }
}

function toggleProfileMenu(forceOpen = null) {
  const isHidden = els.profileMenu.classList.contains("hidden");
  const shouldOpen = forceOpen !== null ? forceOpen : isHidden;
  els.profileMenu.classList.toggle("hidden", !shouldOpen);
  els.profileBtn.setAttribute("aria-expanded", shouldOpen ? "true" : "false");
}

function closeProfileMenu() {
  if (!els.profileMenu.classList.contains("hidden")) {
    els.profileMenu.classList.add("hidden");
    els.profileBtn.setAttribute("aria-expanded", "false");
  }
}

async function handleToggleMidnightWatch() {
  closeProfileMenu();
  if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
    showToast("Bu işlem yalnızca Chrome eklentisi içinde çalışır.", "warning");
    return;
  }

  const nextEnabled = !(state.midnightWatch && state.midnightWatch.enabled !== false);
  try {
    const res = await chrome.runtime.sendMessage({
      type: "SET_MIDNIGHT_WATCH",
      enabled: nextEnabled
    });
    if (res && res.ok) {
      state.midnightWatch = res.midnightWatch;
      renderMidnightToggle();
      showToast(
        nextEnabled
          ? "00:00:02 yeni gün bildirimi etkinleştirildi."
          : "00:00:02 yeni gün bildirimi kapatıldı.",
        nextEnabled ? "success" : "info"
      );
    } else {
      showToast((res && res.error) || "Ayar güncellenemedi.", "warning");
    }
  } catch (_err) {
    showToast("Arka plan servisine ulaşılamadı.", "warning");
  }
}

async function handleClearDemoVehicles() {
  closeProfileMenu();
  await flushPendingNoteSave();

  const demoIds = new Set();
  for (const v of state.vehicles) {
    if (v && (v.isDemo === true || (typeof v.id === "string" && v.id.startsWith("veh_demo_")))) {
      demoIds.add(v.id);
    }
  }

  if (demoIds.size === 0) {
    showToast("Temizlenecek örnek araç bulunmuyor.", "info");
    return;
  }

  state.vehicles = state.vehicles.filter((v) => !demoIds.has(v.id));
  let openedChanged = false;
  for (const id of demoIds) {
    if (cleanupVehicleOpenedSlots(id)) {
      openedChanged = true;
    }
  }

  if (demoIds.has(state.selectedVehicleId)) {
    const filtered = getFilteredVehicles();
    state.selectedVehicleId = filtered.length > 0 ? filtered[0].id : null;
  }

  const payload = { [STORAGE_KEYS.VEHICLES]: state.vehicles };
  if (openedChanged) {
    payload[STORAGE_KEYS.OPENED_SLOTS] = state.openedSlots;
  }
  await StorageService.set(payload);
  renderAll();
  showToast(`${demoIds.size} örnek araç kaldırıldı.`, "success");
}

function bindEvents() {
  els.searchInput.addEventListener("input", handleSearchInput);
  els.clearSearchBtn.addEventListener("click", clearSearch);
  els.scanNowBtn.addEventListener("click", handleManualScan);
  els.togglePollingBtn.addEventListener("click", handleTogglePolling);

  els.addVehicleBtn.addEventListener("click", openVehicleModalForAdd);

  els.profileBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleProfileMenu();
  });
  els.menuEditProfileBtn.addEventListener("click", () => {
    closeProfileMenu();
    openProfileModal(false);
  });
  els.openTestToolsBtn.addEventListener("click", () => {
    closeProfileMenu();
    openTestToolsModal();
  });
  els.menuMidnightToggleBtn.addEventListener("click", handleToggleMidnightWatch);
  els.menuClearDemoBtn.addEventListener("click", handleClearDemoVehicles);

  document.addEventListener("click", (event) => {
    if (
      !els.profileMenu.classList.contains("hidden") &&
      !els.profileMenu.contains(event.target) &&
      !els.profileBtn.contains(event.target)
    ) {
      closeProfileMenu();
    }
  });

  els.editVehicleBtn.addEventListener("click", () => {
    if (state.selectedVehicleId) {
      openVehicleModalForEdit(state.selectedVehicleId);
    }
  });
  els.deleteVehicleBtn.addEventListener("click", () => {
    if (state.selectedVehicleId) {
      openDeleteModal(state.selectedVehicleId);
    }
  });

  els.vehicleTrailerInput.addEventListener("input", handleNotesInput);
  els.vehicleDriverInput.addEventListener("input", handleNotesInput);
  els.vehiclePhoneInput.addEventListener("input", handleNotesInput);
  els.vehicleNotesInput.addEventListener("input", handleNotesInput);
  els.copyNotesBtn.addEventListener("click", handleCopyNotes);

  els.profileForm.addEventListener("submit", handleProfileSubmit);
  els.closeProfileModalBtn.addEventListener("click", closeProfileModal);
  els.cancelProfileBtn.addEventListener("click", closeProfileModal);
  els.profileModal.addEventListener("click", (event) => {
    if (event.target === els.profileModal && !state.isProfileMandatory) {
      closeProfileModal();
    }
  });

  els.vehicleForm.addEventListener("submit", handleVehicleSubmit);
  els.closeVehicleModalBtn.addEventListener("click", closeVehicleModal);
  els.cancelVehicleBtn.addEventListener("click", closeVehicleModal);
  els.vehicleModal.addEventListener("click", (event) => {
    if (event.target === els.vehicleModal) {
      closeVehicleModal();
    }
  });

  els.cancelDeleteBtn.addEventListener("click", closeDeleteModal);
  els.confirmDeleteBtn.addEventListener("click", confirmDeleteVehicle);
  els.deleteModal.addEventListener("click", (event) => {
    if (event.target === els.deleteModal) {
      closeDeleteModal();
    }
  });

  els.closeTestToolsBtn.addEventListener("click", closeTestToolsModal);
  els.testToolsModal.addEventListener("click", (event) => {
    if (event.target === els.testToolsModal) {
      closeTestToolsModal();
    }
  });

  els.simAvailabilityBtn.addEventListener("click", () => {
    const vehicle = getVehicleById(state.selectedVehicleId) || state.vehicles[0];
    runTestAction(
      els.simAvailabilityBtn,
      { type: "SIMULATE_AVAILABILITY", vehicleId: vehicle ? vehicle.id : null },
      (res) => {
        showToast(`${res.plate} için 3 boş saat ve test bildirimi oluşturuldu.`, "success");
      }
    );
  });

  els.simNextDayBtn.addEventListener("click", () => {
    const vehicle = getVehicleById(state.selectedVehicleId) || state.vehicles[0];
    runTestAction(
      els.simNextDayBtn,
      { type: "SIMULATE_NEXT_DAY_PROMPT", vehicleId: vehicle ? vehicle.id : null },
      (res) => {
        showToast(`${res.plate} için Kabul/Red gün sonu bildirimi gönderildi.`, "info");
      }
    );
  });

  els.testLiveSelectorBtn.addEventListener("click", () => {
    const vehicle = getVehicleById(state.selectedVehicleId) || state.vehicles[0];
    runTestAction(
      els.testLiveSelectorBtn,
      { type: "TEST_CONTENT_SCRIPT_LIVE", vehicleId: vehicle ? vehicle.id : null },
      (res) => {
        showToast(`${res.gate} (${res.date} · ${res.slotStart}) canlı sekmede açıldı.`, "success");
      }
    );
  });

  els.testMidnightBtn.addEventListener("click", () => {
    runTestAction(
      els.testMidnightBtn,
      { type: "RUN_MIDNIGHT_CHECK_NOW" },
      (res) => {
        if (res.openedCount > 0) {
          showToast(`00:00 kontrolü: ${res.openedCount} yeni gün açılışı bildirildi.`, "success");
        } else {
          showToast("00:00 kontrolü tamamlandı: ufuk tarihlerde yeni açılış yok.", "info");
        }
      }
    );
  });

  els.clearSimulationBtn.addEventListener("click", () => {
    runTestAction(
      els.clearSimulationBtn,
      { type: "CLEAR_SIMULATION" },
      () => {
        showToast("Simülasyon temizlendi, gerçek kayıt geri yüklendi.", "info");
      }
    );
  });

  els.resetLiveScanBtn.addEventListener("click", async () => {
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      showToast("Test araçları yalnızca Chrome eklentisi içinde çalışır.", "warning");
      return;
    }

    const originalText = els.resetLiveScanBtn.textContent;
    els.resetLiveScanBtn.disabled = true;
    els.resetLiveScanBtn.textContent = "Çalışıyor...";

    try {
      await chrome.runtime.sendMessage({ type: "CLEAR_SIMULATION" });

      const inBackoff = state.syncStatus && Number(state.syncStatus.backoffUntil) > Date.now();
      if (inBackoff) {
        showToast("Simülasyon temizlendi (429 beklemesi sürdüğü için yeni istek atılmadı).", "info");
        return;
      }

      const scanRes = await chrome.runtime.sendMessage({ type: "TRIGGER_MANUAL_SCAN" });
      if (scanRes && scanRes.syncStatus) {
        state.syncStatus = scanRes.syncStatus;
        renderSyncStatus();
      }
      const st = scanRes && scanRes.syncStatus && scanRes.syncStatus.state;
      if (st === "rate_limited" || st === "blocked" || st === "error") {
        showToast(scanRes.syncStatus.message, "warning");
      } else {
        showToast("Simülasyon temizlendi ve canlı veriler yenilendi.", "success");
      }
    } catch (_err) {
      showToast("Arka plan servisine ulaşılamadı.", "warning");
    } finally {
      els.resetLiveScanBtn.disabled = false;
      els.resetLiveScanBtn.textContent = originalText;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (
      event.key === "/" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      const activeTag = document.activeElement ? document.activeElement.tagName : "";
      const isEditingField =
        activeTag === "INPUT" ||
        activeTag === "TEXTAREA" ||
        activeTag === "SELECT";
      const modalOpen =
        !els.testToolsModal.classList.contains("hidden") ||
        !els.deleteModal.classList.contains("hidden") ||
        !els.vehicleModal.classList.contains("hidden") ||
        !els.profileModal.classList.contains("hidden");

      if (!isEditingField && !modalOpen) {
        event.preventDefault();
        els.searchInput.focus();
        els.searchInput.select();
        return;
      }
    }

    if (event.key !== "Escape") {
      return;
    }
    closeProfileMenu();
    if (!els.testToolsModal.classList.contains("hidden")) {
      closeTestToolsModal();
    } else if (!els.deleteModal.classList.contains("hidden")) {
      closeDeleteModal();
    } else if (!els.vehicleModal.classList.contains("hidden")) {
      closeVehicleModal();
    } else if (!els.profileModal.classList.contains("hidden") && !state.isProfileMandatory) {
      closeProfileModal();
    }
  });

  window.addEventListener("beforeunload", () => {
    flushPendingNoteSave();
  });

  // 2. Aşamada arka plan scripti verileri güncellediğinde arayüzü anlık senkronize et
  StorageService.onExternalChange((changes) => {
    let shouldRender = false;
    let preserveNotes = false;

    if (changes[STORAGE_KEYS.USER_PROFILE]) {
      state.userProfile = changes[STORAGE_KEYS.USER_PROFILE].newValue || null;
      shouldRender = true;
      preserveNotes = true;
    }
    if (changes[STORAGE_KEYS.VEHICLES]) {
      state.vehicles = Array.isArray(changes[STORAGE_KEYS.VEHICLES].newValue)
        ? changes[STORAGE_KEYS.VEHICLES].newValue
        : [];
      shouldRender = true;
      preserveNotes = isEditingOperationalInput();
    }
    if (changes[STORAGE_KEYS.SLOT_SCHEDULES]) {
      state.slotSchedules = changes[STORAGE_KEYS.SLOT_SCHEDULES].newValue || {};
      shouldRender = true;
      preserveNotes = true;
    }
    if (changes[STORAGE_KEYS.OPENED_SLOTS]) {
      state.openedSlots = changes[STORAGE_KEYS.OPENED_SLOTS].newValue || {};
      shouldRender = true;
      preserveNotes = true;
    }
    if (changes[STORAGE_KEYS.SYNC_STATUS]) {
      state.syncStatus = changes[STORAGE_KEYS.SYNC_STATUS].newValue || null;
      shouldRender = true;
      preserveNotes = true;
    }
    if (changes[STORAGE_KEYS.POLLING_PAUSED]) {
      state.pollingPaused = Boolean(changes[STORAGE_KEYS.POLLING_PAUSED].newValue);
      shouldRender = true;
      preserveNotes = true;
    }
    if (changes[STORAGE_KEYS.MIDNIGHT_WATCH]) {
      state.midnightWatch = changes[STORAGE_KEYS.MIDNIGHT_WATCH].newValue || {
        enabled: true,
        gates: ["Hamzabeyli", "Cilvegözü"]
      };
      renderMidnightToggle();
    }
    if (changes[STORAGE_KEYS.SCAN_LOG]) {
      state.scanLog = Array.isArray(changes[STORAGE_KEYS.SCAN_LOG].newValue)
        ? changes[STORAGE_KEYS.SCAN_LOG].newValue
        : [];
      if (!els.testToolsModal.classList.contains("hidden")) {
        renderScanLog();
      }
    }

    if (shouldRender) {
      renderAll({ preserveNotesInput: preserveNotes });
    }
  });

  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || message.type !== "FOCUS_VEHICLE" || !message.vehicleId) {
        return;
      }

      (async () => {
        await flushPendingNoteSave();
        const target = getVehicleById(message.vehicleId);
        if (!target) {
          return;
        }

        if (state.searchQuery.trim()) {
          const visible = getFilteredVehicles().some((v) => v.id === target.id);
          if (!visible) {
            state.searchQuery = "";
            els.searchInput.value = "";
            els.clearSearchBtn.classList.add("hidden");
          }
        }

        state.selectedVehicleId = target.id;
        renderAll();

        const cards = els.vehicleList.querySelectorAll(".vehicle-card");
        for (const card of cards) {
          if (card.dataset && card.dataset.vehicleId === target.id) {
            card.scrollIntoView({ block: "nearest", behavior: "smooth" });
            break;
          }
        }
      })();
    });
  }
}

async function init() {
  bindEvents();

  const stored = await StorageService.get([
    STORAGE_KEYS.SCHEMA_VERSION,
    STORAGE_KEYS.USER_PROFILE,
    STORAGE_KEYS.VEHICLES,
    STORAGE_KEYS.SLOT_SCHEDULES,
    STORAGE_KEYS.OPENED_SLOTS,
    STORAGE_KEYS.DEMO_SEEDED,
    STORAGE_KEYS.SYNC_STATUS,
    STORAGE_KEYS.POLLING_PAUSED,
    STORAGE_KEYS.SCAN_LOG,
    STORAGE_KEYS.MIDNIGHT_WATCH
  ]);

  if (!stored[STORAGE_KEYS.DEMO_SEEDED]) {
    const seed = DemoSeedService.createInitialSeedData();
    state.vehicles = seed.vehicles;
    state.slotSchedules = seed.slotSchedules;
    state.openedSlots = seed.openedSlots;
    state.userProfile = stored[STORAGE_KEYS.USER_PROFILE] || null;

    await StorageService.set({
      [STORAGE_KEYS.SCHEMA_VERSION]: SCHEMA_VERSION,
      [STORAGE_KEYS.VEHICLES]: state.vehicles,
      [STORAGE_KEYS.SLOT_SCHEDULES]: state.slotSchedules,
      [STORAGE_KEYS.OPENED_SLOTS]: state.openedSlots,
      [STORAGE_KEYS.DEMO_SEEDED]: true
    });
  } else {
    state.userProfile = stored[STORAGE_KEYS.USER_PROFILE] || null;
    state.vehicles = Array.isArray(stored[STORAGE_KEYS.VEHICLES])
      ? stored[STORAGE_KEYS.VEHICLES]
      : [];
    state.slotSchedules = stored[STORAGE_KEYS.SLOT_SCHEDULES] || {};
    state.openedSlots = stored[STORAGE_KEYS.OPENED_SLOTS] || {};

    // Eksik takvimi olan araçlar varsa tamamla
    let addedSchedule = false;
    for (const v of state.vehicles) {
      if (ensureScheduleExists(v.gate, v.targetDate)) {
        addedSchedule = true;
      }
    }
    if (addedSchedule) {
      await StorageService.set({ [STORAGE_KEYS.SLOT_SCHEDULES]: state.slotSchedules });
    }
  }

  state.syncStatus = stored[STORAGE_KEYS.SYNC_STATUS] || null;
  state.pollingPaused = Boolean(stored[STORAGE_KEYS.POLLING_PAUSED]);
  state.midnightWatch = stored[STORAGE_KEYS.MIDNIGHT_WATCH] || {
    enabled: true,
    gates: ["Hamzabeyli", "Cilvegözü"]
  };
  state.scanLog = Array.isArray(stored[STORAGE_KEYS.SCAN_LOG]) ? stored[STORAGE_KEYS.SCAN_LOG] : [];

  // Opsiyonel URL parametresiyle araç seçimi (?vehicleId=...)
  const params = new URLSearchParams(window.location.search);
  const requestedId = params.get("vehicleId");
  if (requestedId && getVehicleById(requestedId)) {
    state.selectedVehicleId = requestedId;
  } else if (state.vehicles.length > 0) {
    state.selectedVehicleId = state.vehicles[0].id;
  }

  renderAll();

  if (!state.userProfile || !state.userProfile.fullName || !state.userProfile.fullName.trim()) {
    openProfileModal(true);
  }

  // Açılışta canlı veri eski (>2 dk) veya yoksa arka plan taramasını başlat (duraklatılmadıysa)
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage && state.vehicles.length > 0) {
    const sync = state.syncStatus;
    const lastTs = sync && sync.lastScanAt ? Date.parse(sync.lastScanAt) : 0;
    const inBackoff = sync && Number(sync.backoffUntil) > Date.now();
    const isStale = !lastTs || Number.isNaN(lastTs) || Date.now() - lastTs > 120000;
    if (!state.pollingPaused && !inBackoff && isStale && (!sync || sync.state !== "scanning")) {
      chrome.runtime.sendMessage({ type: "TRIGGER_MANUAL_SCAN" }, () => {
        void chrome.runtime.lastError;
      });
    }
  }
}

document.addEventListener("DOMContentLoaded", init);
