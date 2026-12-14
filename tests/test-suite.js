"use strict";

/**
 * Tır Parkı Randevu Takip - Kapsamlı Birim, Senaryo Simülasyonu ve Mutasyon Hedef Test Paketi
 * Headless Chrome (sıfır dış bağımlılık) üzerinde gerçek background.js, content.js,
 * dashboard.html ve dashboard.js kodlarını izole iframe/sandbox ortamlarında çalıştırır.
 */

(function runTestHarness() {
  const sources = {
    background: JSON.parse(document.getElementById("src-background").textContent),
    content: JSON.parse(document.getElementById("src-content").textContent),
    dashboardJs: JSON.parse(document.getElementById("src-dashboard-js").textContent),
    dashboardHtml: JSON.parse(document.getElementById("src-dashboard-html").textContent)
  };

  function assert(condition, message) {
    if (!condition) {
      throw new Error(message || "Assertion failed");
    }
  }

  function assertEqual(actual, expected, message) {
    if (actual !== expected) {
      throw new Error(
        `${message || "Expected equal"}: actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`
      );
    }
  }

  async function assertThrowsAsync(fn, expectedCode, message) {
    let threw = null;
    try {
      await fn();
    } catch (err) {
      threw = err;
    }
    assert(threw !== null, `${message || "Expected error to be thrown"} (no error thrown)`);
    if (expectedCode) {
      assertEqual(threw.code, expectedCode, `${message || "Error code mismatch"}`);
    }
    return threw;
  }

  function clone(val) {
    return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
  }

  function localDateOffsetIso(offsetDays) {
    const dt = new Date();
    dt.setHours(12, 0, 0, 0);
    dt.setDate(dt.getDate() + offsetDays);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const d = String(dt.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function makeApiPayload(overrides = {}) {
    const dilimler = [];
    const openMap = overrides.openMap || {};
    const closedSet = new Set(overrides.closedSlots || []);
    const pastSet = new Set(overrides.pastSlots || []);

    for (let i = 0; i < 48; i += 1) {
      const mins = i * 30;
      const h = String(Math.floor(mins / 60)).padStart(2, "0");
      const m = String(mins % 60).padStart(2, "0");
      const start = `${h}:${m}`;
      const remaining = Object.prototype.hasOwnProperty.call(openMap, start) ? openMap[start] : 0;
      dilimler.push({
        baslangicDakika: mins,
        baslangic: overrides.omitBaslangicFor === start ? undefined : start,
        bitis: start,
        kapasite: 15,
        kalan: remaining,
        acik: !pastSet.has(start),
        kapali: closedSet.has(start)
      });
    }

    const totalRemaining = Object.values(openMap).reduce((a, b) => a + b, 0);
    return {
      gun: overrides.gun || localDateOffsetIso(0),
      dilimDakika: 30,
      gunKapasite: 720,
      gunKalan: Object.prototype.hasOwnProperty.call(overrides, "gunKalan")
        ? overrides.gunKalan
        : totalRemaining,
      gunAlinabilir: Object.prototype.hasOwnProperty.call(overrides, "gunAlinabilir")
        ? overrides.gunAlinabilir
        : totalRemaining,
      dilimler
    };
  }

  function createChromeMock(initialStorage = {}) {
    const store = clone(initialStorage) || {};
    const storageListeners = [];
    const alarmMap = new Map();
    const alarmListeners = [];
    const notifMap = new Map();
    const createdNotifications = [];
    const notifClickListeners = [];
    const notifBtnListeners = [];
    const runtimeMsgListeners = [];
    const actionClickListeners = [];
    const tabsList = [];
    const badgeState = { text: "", color: "" };
    const calls = {
      fetchUrls: [],
      tabCreates: [],
      tabUpdates: [],
      tabMessages: [],
      windowUpdates: [],
      notifCreates: 0
    };
    let nextTabId = 100;

    const runtime = {
      lastError: null,
      getURL(path) {
        return `chrome-extension://test-ext-id/${String(path || "").replace(/^\/+/, "")}`;
      },
      onMessage: {
        addListener(fn) {
          runtimeMsgListeners.push(fn);
        }
      },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      sendMessage(msg, callback) {
        let settled = false;
        return new Promise((resolve) => {
          const finish = (resp) => {
            if (settled) return;
            settled = true;
            if (typeof callback === "function") {
              callback(resp);
            }
            resolve(resp);
          };
          for (const fn of runtimeMsgListeners) {
            const ret = fn(msg, { tab: { id: 999 } }, finish);
            if (ret === true) {
              return;
            }
          }
          finish(undefined);
        });
      }
    };

    const chromeMock = {
      runtime,
      storage: {
        local: {
          async get(keys) {
            const out = {};
            if (Array.isArray(keys)) {
              for (const k of keys) {
                if (Object.prototype.hasOwnProperty.call(store, k)) {
                  out[k] = clone(store[k]);
                }
              }
            } else if (typeof keys === "string") {
              if (Object.prototype.hasOwnProperty.call(store, keys)) {
                out[keys] = clone(store[keys]);
              }
            } else if (keys && typeof keys === "object") {
              for (const [k, defVal] of Object.entries(keys)) {
                out[k] = Object.prototype.hasOwnProperty.call(store, k) ? clone(store[k]) : clone(defVal);
              }
            } else {
              for (const [k, v] of Object.entries(store)) {
                out[k] = clone(v);
              }
            }
            return out;
          },
          async set(items) {
            const changes = {};
            for (const [k, v] of Object.entries(items || {})) {
              changes[k] = {
                oldValue: Object.prototype.hasOwnProperty.call(store, k) ? clone(store[k]) : undefined,
                newValue: clone(v)
              };
              store[k] = clone(v);
            }
            for (const fn of storageListeners) {
              fn(clone(changes), "local");
            }
          }
        },
        onChanged: {
          addListener(fn) {
            storageListeners.push(fn);
          }
        }
      },
      alarms: {
        async create(name, info) {
          alarmMap.set(name, { name, ...clone(info) });
        },
        async get(name) {
          return alarmMap.has(name) ? clone(alarmMap.get(name)) : undefined;
        },
        onAlarm: {
          addListener(fn) {
            alarmListeners.push(fn);
          }
        }
      },
      notifications: {
        create(id, options, cb) {
          const finalId = id || `notif_${Date.now()}`;
          notifMap.set(finalId, clone(options));
          createdNotifications.push({ id: finalId, options: clone(options), at: Date.now() });
          calls.notifCreates += 1;
          if (typeof cb === "function") cb(finalId);
        },
        clear(id, cb) {
          notifMap.delete(id);
          if (typeof cb === "function") cb(true);
        },
        onClicked: {
          addListener(fn) {
            notifClickListeners.push(fn);
          }
        },
        onButtonClicked: {
          addListener(fn) {
            notifBtnListeners.push(fn);
          }
        }
      },
      tabs: {
        async query(queryObj) {
          const urls = queryObj && Array.isArray(queryObj.url) ? queryObj.url : [];
          if (urls.length === 0) return clone(tabsList);
          return clone(
            tabsList.filter((t) =>
              urls.some((pattern) => {
                if (pattern.endsWith("*")) {
                  return String(t.url || "").startsWith(pattern.slice(0, -1));
                }
                return t.url === pattern;
              })
            )
          );
        },
        async create(opts) {
          const tab = {
            id: nextTabId++,
            url: opts.url,
            active: Boolean(opts.active),
            windowId: 1
          };
          tabsList.push(tab);
          calls.tabCreates.push(clone(tab));
          return clone(tab);
        },
        async update(tabId, opts) {
          const t = tabsList.find((item) => item.id === tabId);
          if (t) Object.assign(t, opts);
          calls.tabUpdates.push({ tabId, opts: clone(opts) });
          return clone(t || { id: tabId, ...opts });
        },
        async sendMessage(tabId, msg) {
          calls.tabMessages.push({ tabId, msg: clone(msg) });
          return { ok: true };
        }
      },
      windows: {
        async update(windowId, opts) {
          calls.windowUpdates.push({ windowId, opts: clone(opts) });
          return { id: windowId, ...opts };
        }
      },
      action: {
        async setBadgeText({ text }) {
          badgeState.text = text;
        },
        async setBadgeBackgroundColor({ color }) {
          badgeState.color = color;
        },
        onClicked: {
          addListener(fn) {
            actionClickListeners.push(fn);
          }
        }
      }
    };

    return {
      chromeMock,
      store,
      alarmMap,
      notifMap,
      createdNotifications,
      badgeState,
      calls,
      tabsList,
      async triggerRuntimeMessage(msg, sender = { tab: { id: 101 } }) {
        for (const fn of runtimeMsgListeners) {
          let handled = false;
          const resp = await new Promise((resolve) => {
            const ret = fn(msg, sender, (r) => {
              handled = true;
              resolve(r);
            });
            if (ret !== true && !handled) {
              resolve({ __unhandled: true });
            }
          });
          if (!resp || !resp.__unhandled) {
            return resp;
          }
        }
        return undefined;
      },
      async triggerNotifClick(id) {
        for (const fn of notifClickListeners) {
          await fn(id);
        }
      },
      async triggerNotifButton(id, btnIdx) {
        for (const fn of notifBtnListeners) {
          await fn(id, btnIdx);
        }
      },
      async triggerAlarm(name) {
        for (const fn of alarmListeners) {
          await fn({ name });
        }
      }
    };
  }

  function createIframeEnv() {
    const iframe = document.createElement("iframe");
    iframe.style.position = "fixed";
    iframe.style.left = "-9999px";
    iframe.style.top = "-9999px";
    iframe.style.width = "1024px";
    iframe.style.height = "768px";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";
    document.body.appendChild(iframe);
    return {
      iframe,
      win: iframe.contentWindow,
      doc: iframe.contentDocument,
      destroy() {
        iframe.remove();
      }
    };
  }

  function setupBackgroundContext(initialStorage = {}, fetchImpl = null) {
    const env = createIframeEnv();
    const mock = createChromeMock(initialStorage);
    const recordedDelays = [];
    const activeTimeouts = new Map();
    let timerSeq = 1;

    env.win.chrome = mock.chromeMock;
    env.win.fetch = async (url, opts) => {
      mock.calls.fetchUrls.push(String(url));
      if (fetchImpl) {
        return fetchImpl(String(url), opts);
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    };

    const origSetTimeout = env.win.setTimeout.bind(env.win);
    const origClearTimeout = env.win.clearTimeout.bind(env.win);

    env.win.setTimeout = (fn, ms = 0, ...args) => {
      const delay = Number(ms) || 0;
      if (delay >= 400) {
        recordedDelays.push(delay);
      }
      if (delay <= 5000) {
        const id = timerSeq++;
        Promise.resolve().then(() => {
          if (activeTimeouts.has(id)) {
            activeTimeouts.delete(id);
            fn(...args);
          }
        });
        activeTimeouts.set(id, fn);
        return id;
      }
      const id = origSetTimeout(fn, delay, ...args);
      activeTimeouts.set(id, fn);
      return id;
    };

    env.win.clearTimeout = (id) => {
      activeTimeouts.delete(id);
      origClearTimeout(id);
    };

    const exportedNames = [
      "STORAGE_KEYS", "SLOT_STARTS", "BACKOFF_STEPS_MS", "SLOT_COOLDOWN_MS",
      "getTodayIso", "addDaysIso", "addOneDay", "getScheduleKey",
      "isDemoVehicle", "getBackoffDurationMs", "getNextMidnightPlus2SecMs",
      "parseAvailabilityPayload", "buildNotOpenYetSchedule", "fetchGateDateSchedule",
      "computeScheduleDiff", "pruneOldData", "runPollCycle", "runMidnightNewDayCheck",
      "buildSimulatedSchedule", "updateActionBadge", "openOrFocusDashboard"
    ];

    const wrapped = `${sources.background}\nwindow.__bg = { ${exportedNames.join(", ")} };`;
    const scriptEl = env.doc.createElement("script");
    scriptEl.textContent = wrapped;
    env.doc.head.appendChild(scriptEl);

    return {
      env,
      win: env.win,
      bg: env.win.__bg,
      mock,
      recordedDelays,
      triggerPendingTimeoutByFn() {
        for (const [id, fn] of activeTimeouts.entries()) {
          activeTimeouts.delete(id);
          fn();
        }
      },
      destroy() {
        env.destroy();
      }
    };
  }

  function makeJsonResponse(status, data, contentType = "application/json; charset=utf-8") {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name) {
          return String(name).toLowerCase() === "content-type" ? contentType : null;
        }
      },
      async json() {
        return clone(data);
      }
    };
  }

  async function runContentScriptInDom({
    pathname = "/randevu/al",
    html = "",
    selection = null,
    useAutoDateTabClick = true,
    useAutoSlotPress = true,
    delaySlotMountMs = 0
  }) {
    const env = createIframeEnv();
    env.doc.open();
    env.doc.write(`<!doctype html><html><body>${html}</body></html>`);
    env.doc.close();

    let sendMsgCount = 0;
    const fakeChrome = {
      runtime: {
        async sendMessage(msg) {
          sendMsgCount += 1;
          if (msg && msg.type === "GET_PENDING_SELECTION") {
            return { selection: clone(selection) };
          }
          return null;
        }
      }
    };

    const windowProxy = new Proxy(env.win, {
      get(target, prop) {
        if (prop === "location") {
          return { pathname };
        }
        if (prop === "chrome") {
          return fakeChrome;
        }
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      }
    });

    if (useAutoDateTabClick) {
      env.doc.addEventListener("click", (ev) => {
        const btn = ev.target && ev.target.closest ? ev.target.closest("button.gun-sekme") : null;
        if (btn && !btn.disabled) {
          btn.setAttribute("aria-selected", "true");
          const grid = env.doc.getElementById("slotIzgara");
          if (grid && btn.dataset.gun) {
            const applyKey = () => {
              grid.dataset.anahtar = `${btn.dataset.gun}|30|48`;
            };
            if (delaySlotMountMs > 0) {
              setTimeout(applyKey, delaySlotMountMs);
            } else {
              applyKey();
            }
          }
        }
      });
    }

    if (useAutoSlotPress) {
      env.doc.addEventListener("click", (ev) => {
        const slot = ev.target && ev.target.closest ? ev.target.closest("button.slot") : null;
        if (slot && !slot.disabled && !slot.classList.contains("slot-dolu")) {
          slot.setAttribute("aria-pressed", "true");
        }
      });
    }

    const runner = new env.win.Function("window", "document", "chrome", sources.content);
    runner(windowProxy, env.doc, fakeChrome);

    // content.js waitForCondition & sleep(250) adımlarının tamamlanması için bekle
    await new Promise((r) => setTimeout(r, delaySlotMountMs + 420));

    return {
      env,
      doc: env.doc,
      sendMsgCount,
      getBanner() {
        return env.doc.getElementById("tir-takip-helper-banner");
      },
      destroy() {
        env.destroy();
      }
    };
  }

  async function setupDashboardContext({
    initialStorage = {},
    messageHandler = null,
    skipAutoInit = false
  } = {}) {
    const env = createIframeEnv();
    const mock = createChromeMock(initialStorage);
    const copiedTexts = [];

    const cleanedHtml = sources.dashboardHtml
      .replace(/<link rel="stylesheet" href="style\.css">\s*/i, "<style>.hidden { display: none !important; }</style>")
      .replace(/<script src="dashboard\.js" defer><\/script>\s*/i, "");

    env.doc.open();
    env.doc.write(cleanedHtml);
    env.doc.close();

    env.win.chrome = {
      ...mock.chromeMock,
      runtime: {
        ...mock.chromeMock.runtime,
        sendMessage(msg, cb) {
          mock.calls.tabMessages.push({ msg: clone(msg) });
          return new Promise((resolve) => {
            Promise.resolve(messageHandler ? messageHandler(msg) : { ok: true }).then((resp) => {
              if (typeof cb === "function") cb(resp);
              resolve(resp);
            });
          });
        }
      }
    };

    try {
      Object.defineProperty(env.win.navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText(text) {
            copiedTexts.push(text);
          }
        }
      });
    } catch (_err) {
      // ignore if readonly
    }

    const exportedDash = [
      "state", "els", "normalizePlate", "getFilteredVehicles", "getVehicleSummary",
      "buildCopyPayload", "handleSlotClick", "handleVehicleSubmit", "handleClearDemoVehicles",
      "selectVehicle", "handleSearchInput", "flushPendingNoteSave", "init", "renderAll"
    ];
    const patchedJs = sources.dashboardJs.replace(
      'document.addEventListener("DOMContentLoaded", init);',
      `window.__dash = { ${exportedDash.join(", ")} };`
    );

    const scriptEl = env.doc.createElement("script");
    scriptEl.textContent = patchedJs;
    env.doc.head.appendChild(scriptEl);

    if (!skipAutoInit) {
      await env.win.__dash.init();
    }

    return {
      env,
      win: env.win,
      doc: env.doc,
      dash: env.win.__dash,
      mock,
      copiedTexts,
      destroy() {
        env.destroy();
      }
    };
  }

  /* ============================================================================
   * Test Kayıt Listesi (Birim + Senaryo Simülasyonları)
   * ========================================================================== */

  const tests = [];
  function test(name, fn) {
    tests.push({ name, fn });
  }

  // --- 1. background.js: API Parser & HTTP Hata Matrisi ---

  test("BG01: parseAvailabilityPayload acik/dolu/kapali/gecmis slotlari dogru ayristirir", () => {
    const ctx = setupBackgroundContext();
    try {
      const payload = makeApiPayload({
        openMap: { "09:30": 3, "14:00": 1 },
        closedSlots: ["02:00"],
        pastSlots: ["00:00", "00:30"]
      });
      const res = ctx.bg.parseAvailabilityPayload("Hamzabeyli", payload.gun, payload);
      assertEqual(res.availableCount, 2, "availableCount");
      assertEqual(res.dayOpened, true, "dayOpened");
      assertEqual(res.slots["09:30"], "available", "09:30 slot");
      assertEqual(res.slotDetails["09:30"].remaining, 3, "09:30 remaining");
      assertEqual(res.slots["02:00"], "full", "02:00 closed");
      assertEqual(res.slotDetails["02:00"].reason, "closed", "02:00 reason");
      assertEqual(res.slots["00:00"], "full", "00:00 past");
      assertEqual(res.slotDetails["00:00"].reason, "past", "00:00 reason");
    } finally {
      ctx.destroy();
    }
  });

  test("BG02: parseAvailabilityPayload Hamzabeyli tuzagi (gunKalan>0 ama gunAlinabilir=0) -> hepsi dolu", () => {
    const ctx = setupBackgroundContext();
    try {
      const payload = makeApiPayload({
        openMap: { "10:00": 4, "11:00": 2 },
        gunKalan: 6,
        gunAlinabilir: 0
      });
      const res = ctx.bg.parseAvailabilityPayload("Hamzabeyli", payload.gun, payload);
      assertEqual(res.availableCount, 0, "availableCount must be 0 when gunAlinabilir=0");
      assertEqual(res.dayOpened, false, "dayOpened must be false");
      assertEqual(res.slots["10:00"], "full", "10:00 must be full");
    } finally {
      ctx.destroy();
    }
  });

  test("BG03: parseAvailabilityPayload baslangic eksikse baslangicDakika kullanir", () => {
    const ctx = setupBackgroundContext();
    try {
      const payload = makeApiPayload({
        openMap: { "10:30": 2 },
        omitBaslangicFor: "10:30"
      });
      const res = ctx.bg.parseAvailabilityPayload("Cilvegözü", payload.gun, payload);
      assertEqual(res.slots["10:30"], "available", "10:30 derived from baslangicDakika");
      assertEqual(res.availableCount, 1, "availableCount");
    } finally {
      ctx.destroy();
    }
  });

  test("BG04: fetchGateDateSchedule HTTP 400 ve 404 tarihlerini notOpenYet dondurur (hata firlatmaz)", async () => {
    const today = localDateOffsetIso(5);
    let statusToSend = 400;
    const ctx = setupBackgroundContext({}, async () => makeJsonResponse(statusToSend, { error: "not open" }));
    try {
      const r400 = await ctx.bg.fetchGateDateSchedule("Hamzabeyli", today);
      assertEqual(r400.notOpenYet, true, "HTTP 400 -> notOpenYet");
      assertEqual(r400.dayOpened, false, "HTTP 400 -> dayOpened false");
      assertEqual(r400.source, "live", "HTTP 400 -> source live");
      assertEqual(r400.slotDetails["12:00"].reason, "not_open_yet", "reason not_open_yet");

      statusToSend = 404;
      const r404 = await ctx.bg.fetchGateDateSchedule("Cilvegözü", today);
      assertEqual(r404.notOpenYet, true, "HTTP 404 -> notOpenYet");
    } finally {
      ctx.destroy();
    }
  });

  test("BG05: fetchGateDateSchedule HTTP 429, 403/HTML, 500, invalid JSON, timeout ve gecersiz kapi hatalarini siniflandirir", async () => {
    let mode = "429";
    const ctx = setupBackgroundContext({}, async (_url, opts) => {
      if (mode === "429") return makeJsonResponse(429, { error: "traffic_blocked" });
      if (mode === "403") return makeJsonResponse(403, { error: "forbidden" });
      if (mode === "html") return { ok: true, status: 200, headers: { get: () => "text/html" }, async json() { return {}; } };
      if (mode === "500") return makeJsonResponse(500, { err: "srv" });
      if (mode === "badjson") return { ok: true, status: 200, headers: { get: () => "application/json" }, async json() { throw new SyntaxError("bad"); } };
      if (mode === "timeout") {
        const e = new Error("Aborted");
        e.name = "AbortError";
        throw e;
      }
      return makeJsonResponse(200, makeApiPayload());
    });
    try {
      mode = "429";
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Hamzabeyli", "2026-12-20"), "RATE_LIMITED");
      mode = "403";
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Hamzabeyli", "2026-12-20"), "BLOCKED");
      mode = "html";
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Hamzabeyli", "2026-12-20"), "BLOCKED");
      mode = "500";
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Hamzabeyli", "2026-12-20"), "HTTP_ERROR");
      mode = "badjson";
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Hamzabeyli", "2026-12-20"), "PARSE_ERROR");
      mode = "timeout";
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Hamzabeyli", "2026-12-20"), "TIMEOUT");
      await assertThrowsAsync(() => ctx.bg.fetchGateDateSchedule("Kapıkule", "2026-12-20"), "INVALID_GATE");
    } finally {
      ctx.destroy();
    }
  });

  // --- 2. background.js: State-Change (0 -> 1) & Bildirim Motoru ---

  test("BG06: computeScheduleDiff demo veya bos onceki kayitta baseline doner, dayTransition tespit eder", () => {
    const ctx = setupBackgroundContext();
    try {
      const tomorrow = localDateOffsetIso(1);
      const nextLive = ctx.bg.parseAvailabilityPayload("Hamzabeyli", tomorrow, makeApiPayload({ gun: tomorrow, openMap: { "10:00": 2 } }));
      const diffNone = ctx.bg.computeScheduleDiff(null, nextLive);
      assertEqual(diffNone.isBaseline, true, "null prev -> baseline");

      const demoPrev = { ...clone(nextLive), source: "demo" };
      const diffDemo = ctx.bg.computeScheduleDiff(demoPrev, nextLive);
      assertEqual(diffDemo.isBaseline, true, "demo prev -> baseline");

      const fullLive = ctx.bg.parseAvailabilityPayload("Hamzabeyli", tomorrow, makeApiPayload({ gun: tomorrow, openMap: {} }));
      const diffTrans = ctx.bg.computeScheduleDiff(fullLive, nextLive);
      assertEqual(diffTrans.isBaseline, false, "live->live not baseline");
      assertEqual(diffTrans.dayTransition, true, "0->1 dayTransition true");
      assertEqual(diffTrans.newlyAvailableSlots.length, 1, "1 new slot");
    } finally {
      ctx.destroy();
    }
  });

  test("BG07: 0 -> 1 gecisinde tek bildirim, ayni veri tekrarinda dedupe, 0 -> 1 dongusunde imza sifirlanip yeniden bildirim", async () => {
    const targetDay = localDateOffsetIso(1);
    const key = `Hamzabeyli|${targetDay}`;
    let openMap = {};
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "veh_1", plate: "41 ABC 001", gate: "Hamzabeyli", targetDate: targetDay }],
        slotSchedules: {}
      },
      async () => makeJsonResponse(200, makeApiPayload({ gun: targetDay, openMap }))
    );
    try {
      assert(ctx.bg.SLOT_STARTS.length === 48, "48 slots");
      // 1) Baseline (0 bos)
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 0, "baseline 0 notif");

      // 2) 0 -> 2 bosluk (ilk gercek bildirim)
      openMap = { "10:00": 2, "14:00": 1 };
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 1, "0->2 transition notif");
      assertEqual(ctx.mock.createdNotifications[0].id, "slot_avail_veh_1", "deterministic id");
      assert(ctx.mock.store.lastNotifiedSignature.veh_1.includes("10:00,14:00"), "signature recorded");

      // 3) Kapanip ayni imzayla yeniden gelse bile dedupe engeller
      const fakeNotOpenPrev = { ...ctx.mock.store.slotSchedules[key], availableCount: 0, dayOpened: false, slots: { ...ctx.mock.store.slotSchedules[key].slots } };
      for (const s of ctx.bg.SLOT_STARTS) fakeNotOpenPrev.slots[s] = "full";
      ctx.mock.store.slotSchedules[key] = fakeNotOpenPrev;
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 1, "same signature suppressed by lastNotifiedSignature");

      // 4) Gecici tam doluluk (availableCount=0) signature temizler, ardindan yeni slotta yeniden bildirir
      openMap = {};
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.store.lastNotifiedSignature.veh_1, undefined, "signature cleared when 0 available");

      openMap = { "18:00": 1 };
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 2, "re-notified on new slot after 0");
    } finally {
      ctx.destroy();
    }
  });

  test("BG08: 5 dk slot soguma suresi hizli ac-kapa spamini engeller", async () => {
    const targetDay = localDateOffsetIso(1);
    const key = `Cilvegözü|${targetDay}`;
    let openMap = {};
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "veh_cd", plate: "31 CD 100", gate: "Cilvegözü", targetDate: targetDay }],
        slotSchedules: {}
      },
      async () => makeJsonResponse(200, makeApiPayload({ gun: targetDay, openMap }))
    );
    try {
      // Baseline 0 bos ile baslat
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 0, "baseline 0 notif");

      // 09:00 acildi -> bildirim #1
      openMap = { "09:00": 2 };
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 1, "first notif sent");

      // Farkli bir slot (11:00) acildi -> bildirim #2
      openMap = { "11:00": 1 };
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 2, "new slot 11:00 notified");

      // 11:00 hala acikken 09:00 yeniden acilirsa 5 dk cooldown nedeniyle bildirim ATILMAMALI
      ctx.mock.store.slotSchedules[key].slots["09:00"] = "full";
      ctx.mock.store.slotSchedules[key].availableCount = 1;
      openMap = { "09:00": 1, "11:00": 1 };
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 2, "09:00 blocked by 5m cooldown");
    } finally {
      ctx.destroy();
    }
  });

  test("BG09: notOpenYet -> acik gecisinde newlyOpenedDay true ve (Yeni gun acildi) etiketi yazilir", async () => {
    const today = localDateOffsetIso(2);
    let httpStatus = 400;
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "veh_nd", plate: "06 YN 002", gate: "Hamzabeyli", targetDate: today }]
      },
      async () =>
        httpStatus === 400
          ? makeJsonResponse(400, { err: "closed" })
          : makeJsonResponse(200, makeApiPayload({ gun: today, openMap: { "08:00": 3 } }))
    );
    try {
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 0, "notOpenYet initial -> 0 notif");
      httpStatus = 200;
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 1, "newlyOpenedDay -> 1 notif");
      assert(
        ctx.mock.createdNotifications[0].options.contextMessage.includes("Yeni gün açıldı"),
        "contextMessage mentions Yeni gün açıldı"
      );
    } finally {
      ctx.destroy();
    }
  });

  // --- 3. background.js: Backoff, Rate-Limit, Yarış Durumu, Demo Hariç Tutma ---

  test("BG10: Kademeli 429 beklemesi (90s -> 3m -> 5m), global engelleme ve basarida sifirlama", async () => {
    const today = localDateOffsetIso(0);
    let mode = "429";
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "veh_rl", plate: "41 RL 429", gate: "Hamzabeyli", targetDate: today }]
      },
      async () =>
        mode === "429"
          ? makeJsonResponse(429, { error: "traffic_blocked" })
          : makeJsonResponse(200, makeApiPayload({ gun: today }))
    );
    try {
      // 1. 429 -> 90 sn (streak=1)
      let st = await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(st.state, "rate_limited", "1st 429 state");
      assertEqual(ctx.mock.store.backoffStreak, 1, "streak 1");
      let diffMs = ctx.mock.store.backoffUntil - Date.now();
      assert(diffMs > 75000 && diffMs <= 91000, `1st backoff ~90s got ${diffMs}`);

      // Aktif backoff iken manual, midnight ve TEST_CONTENT_SCRIPT_LIVE fetch atamaz
      const beforeFetchCount = ctx.mock.calls.fetchUrls.length;
      await ctx.bg.runPollCycle({ trigger: "manual" });
      await ctx.bg.runMidnightNewDayCheck({ force: true });
      const liveTestResp = await ctx.mock.triggerRuntimeMessage({ type: "TEST_CONTENT_SCRIPT_LIVE" });
      assertEqual(liveTestResp.ok, false, "live test blocked during backoff");
      assertEqual(ctx.mock.calls.fetchUrls.length, beforeFetchCount, "0 fetches allowed during active backoff");

      // 2. 429 (backoff suresi gecmis gibi ayarla) -> 3 dk (streak=2)
      ctx.mock.store.backoffUntil = Date.now() - 1000;
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.store.backoffStreak, 2, "streak 2");
      diffMs = ctx.mock.store.backoffUntil - Date.now();
      assert(diffMs > 165000 && diffMs <= 181000, `2nd backoff ~180s got ${diffMs}`);

      // 3. 429 -> 5 dk (streak=3)
      ctx.mock.store.backoffUntil = Date.now() - 1000;
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.store.backoffStreak, 3, "streak 3");
      diffMs = ctx.mock.store.backoffUntil - Date.now();
      assert(diffMs > 285000 && diffMs <= 301000, `3rd backoff ~300s got ${diffMs}`);

      // Basarili taramada streak ve backoffUntil sifirlanir
      ctx.mock.store.backoffUntil = Date.now() - 1000;
      mode = "ok";
      st = await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(st.state, "ok", "recovered to ok");
      assertEqual(ctx.mock.store.backoffStreak, 0, "streak reset");
      assertEqual(ctx.mock.store.backoffUntil, 0, "backoffUntil reset");
    } finally {
      ctx.destroy();
    }
  });

  test("BG11: Coklu kapi-tarih taramasinda >=2000ms istek araligi ve tazelik TTL calisir", async () => {
    const today = localDateOffsetIso(0);
    const tomorrow = localDateOffsetIso(1);
    const ctx = setupBackgroundContext(
      {
        vehicles: [
          { id: "v1", plate: "41 AA 111", gate: "Hamzabeyli", targetDate: today },
          { id: "v2", plate: "31 BB 222", gate: "Cilvegözü", targetDate: tomorrow }
        ]
      },
      async () => makeJsonResponse(200, makeApiPayload({ gun: today }))
    );
    try {
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.calls.fetchUrls.length, 2, "2 unique pairs fetched");
      assert(ctx.recordedDelays.some((d) => d >= 2000), "REQUEST_SPACING_MS >= 2000ms recorded");

      // Hemen ardindan alarm tetiklenirse tazelik TTL (50s) nedeniyle 0 fetch atilir
      const countAfterManual = ctx.mock.calls.fetchUrls.length;
      await ctx.bg.runPollCycle({ trigger: "alarm" });
      assertEqual(ctx.mock.calls.fetchUrls.length, countAfterManual, "alarm skipped fresh live pairs");

      // Manual tekrar zorla ceker
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.calls.fetchUrls.length, countAfterManual + 2, "manual bypassed freshness TTL");
    } finally {
      ctx.destroy();
    }
  });

  test("BG12: Gercek arac varken veh_demo_* araclar canli taranmaz ve gun sonu bildirimi almaz", async () => {
    const tomorrow = localDateOffsetIso(1);
    const yesterday = localDateOffsetIso(-1);
    const ctx = setupBackgroundContext(
      {
        vehicles: [
          { id: "veh_demo_future", isDemo: true, plate: "41 DEMO 2", gate: "Cilvegözü", targetDate: tomorrow },
          { id: "veh_demo_past", isDemo: true, plate: "41 DEMO 1", gate: "Cilvegözü", targetDate: yesterday },
          { id: "veh_real_1", plate: "34 REAL 1", gate: "Hamzabeyli", targetDate: tomorrow }
        ]
      },
      async () => makeJsonResponse(200, makeApiPayload({ gun: tomorrow }))
    );
    try {
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.calls.fetchUrls.length, 1, "only real vehicle gate fetched");
      assert(ctx.mock.calls.fetchUrls[0].includes("hamzabeyli"), "fetched Hamzabeyli only");
      assertEqual(ctx.mock.createdNotifications.length, 0, "demo vehicle did not receive end-of-day notif");
    } finally {
      ctx.destroy();
    }
  });

  test("BG13: pollingPaused durumunda alarm tarama yapmaz ve rozet '||' olur", async () => {
    const today = localDateOffsetIso(0);
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "v1", plate: "41 P 1", gate: "Hamzabeyli", targetDate: today }],
        pollingPaused: true
      },
      async () => makeJsonResponse(200, makeApiPayload())
    );
    try {
      const st = await ctx.bg.runPollCycle({ trigger: "alarm" });
      assertEqual(st.state, "paused", "paused state");
      assertEqual(ctx.mock.calls.fetchUrls.length, 0, "0 fetches while paused");
      assertEqual(ctx.mock.badgeState.text, "||", "paused badge");
    } finally {
      ctx.destroy();
    }
  });

  test("BG14: Tarama sirasinda kullanicinin actigi (hala bos) slot korunur, dolan slot temizlenir", async () => {
    const today = localDateOffsetIso(0);
    let ctx;
    ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "v_race", plate: "41 RC 1", gate: "Hamzabeyli", targetDate: today }],
        openedSlots: { "v_race|09:00": { slot: "09:00" } }
      },
      async () => {
        // Fetch devam ederken kullanici 12:00 slotunu acmis gibi simule et
        ctx.mock.store.openedSlots["v_race|12:00"] = { slot: "12:00" };
        // 09:00 dolmus, 12:00 hala bos gelsin
        return makeJsonResponse(200, makeApiPayload({ gun: today, openMap: { "12:00": 2 } }));
      }
    );
    try {
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.store.openedSlots["v_race|09:00"], undefined, "full slot 09:00 cleaned");
      assert(Boolean(ctx.mock.store.openedSlots["v_race|12:00"]), "newly opened available slot 12:00 preserved");
    } finally {
      ctx.destroy();
    }
  });

  test("BG15: pruneOldData sahipsiz eski takvimleri ve silinen arac metadata kayitlarini temizler", () => {
    const ctx = setupBackgroundContext();
    try {
      const today = localDateOffsetIso(0);
      const oldDate = localDateOffsetIso(-5);
      const schedules = {
        [`Hamzabeyli|${oldDate}`]: { gate: "Hamzabeyli", date: oldDate },
        [`Cilvegözü|${oldDate}`]: { gate: "Cilvegözü", date: oldDate },
        [`Hamzabeyli|${today}`]: { gate: "Hamzabeyli", date: today }
      };
      const vehicles = [{ id: "v_keep", gate: "Cilvegözü", targetDate: oldDate }];
      const endOfDay = { v_keep: oldDate, v_deleted: oldDate };
      const sigs = { v_keep: "x", v_deleted: "y" };
      const cooldowns = {
        "v_keep|10:00": Date.now() - 1000,
        "v_old|10:00": Date.now() - (ctx.bg.SLOT_COOLDOWN_MS + 5000)
      };

      ctx.bg.pruneOldData(vehicles, schedules, endOfDay, cooldowns, sigs, today);
      assertEqual(schedules[`Hamzabeyli|${oldDate}`], undefined, "unreferenced old schedule removed");
      assert(Boolean(schedules[`Cilvegözü|${oldDate}`]), "referenced old schedule kept");
      assert(Boolean(schedules[`Hamzabeyli|${today}`]), "recent schedule kept");
      assertEqual(endOfDay.v_deleted, undefined, "deleted vehicle eod removed");
      assertEqual(sigs.v_deleted, undefined, "deleted vehicle sig removed");
      assertEqual(cooldowns["v_old|10:00"], undefined, "expired cooldown removed");
      assert(typeof cooldowns["v_keep|10:00"] === "number", "fresh cooldown kept");
    } finally {
      ctx.destroy();
    }
  });

  // --- 4. background.js: Gün Sonu, 00:00:02 Cron, Bildirim Tıklama, Simülasyon ---

  test("BG16: Gun sonu devri (Kabul +1 gun / bugun + openedSlots temizligi, Red tarihi korur)", async () => {
    const today = localDateOffsetIso(0);
    const yesterday = localDateOffsetIso(-1);
    const tomorrow = localDateOffsetIso(1);
    const ctx = setupBackgroundContext(
      {
        vehicles: [
          { id: "v_kabul", plate: "41 KB 1", gate: "Hamzabeyli", targetDate: yesterday },
          { id: "v_red", plate: "41 RD 2", gate: "Cilvegözü", targetDate: yesterday }
        ],
        openedSlots: { "v_kabul|10:00": { slot: "10:00" } }
      },
      async () => makeJsonResponse(200, makeApiPayload({ gun: today }))
    );
    try {
      // Once v_kabul icin Kabul testi
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(ctx.mock.createdNotifications.length, 1, "v_kabul with openedSlot skipped, only v_red gets prompt initially");
      assertEqual(ctx.mock.createdNotifications[0].id, "next_day_v_red", "v_red prompted");

      // v_red icin Red (buttonIndex=1)
      await ctx.mock.triggerNotifButton("next_day_v_red", 1);
      assertEqual(ctx.mock.store.vehicles[1].targetDate, yesterday, "Red keeps date unchanged");

      // v_kabul openedSlot kaldir ve tekrar tarama ile prompt olustur -> Kabul (buttonIndex=0)
      delete ctx.mock.store.openedSlots["v_kabul|10:00"];
      ctx.mock.store.vehicles[0].targetDate = today; // bugun 22:00 sonrasi veya gecmis test icin yesterday yapalim
      ctx.mock.store.vehicles[0].targetDate = yesterday;
      await ctx.bg.runPollCycle({ trigger: "manual" });
      assert(ctx.mock.notifMap.has("next_day_v_kabul"), "next_day_v_kabul created");

      await ctx.mock.triggerNotifButton("next_day_v_kabul", 0);
      assertEqual(ctx.mock.store.vehicles[0].targetDate, today, "Kabul rolls yesterday up to today");

      // Bugun icin +1 yarina gecis testi
      delete ctx.mock.store.endOfDayPrompted.v_kabul;
      await ctx.bg.createSimulatedNextDayForTest;
      await ctx.mock.triggerRuntimeMessage({ type: "SIMULATE_NEXT_DAY_PROMPT", vehicleId: "v_kabul" });
      ctx.mock.store.openedSlots["v_kabul|12:00"] = { slot: "12:00" };
      await ctx.mock.triggerNotifButton("next_day_v_kabul", 0);
      assertEqual(ctx.mock.store.vehicles[0].targetDate, tomorrow, "Kabul rolls today to tomorrow");
      assertEqual(ctx.mock.store.openedSlots["v_kabul|12:00"], undefined, "Kabul clears vehicle openedSlots");
    } finally {
      ctx.destroy();
    }
  });

  test("BG17: getNextMidnightPlus2SecMs daima ertesi gun 00:00:02.000 uretir", () => {
    const ctx = setupBackgroundContext();
    try {
      const nextMs = ctx.bg.getNextMidnightPlus2SecMs();
      const dt = new Date(nextMs);
      assert(nextMs > Date.now(), "future timestamp");
      assertEqual(dt.getHours(), 0, "hour 00");
      assertEqual(dt.getMinutes(), 0, "minute 00");
      assertEqual(dt.getSeconds(), 2, "second 02");
      assertEqual(dt.getMilliseconds(), 0, "ms 000");
    } finally {
      ctx.destroy();
    }
  });

  test("BG18: runMidnightNewDayCheck skip kurallari, force bayragi, ufuk bildirimi ve new_day bildirim tiklamasi", async () => {
    const today = localDateOffsetIso(0);
    const horizon3 = localDateOffsetIso(3);
    const horizon4 = localDateOffsetIso(4);

    const ctx = setupBackgroundContext(
      {
        vehicles: [
          { id: "veh_hz3", plate: "41 HZ 003", gate: "Hamzabeyli", targetDate: horizon3 },
          { id: "veh_cg", plate: "31 CG 001", gate: "Cilvegözü", targetDate: today }
        ],
        midnightWatch: { enabled: false, gates: ["Hamzabeyli", "Cilvegözü"] }
      },
      async (url) => {
        if (url.includes(`hamzabeyli?gun=${horizon3}`)) {
          return makeJsonResponse(200, makeApiPayload({ gun: horizon3, openMap: { "10:00": 2 } }));
        }
        if (url.includes("400")) {
          return makeJsonResponse(400, {});
        }
        return makeJsonResponse(200, makeApiPayload({ gun: today }));
      }
    );
    try {
      // 1) Kapaliyken otomatik tetik atlanir
      const skipped = await ctx.bg.runMidnightNewDayCheck({ force: false });
      assertEqual(skipped.skipped, true, "skipped when midnightWatch disabled");
      assertEqual(ctx.mock.calls.fetchUrls.length, 0, "0 fetches when disabled");

      // 2) force=true calistiginda tarar ama lastMidnightRun EZMEZ
      const forced = await ctx.bg.runMidnightNewDayCheck({ force: true });
      assertEqual(forced.ok, true, "forced ok");
      assert(forced.openedCount >= 1, "openedCount >= 1");
      assertEqual(ctx.mock.store.lastMidnightRun, undefined, "force=true must not set lastMidnightRun");
      assert(ctx.mock.alarmMap.has("tir_takip_midnight"), "rescheduled midnight alarm");

      // 3) new_day bildirimi olustu ve tiklaninca Hamzabeyli + horizon3 aracina odaklandi
      const newDayNotif = ctx.mock.createdNotifications.find((n) => n.id === `new_day_hamzabeyli_${horizon3}`);
      assert(Boolean(newDayNotif), "new_day notification created");
      await ctx.mock.triggerNotifClick(newDayNotif.id);
      assert(
        ctx.mock.calls.tabCreates.some((t) => String(t.url).includes("vehicleId=veh_hz3")),
        "clicking new_day notification focuses matching vehicle veh_hz3"
      );

      // 4) Etkinlestirip otomatik (force=false) calistir -> lastMidnightRun yazilir, ikinci cagiri alreadyRan doner
      ctx.mock.store.midnightWatch.enabled = true;
      await ctx.bg.runMidnightNewDayCheck({ force: false });
      assertEqual(ctx.mock.store.lastMidnightRun, today, "lastMidnightRun recorded");
      const secondAuto = await ctx.bg.runMidnightNewDayCheck({ force: false });
      assertEqual(secondAuto.alreadyRan, true, "second run same day skipped");
    } finally {
      ctx.destroy();
    }
  });

  test("BG19: SIMULATE_AVAILABILITY yedek alir ve CLEAR_SIMULATION 429 sirasinda cevrimdisi geri yukler", async () => {
    const today = localDateOffsetIso(0);
    const ctx = setupBackgroundContext({
      vehicles: [{ id: "v_sim", plate: "41 SIM 01", gate: "Hamzabeyli", targetDate: today }],
      openedSlots: {},
      slotSchedules: {
        [`Hamzabeyli|${today}`]: {
          gate: "Hamzabeyli",
          date: today,
          slots: { "10:00": "full" },
          availableCount: 0,
          source: "live",
          updatedAt: new Date().toISOString()
        }
      },
      backoffUntil: Date.now() + 300000
    });
    try {
      const simResp = await ctx.mock.triggerRuntimeMessage({
        type: "SIMULATE_AVAILABILITY",
        vehicleId: "v_sim"
      });
      assertEqual(simResp.ok, true, "sim ok");
      assertEqual(ctx.mock.store.slotSchedules[`Hamzabeyli|${today}`].source, "simulated", "now simulated");
      assertEqual(ctx.mock.store.simulatedBackups[`Hamzabeyli|${today}`].source, "live", "live backup saved");

      // Simule slota tiklanmis gibi isaretle
      ctx.mock.store.openedSlots["v_sim|10:00"] = { slot: "10:00" };
      ctx.mock.store.openedSlots["v_sim|22:30"] = { slot: "22:30" };

      const clrResp = await ctx.mock.triggerRuntimeMessage({ type: "CLEAR_SIMULATION" });
      assertEqual(clrResp.ok, true, "clear sim ok");
      assertEqual(ctx.mock.calls.fetchUrls.length, 0, "offline clear makes 0 fetch calls");
      assertEqual(ctx.mock.store.slotSchedules[`Hamzabeyli|${today}`].source, "live", "live backup restored");
      assertEqual(ctx.mock.store.openedSlots["v_sim|10:00"], undefined, "fake openedSlot cleared");
    } finally {
      ctx.destroy();
    }
  });

  test("BG20: OPEN_BOOKING_SLOT ve GET_PENDING_SELECTION tek kullanimlik ve 90sn TTL kurallarina uyar", async () => {
    const ctx = setupBackgroundContext();
    try {
      const openResp = await ctx.mock.triggerRuntimeMessage({
        type: "OPEN_BOOKING_SLOT",
        vehicleId: "v1",
        plate: "41 AA 1",
        gate: "Hamzabeyli",
        date: "2026-12-20",
        slotStart: "10:00"
      });
      assertEqual(openResp.ok, true, "tab opened");
      const tabId = openResp.tabId;

      const firstRead = await ctx.mock.triggerRuntimeMessage(
        { type: "GET_PENDING_SELECTION" },
        { tab: { id: tabId } }
      );
      assert(firstRead && firstRead.selection && firstRead.selection.slotStart === "10:00", "first read returns selection");

      const secondRead = await ctx.mock.triggerRuntimeMessage(
        { type: "GET_PENDING_SELECTION" },
        { tab: { id: tabId } }
      );
      assertEqual(secondRead.selection, null, "one-shot consumed -> second read null");

      // TTL suresi dolmus kayit reddedilmeli
      ctx.mock.store.pendingSelections["555"] = {
        gate: "Hamzabeyli",
        date: "2026-12-20",
        slotStart: "11:00",
        createdAt: Date.now() - 120000
      };
      const expiredRead = await ctx.mock.triggerRuntimeMessage(
        { type: "GET_PENDING_SELECTION" },
        { tab: { id: 555 } }
      );
      assertEqual(expiredRead.selection, null, "expired selection rejected");
    } finally {
      ctx.destroy();
    }
  });

  // --- 5. content.js: DOM Güvenli Seçici Simülasyonları ---

  test("CS01: /randevu/al disindaki sayfada (orn. /randevu/yogun) hicbir islem yapmaz", async () => {
    const res = await runContentScriptInDom({
      pathname: "/randevu/yogun",
      html: `<div id="gunSekmeleri"></div>`,
      selection: { plate: "41 X 1", gate: "Hamzabeyli", date: "2026-12-20", slotStart: "10:00" }
    });
    try {
      assertEqual(res.sendMsgCount, 0, "must not query background off /randevu/al");
      assertEqual(res.getBanner(), null, "no banner rendered");
    } finally {
      res.destroy();
    }
  });

  test("CS02: Bekleyen secim yoksa DOM veya form elemanlarina dokunmaz", async () => {
    const res = await runContentScriptInDom({
      pathname: "/randevu/al",
      html: `<div id="gunSekmeleri"><button class="gun-sekme" data-gun="2026-12-20"></button></div>`,
      selection: null
    });
    try {
      assertEqual(res.sendMsgCount, 1, "queried pending selection once");
      assertEqual(res.getBanner(), null, "no banner");
    } finally {
      res.destroy();
    }
  });

  test("CS03: #sayfaKutu (Turnstile/Dogrulama) gorunurken hemen durur ve uyari banneri gosterir", async () => {
    let tabClicked = false;
    const res = await runContentScriptInDom({
      pathname: "/randevu/al",
      html: `
        <div id="sayfaKutu" style="display:block; width:200px; height:80px;">Doğrulama</div>
        <div id="gunSekmeleri"><button id="t1" class="gun-sekme" data-gun="2026-12-20"></button></div>
      `,
      selection: { plate: "41 TS 1", gate: "Hamzabeyli", date: "2026-12-20", slotStart: "10:00" },
      useAutoDateTabClick: false
    });
    try {
      const btn = res.doc.getElementById("t1");
      btn.addEventListener("click", () => { tabClicked = true; });
      const banner = res.getBanner();
      assert(Boolean(banner), "warning banner shown");
      assert(banner.textContent.includes("Doğrulama"), "mentions dogrulama");
      assertEqual(tabClicked, false, "did not click tab while Turnstile visible");
    } finally {
      res.destroy();
    }
  });

  test("CS04: Kapali tarih sekmesi veya slot-dolu butonu secilmez, uyari verir", async () => {
    const resTab = await runContentScriptInDom({
      pathname: "/randevu/al",
      html: `<div id="gunSekmeleri"><button class="gun-sekme is-disabled" disabled data-gun="2026-12-20"></button></div>`,
      selection: { plate: "41 KP 1", gate: "Hamzabeyli", date: "2026-12-20", slotStart: "10:00" }
    });
    try {
      const b1 = resTab.getBanner();
      assert(Boolean(b1) && b1.textContent.includes("kapalı"), "disabled date tab warns");
    } finally {
      resTab.destroy();
    }

    const resSlot = await runContentScriptInDom({
      pathname: "/randevu/al",
      html: `
        <div id="gunSekmeleri"><button class="gun-sekme" data-gun="2026-12-20"></button></div>
        <div id="slotIzgara" data-anahtar="">
          <button class="slot slot-dolu" disabled data-dakika="600">10:00</button>
        </div>
      `,
      selection: { plate: "41 DL 1", gate: "Hamzabeyli", date: "2026-12-20", slotStart: "10:00" }
    });
    try {
      const b2 = resSlot.getBanner();
      assert(Boolean(b2) && b2.textContent.includes("dolu"), "full slot warns");
    } finally {
      resSlot.destroy();
    }
  });

  test("CS05: Mutlu yol hedef tarih ve saati secer, basari banneri gosterir ve form alanlarina dokunmaz", async () => {
    const res = await runContentScriptInDom({
      pathname: "/randevu/al",
      html: `
        <div id="gunSekmeleri"><button class="gun-sekme" data-gun="2026-12-20" aria-selected="false">20 Ara</button></div>
        <div id="slotIzgara" data-anahtar="2026-12-19|30|48">
          <button id="slot600" class="slot slot-bol" data-dakika="600" aria-pressed="false">10:00</button>
        </div>
        <form id="bookingForm">
          <input id="plakaInput" value="">
          <input id="mrnInput" value="">
          <input id="telInput" value="">
        </form>
      `,
      selection: { plate: "41 SRL 581", gate: "Hamzabeyli", date: "2026-12-20", slotStart: "10:00" },
      delaySlotMountMs: 60
    });
    try {
      const slot = res.doc.getElementById("slot600");
      assertEqual(slot.getAttribute("aria-pressed"), "true", "slot 600 clicked and pressed");
      const banner = res.getBanner();
      assert(Boolean(banner) && banner.textContent.includes("seçildi"), "success banner displayed");
      assertEqual(res.doc.getElementById("plakaInput").value, "", "plaka untouched");
      assertEqual(res.doc.getElementById("mrnInput").value, "", "mrn untouched");
      assertEqual(res.doc.getElementById("telInput").value, "", "tel untouched");
    } finally {
      res.destroy();
    }
  });

  test("CS06: Tiklama sonrasi aria-pressed true olmazsa basari yerine uyari gosterir", async () => {
    const res = await runContentScriptInDom({
      pathname: "/randevu/al",
      html: `
        <div id="gunSekmeleri"><button class="gun-sekme" data-gun="2026-12-20" aria-selected="true"></button></div>
        <div id="slotIzgara" data-anahtar="2026-12-20|30|48">
          <button class="slot slot-az" data-dakika="600" aria-pressed="false">10:00</button>
        </div>
      `,
      selection: { plate: "41 YS 1", gate: "Hamzabeyli", date: "2026-12-20", slotStart: "10:00" },
      useAutoSlotPress: false
    });
    try {
      const banner = res.getBanner();
      assert(Boolean(banner) && banner.textContent.includes("seçilemedi"), "warns when slot stays unpressed");
    } finally {
      res.destroy();
    }
  });

  // --- 6. dashboard.js & dashboard.html: Arayüz ve Operasyon Mantığı ---

  test("DB01: Ilk acilista 5 demo arac yuklenir, zorunlu profil modali acilir ve kaydedilir", async () => {
    const ctx = await setupDashboardContext({ initialStorage: {} });
    try {
      assertEqual(ctx.dash.state.vehicles.length, 5, "5 demo vehicles seeded");
      assertEqual(ctx.dash.els.profileModal.classList.contains("hidden"), false, "profile modal opens");

      ctx.dash.els.profileFullNameInput.value = "Yunus Emre Dönmez";
      ctx.dash.els.profileForm.dispatchEvent(new ctx.win.Event("submit", { cancelable: true }));
      await new Promise((r) => setTimeout(r, 20));

      assertEqual(ctx.dash.els.profileModal.classList.contains("hidden"), true, "profile modal closes after save");
      assertEqual(ctx.dash.els.profileNameLabel.textContent, "Yunus Emre Dönmez", "profile name rendered");
      assertEqual(ctx.dash.els.profileAvatar.textContent, "YD", "initials rendered");
    } finally {
      ctx.destroy();
    }
  });

  test("DB02: Canli arama bosluksuz eslesir ve sag panelde ilk esleseni otomatik secer", async () => {
    const ctx = await setupDashboardContext({
      initialStorage: {
        demoSeeded: true,
        userProfile: { fullName: "Test Operator" },
        vehicles: [
          { id: "v1", plate: "41 SRL 581", gate: "Hamzabeyli", targetDate: localDateOffsetIso(0) },
          { id: "v2", plate: "34 KLM 209", gate: "Cilvegözü", targetDate: localDateOffsetIso(0) }
        ]
      }
    });
    try {
      ctx.dash.els.searchInput.value = "34klm";
      await ctx.dash.handleSearchInput();
      assertEqual(ctx.dash.state.selectedVehicleId, "v2", "first match auto-selected");
      assertEqual(ctx.dash.els.detailPlate.textContent, "34 KLM 209", "detail header updated");
    } finally {
      ctx.destroy();
    }
  });

  test("DB03: Arac eklemede plaka normalize edilir ve mukerrer (plaka+kapi+tarih) engellenir", async () => {
    const today = localDateOffsetIso(0);
    const ctx = await setupDashboardContext({
      initialStorage: {
        demoSeeded: true,
        userProfile: { fullName: "Test" },
        vehicles: [{ id: "v1", plate: "41 ABC 123", gate: "Hamzabeyli", targetDate: today }]
      }
    });
    try {
      // Mukerrer giris denemesi
      ctx.dash.els.vehicleEditId.value = "";
      ctx.dash.els.plateInput.value = "  41  abc   123 ";
      ctx.dash.els.gateSelect.value = "Hamzabeyli";
      ctx.dash.els.targetDateInput.value = today;
      await ctx.dash.handleVehicleSubmit({ preventDefault() {} });
      assertEqual(ctx.dash.state.vehicles.length, 1, "duplicate rejected");
      assertEqual(ctx.dash.els.vehicleFormError.classList.contains("hidden"), false, "error banner shown");

      // Gecerli yeni arac
      ctx.dash.els.plateInput.value = " 34 new 999 ";
      await ctx.dash.handleVehicleSubmit({ preventDefault() {} });
      assertEqual(ctx.dash.state.vehicles.length, 2, "new vehicle added");
      assertEqual(ctx.dash.state.vehicles[0].plate, "34 NEW 999", "normalized uppercase plate");
    } finally {
      ctx.destroy();
    }
  });

  test("DB04: Simulasyon slot tiklamasi canli sekme ACMAZ, canli slot tiklamasi OPEN_BOOKING_SLOT gonderir", async () => {
    const today = localDateOffsetIso(0);
    const ctx = await setupDashboardContext({
      initialStorage: {
        demoSeeded: true,
        userProfile: { fullName: "Test" },
        vehicles: [
          { id: "v_sim", plate: "41 S 1", gate: "Hamzabeyli", targetDate: today },
          { id: "v_live", plate: "31 L 2", gate: "Cilvegözü", targetDate: today }
        ],
        slotSchedules: {
          [`Hamzabeyli|${today}`]: {
            gate: "Hamzabeyli",
            date: today,
            slots: { "10:00": "available" },
            source: "simulated"
          },
          [`Cilvegözü|${today}`]: {
            gate: "Cilvegözü",
            date: today,
            slots: { "14:00": "available" },
            source: "live"
          }
        }
      }
    });
    try {
      await ctx.dash.handleSlotClick("v_sim", "10:00");
      assert(Boolean(ctx.mock.store.openedSlots["v_sim|10:00"]), "sim slot turned yellow locally");
      const openMsgsBeforeLive = ctx.mock.calls.tabMessages.filter((m) => m.msg && m.msg.type === "OPEN_BOOKING_SLOT");
      assertEqual(openMsgsBeforeLive.length, 0, "sim click did not open live site");

      await ctx.dash.handleSlotClick("v_live", "14:00");
      const openMsgsAfterLive = ctx.mock.calls.tabMessages.filter((m) => m.msg && m.msg.type === "OPEN_BOOKING_SLOT");
      assertEqual(openMsgsAfterLive.length, 1, "live slot sent OPEN_BOOKING_SLOT");
      assertEqual(openMsgsAfterLive[0].msg.slotStart, "14:00", "correct slotStart");
    } finally {
      ctx.destroy();
    }
  });

  test("DB05: 4 alanli operasyon notlari arac degisiminde eski araca dogru flush edilir ve kopyalanir", async () => {
    const today = localDateOffsetIso(0);
    const ctx = await setupDashboardContext({
      initialStorage: {
        demoSeeded: true,
        userProfile: { fullName: "Test" },
        vehicles: [
          { id: "v1", plate: "41 OP 1", gate: "Hamzabeyli", targetDate: today, trailer: "", driver: "", phone: "", notes: "" },
          { id: "v2", plate: "34 OP 2", gate: "Cilvegözü", targetDate: today, trailer: "", driver: "", phone: "", notes: "" }
        ]
      }
    });
    try {
      ctx.dash.els.vehicleTrailerInput.value = "41 dorse 99";
      ctx.dash.els.vehicleDriverInput.value = "Ahmet Yılmaz";
      ctx.dash.els.vehiclePhoneInput.value = "0555 111 22 33";
      ctx.dash.els.vehicleNotesInput.value = "T1 hazır";
      ctx.dash.els.vehicleNotesInput.dispatchEvent(new ctx.win.Event("input"));

      // Bekleyen zamanlayici bitmeden baska araca gec -> flush v1'e yazmali, v2 bos kalmali
      await ctx.dash.selectVehicle("v2");
      assertEqual(ctx.dash.state.vehicles[0].trailer, "41 DORSE 99", "v1 trailer flushed");
      assertEqual(ctx.dash.state.vehicles[0].driver, "Ahmet Yılmaz", "v1 driver flushed");
      assertEqual(ctx.dash.state.vehicles[1].driver, "", "v2 untouched");

      // v1'e don ve kopyalama metnini dogrula
      await ctx.dash.selectVehicle("v1");
      const copyPayload = ctx.dash.buildCopyPayload(ctx.dash.state.vehicles[0]);
      assert(copyPayload.includes("Plaka: 41 OP 1"), "copy includes plate");
      assert(copyPayload.includes("Dorse: 41 DORSE 99"), "copy includes trailer");
      assert(copyPayload.includes("Şoför: Ahmet Yılmaz"), "copy includes driver");
    } finally {
      ctx.destroy();
    }
  });

  test("DB06: handleClearDemoVehicles yalnizca demo araclari siler, gercek araclari korur", async () => {
    const today = localDateOffsetIso(0);
    const ctx = await setupDashboardContext({
      initialStorage: {
        demoSeeded: true,
        userProfile: { fullName: "Test" },
        vehicles: [
          { id: "veh_demo_1", isDemo: true, plate: "41 DEMO 1", gate: "Hamzabeyli", targetDate: today },
          { id: "veh_user_1", plate: "34 REAL 99", gate: "Cilvegözü", targetDate: today }
        ]
      }
    });
    try {
      await ctx.dash.handleClearDemoVehicles();
      assertEqual(ctx.dash.state.vehicles.length, 1, "only real vehicle kept");
      assertEqual(ctx.dash.state.vehicles[0].id, "veh_user_1", "real vehicle id preserved");
    } finally {
      ctx.destroy();
    }
  });

  test("BG21: HTTP 403/HTML yaniti state=blocked yapar, rozeti '!' olarak ayarlar ve backoff uygular", async () => {
    const tomorrow = localDateOffsetIso(1);
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "v_blk", plate: "41 BL 1", gate: "Hamzabeyli", targetDate: tomorrow }]
      },
      async () => makeJsonResponse(403, { err: "cf" })
    );
    try {
      const st = await ctx.bg.runPollCycle({ trigger: "manual" });
      assertEqual(st.state, "blocked", "blocked state");
      assert(st.backoffUntil > Date.now(), "backoffUntil set");
      assertEqual(ctx.mock.badgeState.text, "!", "error badge '!'");
    } finally {
      ctx.destroy();
    }
  });

  test("BG22: Alarm dinleyicisi POLL_ALARM ve MIDNIGHT_ALARM olaylarini dogru yonlendirir", async () => {
    const tomorrow = localDateOffsetIso(1);
    const ctx = setupBackgroundContext(
      {
        vehicles: [{ id: "v_al", plate: "41 AL 1", gate: "Hamzabeyli", targetDate: tomorrow }],
        midnightWatch: { enabled: true, gates: ["Hamzabeyli"] }
      },
      async () => makeJsonResponse(200, makeApiPayload({ gun: tomorrow }))
    );
    try {
      await ctx.mock.triggerAlarm("tir_takip_poll");
      assertEqual(ctx.mock.calls.fetchUrls.length, 1, "poll alarm fetched once");
      await ctx.mock.triggerAlarm("tir_takip_midnight");
      assertEqual(ctx.mock.store.lastMidnightRun, localDateOffsetIso(0), "midnight alarm ran");
    } finally {
      ctx.destroy();
    }
  });

  test("BG23: storage.onChanged disaridan eklenen arac icin eksik canli takvimi otomatik ceker", async () => {
    const tomorrow = localDateOffsetIso(1);
    const ctx = setupBackgroundContext(
      { vehicles: [] },
      async () => makeJsonResponse(200, makeApiPayload({ gun: tomorrow, openMap: { "10:00": 1 } }))
    );
    try {
      await ctx.mock.chromeMock.storage.local.set({
        vehicles: [{ id: "v_ext", plate: "34 EXT 1", gate: "Cilvegözü", targetDate: tomorrow }]
      });
      await new Promise((r) => setTimeout(r, 30));
      assertEqual(ctx.mock.calls.fetchUrls.length, 1, "external vehicle add triggered live fetch");
      assert(Boolean(ctx.mock.store.slotSchedules[`Cilvegözü|${tomorrow}`]), "live schedule stored");
    } finally {
      ctx.destroy();
    }
  });

  test("DB07: Arac kapi/tarih degisikliginde o araca ait eski openedSlots temizlenir", async () => {
    const today = localDateOffsetIso(0);
    const tomorrow = localDateOffsetIso(1);
    const ctx = await setupDashboardContext({
      initialStorage: {
        demoSeeded: true,
        userProfile: { fullName: "Test" },
        vehicles: [{ id: "v_ed", plate: "41 ED 1", gate: "Hamzabeyli", targetDate: today }],
        openedSlots: { "v_ed|10:00": { slot: "10:00" } }
      }
    });
    try {
      ctx.dash.els.vehicleEditId.value = "v_ed";
      ctx.dash.els.plateInput.value = "41 ED 1";
      ctx.dash.els.gateSelect.value = "Cilvegözü";
      ctx.dash.els.targetDateInput.value = tomorrow;
      await ctx.dash.handleVehicleSubmit({ preventDefault() {} });
      assertEqual(ctx.mock.store.openedSlots["v_ed|10:00"], undefined, "stale openedSlot cleaned on route change");
    } finally {
      ctx.destroy();
    }
  });

  /* ============================================================================
   * Tüm Testleri Çalıştır ve Raporla
   * ========================================================================== */

  (async function executeAll() {
    const results = [];
    for (const item of tests) {
      const start = performance.now();
      try {
        await item.fn();
        results.push({
          name: item.name,
          status: "PASS",
          durationMs: Math.round(performance.now() - start)
        });
      } catch (err) {
        results.push({
          name: item.name,
          status: "FAIL",
          error: err && err.stack ? String(err.stack).split("\n").slice(0, 3).join(" | ") : String(err),
          durationMs: Math.round(performance.now() - start)
        });
      }
    }

    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.length - passed;
    const report = {
      ok: failed === 0,
      total: results.length,
      passed,
      failed,
      results
    };

    const pre = document.getElementById("test-report");
    pre.textContent = JSON.stringify(report);
  })();
})();
