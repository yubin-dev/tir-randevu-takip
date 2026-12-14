"use strict";

/**
 * Tır Parkı Randevu Takip - Güvenli Tarih ve Saat Seçici
 * Yalnızca eklenti panelinden açılan sekmede hedeflenen tarih sekmesini
 * ve saat kutucuğunu seçer; başka hiçbir alana dokunmaz.
 */

(async function initSafeSlotSelector() {
  if (!window.location.pathname.startsWith("/randevu/al")) {
    return;
  }

  let response = null;
  try {
    response = await chrome.runtime.sendMessage({ type: "GET_PENDING_SELECTION" });
  } catch (_err) {
    return;
  }

  const selection = response && response.selection;
  if (!selection || !selection.date || !selection.slotStart) {
    return;
  }

  const BANNER_ID = "tir-takip-helper-banner";
  const POLL_INTERVAL_MS = 200;
  const WAIT_TIMEOUT_MS = 10000;

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function showHelperBanner(text, variant = "info") {
    const existing = document.getElementById(BANNER_ID);
    if (existing) {
      existing.remove();
    }

    const banner = document.createElement("div");
    banner.id = BANNER_ID;
    banner.setAttribute("role", "status");

    const borderColor =
      variant === "success"
        ? "#3ecf8e"
        : variant === "warning"
          ? "#ffdb13"
          : "#aaaaaa";

    Object.assign(banner.style, {
      position: "fixed",
      right: "20px",
      bottom: "20px",
      zIndex: "2147483647",
      maxWidth: "380px",
      padding: "11px 14px",
      borderRadius: "2px",
      backgroundColor: "#171717",
      color: "#f3f3f3",
      border: "1px solid #333333",
      borderLeft: `3px solid ${borderColor}`,
      fontFamily: "Inter, Segoe UI, -apple-system, BlinkMacSystemFont, Helvetica Neue, Arial, sans-serif",
      fontSize: "13px",
      lineHeight: "1.45",
      display: "flex",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: "12px"
    });

    const msgSpan = document.createElement("span");
    msgSpan.textContent = text;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Kapat");
    Object.assign(closeBtn.style, {
      border: "none",
      background: "transparent",
      color: "#a1a1a1",
      fontSize: "18px",
      lineHeight: "1",
      cursor: "pointer",
      padding: "0 2px",
      flexShrink: "0"
    });
    closeBtn.addEventListener("click", () => banner.remove());

    banner.append(msgSpan, closeBtn);
    document.body.appendChild(banner);
  }

  function isVerificationBoxVisible() {
    const box = document.getElementById("sayfaKutu");
    if (!box || box.hidden) {
      return false;
    }
    const style = window.getComputedStyle(box);
    return style.display !== "none" && style.visibility !== "hidden" && box.offsetParent !== null;
  }

  function parseMinutes(hhmm) {
    const parts = String(hhmm || "").split(":");
    if (parts.length !== 2) {
      return null;
    }
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isFinite(h) || !Number.isFinite(m)) {
      return null;
    }
    return h * 60 + m;
  }

  async function waitForCondition(checkFn, timeoutMs = WAIT_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      if (isVerificationBoxVisible()) {
        return { blocked: true, value: null };
      }
      const value = checkFn();
      if (value) {
        return { blocked: false, value };
      }
      await sleep(POLL_INTERVAL_MS);
    }
    return { blocked: false, value: null };
  }

  const targetMinutes = parseMinutes(selection.slotStart);
  if (targetMinutes === null) {
    showHelperBanner("Geçersiz saat dilimi seçimi.", "warning");
    return;
  }

  if (isVerificationBoxVisible()) {
    showHelperBanner("Doğrulama gerekiyor: Lütfen sayfadaki doğrulamayı tamamlayın.", "warning");
    return;
  }

  // 1. Hedef tarih sekmesini bul ve gerekirse seç
  const dateResult = await waitForCondition(() => {
    const tabsRoot = document.getElementById("gunSekmeleri");
    if (!tabsRoot) {
      return null;
    }
    const buttons = tabsRoot.querySelectorAll("button.gun-sekme");
    for (const btn of buttons) {
      if (btn.dataset && btn.dataset.gun === selection.date) {
        return btn;
      }
    }
    return null;
  });

  if (dateResult.blocked) {
    showHelperBanner("Doğrulama gerekiyor: Lütfen sayfadaki doğrulamayı tamamlayın.", "warning");
    return;
  }

  const dateTab = dateResult.value;
  if (!dateTab) {
    showHelperBanner(`${selection.date} tarihi şu an takvimde görünmüyor.`, "warning");
    return;
  }

  if (dateTab.disabled || dateTab.classList.contains("is-disabled")) {
    showHelperBanner(`${selection.date} tarihi şu an kapalı görünüyor.`, "warning");
    return;
  }

  if (dateTab.getAttribute("aria-selected") !== "true") {
    dateTab.click();
  }

  // 2. Seçilen tarihin 48 saat ızgarasının yüklenmesini bekle
  const slotResult = await waitForCondition(() => {
    const grid = document.getElementById("slotIzgara");
    if (!grid || !grid.dataset || !grid.dataset.anahtar) {
      return null;
    }
    if (!grid.dataset.anahtar.startsWith(`${selection.date}|`)) {
      return null;
    }
    const slotButtons = grid.querySelectorAll("button.slot");
    for (const btn of slotButtons) {
      if (btn.dataset && Number(btn.dataset.dakika) === targetMinutes) {
        return btn;
      }
    }
    return null;
  });

  if (slotResult.blocked) {
    showHelperBanner("Doğrulama gerekiyor: Lütfen sayfadaki doğrulamayı tamamlayın.", "warning");
    return;
  }

  const slotBtn = slotResult.value;
  if (!slotBtn) {
    showHelperBanner(`${selection.plate} · ${selection.slotStart} saat dilimi sayfada bulunamadı.`, "warning");
    return;
  }

  if (slotBtn.disabled || slotBtn.classList.contains("slot-dolu")) {
    showHelperBanner(`${selection.plate} · ${selection.slotStart} saat dilimi dolu görünüyor.`, "warning");
    return;
  }

  slotBtn.scrollIntoView({ behavior: "smooth", block: "center" });
  if (slotBtn.getAttribute("aria-pressed") !== "true") {
    slotBtn.click();
  }

  await sleep(250);
  if (slotBtn.getAttribute("aria-pressed") !== "true") {
    showHelperBanner(
      `${selection.plate} · ${selection.slotStart} seçilemedi (slot dolmuş olabilir).`,
      "warning"
    );
    return;
  }

  showHelperBanner(
    `Tır Parkı Takip: ${selection.plate} için ${selection.date} · ${selection.slotStart} seçildi. Formu elle doldurup devam edebilirsiniz.`,
    "success"
  );
})();
