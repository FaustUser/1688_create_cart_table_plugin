importScripts("config.js", "tracking-parser.js", "tracking-job.js", "tracking-matcher.js", "tracking-xlsx.js", "delivery-parser.js", "delivery-job.js");

const TRACKING_STATE_KEY = "wb1688TrackingJob";
const TRACKING_SOURCE_KEY = "wb1688TrackingSource";
const TRACKING_CONCURRENCY = 3;
const TRACKING_TIMEOUT_MS = 35000;
const TRACKING_STABLE_MS = 1200;
const TRACKING_CONTENT_FALLBACK_MS = 3000;
const DELIVERY_STATE_KEY = "wb1688DeliveryJob";
const DELIVERY_SOURCE_KEY = "wb1688DeliverySource";
const DELIVERY_CONCURRENCY = 3;
const DELIVERY_TIMEOUT_MS = 45000;
let processingJob = false;
let trackingWriteQueue = Promise.resolve();
let processingDeliveryJob = false;
let deliveryWriteQueue = Promise.resolve();

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value || ""));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function getStoredJob() {
  return (await chrome.storage.local.get(TRACKING_STATE_KEY))[TRACKING_STATE_KEY] || null;
}

async function publishJob(state) {
  await chrome.storage.local.set({ [TRACKING_STATE_KEY]: state });
  chrome.runtime.sendMessage({ type: "WB_1688_TRACKING_STATE", state: WB1688TrackingJob.snapshot(state) }).catch(() => {});
}

function trackingEvent(state, level, phase, message, details = {}) {
  const event = { at: new Date().toISOString(), level, phase, message, ...details };
  console[level === "error" ? "error" : level === "warn" ? "warn" : "info"]("[1688 tracking]", event);
  return { ...state, events: [...(state.events || []), event] };
}

function updateTrackingJob(updater) {
  const operation = trackingWriteQueue.then(async () => {
    const current = await getStoredJob();
    const next = await updater(current);
    if (next) await publishJob(next);
    return next;
  });
  trackingWriteQueue = operation.catch(() => {});
  return operation;
}

async function getStoredDeliveryJob() {
  return (await chrome.storage.local.get(DELIVERY_STATE_KEY))[DELIVERY_STATE_KEY] || null;
}

async function publishDeliveryJob(state) {
  await chrome.storage.local.set({ [DELIVERY_STATE_KEY]: state });
  chrome.runtime.sendMessage({ type: "WB_1688_DELIVERY_STATE", state }).catch(() => {});
}

function deliverySnapshot(state) {
  return state || null;
}

function deliveryEvent(state, level, phase, message, details = {}) {
  const event = { at: new Date().toISOString(), level, phase, message, ...details };
  console[level === "error" ? "error" : level === "warn" ? "warn" : "info"]("[1688 delivery]", event);
  return { ...state, events: [...(state.events || []), event] };
}

// All three workers (and cancellation) update the same small metadata record.
function updateDeliveryJob(updater) {
  const operation = deliveryWriteQueue.then(async () => {
    const current = await getStoredDeliveryJob();
    const next = updater(current);
    if (next) await publishDeliveryJob(next);
    return next;
  });
  deliveryWriteQueue = operation.catch(() => {});
  return operation;
}

function readLogisticsComponentsInPage() {
  const elements = [];
  const collect = (scope) => {
    if (!scope?.querySelectorAll) return;
    for (const element of scope.querySelectorAll("*")) {
      elements.push(element);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  collect(document);

  const messages = elements.filter((element) =>
    String(element.tagName || "").toLowerCase() === "logistics-info-message"
  );
  const tracks = elements.filter((element) =>
    String(element.tagName || "").toLowerCase() === "logistics-info-track"
  );
  const products = elements.filter((element) =>
    String(element.tagName || "").toLowerCase() === "logistics-info-product"
  );

  return (messages.length ? messages : tracks).map((source, index) => {
    const isMessage = String(source.tagName || "").toLowerCase() === "logistics-info-message";
    const messageElement = isMessage ? source : source.parentElement?.querySelector?.("logistics-info-message");
    const trackElement = isMessage ? source.parentElement?.querySelector?.("logistics-info-track") : source;
    const productElement =
      source.parentElement?.querySelector?.("logistics-info-product") ||
      products[index];
    let waybillNo = "";
    for (const item of messageElement?.shadowRoot?.querySelectorAll?.(".info-item") || []) {
      const label = String(item.querySelector?.(".info-item-tit")?.textContent || "")
        .replace(/[\s:：]/g, "");
      if (!/^(运单号码|运单编号|运单号|快递运单号|快递单号)$/.test(label)) continue;
      waybillNo = String(item.querySelector?.(".info-item-val")?.textContent || "").trim();
      break;
    }
    const track = trackElement?.data || {};
    const trackData = {
      waybillNo,
      mailNo: track.mailNo,
      trackingNumber: track.trackingNumber,
      trackingNo: track.trackingNo,
      expressNo: track.expressNo
    };
    const productItems = Array.isArray(productElement?.data) ? productElement.data
      : Array.isArray(productElement?.data?.products) ? productElement.data.products
      : [...(productElement?.shadowRoot?.querySelectorAll?.(".info-item") || [])].map((item) => {
        const link = item.querySelector?.("a.offer-title");
        const href = link?.getAttribute?.("href") || "";
        return {
          title: String(link?.textContent || "").trim(),
          orderEntryId: (href.match(/[?&]order_entry_id=(\d+)/) || [])[1] || ""
        };
      });
    return {
      trackData,
      productData: productItems.map((product) => ({
        orderEntryId: product?.orderEntryId,
        offerId: product?.offerId,
        offerID: product?.offerID,
        name: product?.name,
        subject: product?.subject,
        productName: product?.productName,
        title: product?.title,
        offerUrl: product?.offerUrl,
        detailUrl: product?.detailUrl
      }))
    };
  });
}

function readTrackingNumbersFromPageText() {
  const labelSource = "(?:运单号码|运单编号|运单号|快递运单号|快递单号|Номер\\s+накладной|Трек\\s*номер)";
  const labeledValueRe = new RegExp(`${labelSource}[\\s:：#-]*(?:复制)?[\\s:：#-]*([A-Za-z0-9-]{6,50})`, "gi");
  const genericLabelRe = /(运单号码|运单编号|运单号|快递单号|Номер\s+накладной|Трек\s*номер)/i;
  const nonTrackingLabelRe = /(订单|订单号|订单编号|order\s*(?:id|no|number)|商品|货品|sku|offer)/i;
  const isTrackingValue = (value) => {
    const text = String(value || "").trim();
    return /^[A-Za-z0-9-]{8,50}$/.test(text) && /\d/.test(text) &&
      !/^\d{19,}$/.test(text) && !/^LP\d{10,}$/i.test(text);
  };
  const texts = [];
  const collect = (scope) => {
    if (!scope) return;
    const text = String(scope.innerText || scope.textContent || "").trim();
    if (text) texts.push(text);
    if (!scope.querySelectorAll) return;
    for (const element of scope.querySelectorAll("*")) {
      const ownText = String(element.innerText || element.textContent || "").trim();
      if (ownText) texts.push(ownText);
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  collect(document.body || document);

  const seen = new Set();
  const values = [];
  for (const text of texts) {
    for (const match of text.matchAll(labeledValueRe)) {
      const value = String(match[1] || "").trim();
      if (!isTrackingValue(value) || seen.has(value)) continue;
      seen.add(value);
      values.push(value);
    }
    const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!genericLabelRe.test(line) || nonTrackingLabelRe.test(line)) continue;
      const windowText = [line, lines[index + 1] || "", lines[index + 2] || ""].join(" ");
      for (const match of windowText.matchAll(/[A-Za-z0-9-]{6,50}/g)) {
        const value = String(match[0] || "").trim();
        if (!isTrackingValue(value) || seen.has(value)) continue;
        seen.add(value);
        values.push(value);
      }
    }
  }
  return values.map((trackingNumber) => ({ trackingNumber, products: [] }));
}

async function collectLogisticsFromMainWorld(tabId) {
  const execution = await chrome.scripting.executeScript({
    target: { tabId }, world: "MAIN", injectImmediately: true,
    func: readLogisticsComponentsInPage
  });
  return (execution?.[0]?.result || [])
    .map(({ trackData, productData }) =>
      WB1688TrackingParser.shipmentFromComponentData(trackData, productData)
    ).filter(Boolean);
}

async function collectTrackingTextFromMainWorld(tabId) {
  const execution = await chrome.scripting.executeScript({
    target: { tabId }, world: "MAIN", func: readTrackingNumbersFromPageText
  });
  return execution?.[0]?.result || [];
}

function shipmentProductKey(product) {
  return [
    String(product?.orderEntryId || "").trim(),
    String(product?.offerId || "").trim(),
    String(product?.normalizedTitle || product?.title || "").trim()
  ].join("|");
}

function mergeShipments(...groups) {
  const byTrack = new Map();
  for (const shipment of groups.flat()) {
    const trackingNumber = String(shipment?.trackingNumber || "").trim();
    if (!trackingNumber) continue;
    const existing = byTrack.get(trackingNumber) || { trackingNumber, products: [] };
    const seenProducts = new Set(existing.products.map(shipmentProductKey));
    for (const product of shipment.products || []) {
      const key = shipmentProductKey(product);
      if (!key.replace(/\|/g, "") || seenProducts.has(key)) continue;
      seenProducts.add(key);
      existing.products.push(product);
    }
    byTrack.set(trackingNumber, existing);
  }
  return [...byTrack.values()];
}

function filterShipmentCandidates(shipments, order, expectedProducts) {
  const blocked = new Set([
    String(order || "").trim(),
    ...(expectedProducts || []).map((product) => String(product?.offerId || "").trim())
  ].filter(Boolean));
  return (shipments || []).filter((shipment) => {
    const trackingNumber = String(shipment?.trackingNumber || "").trim();
    return trackingNumber && !blocked.has(trackingNumber);
  });
}

async function collectLogisticsFromContentScript(tabId, products) {
  const response = await chrome.tabs.sendMessage(tabId, {
    type: "WB_1688_COLLECT_TRACKING", products
  }).catch(() => null);
  return response?.ok && Array.isArray(response.shipments) ? response.shipments : [];
}

function hasCompleteTracking(shipments, expectedProducts) {
  return shipments.length > 0 && shipments.every((shipment) => shipment.products.length) &&
    expectedProducts.every((product) => WB1688TrackingMatcher.matchTrackingForRow(product, shipments).length);
}

function hasCaptchaInPage() {
  const controls = 'iframe#sufei-dialog-content, iframe[src*="sec.1688.com/query.htm"], .nc_scale .btn_slide';
  for (const element of document.querySelectorAll(controls)) {
    if (element.getClientRects().length && getComputedStyle(element).visibility === "visible") return true;
  }
  const text = `${document.title}\n${document.body?.innerText || ""}`;
  return /请拖动下方滑块完成验证|请按住滑块[，,\s]*拖动到最右边|请完成下方验证|verify (?:that )?you are human/i.test(text);
}

async function trackingCaptchaStatus(tab) {
  if (/^https:\/\/(?:[\w-]+\.)*1688\.com\/[^?#]*_____tmd_____\/punish(?:[/?#]|$)/i.test(tab.url || "")) {
    return true;
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id }, func: hasCaptchaInPage
  }).catch(() => []);
  return results[0]?.result ?? null;
}

async function pauseTrackingForCaptcha(jobId, order, tabId) {
  const paused = await updateTrackingJob((state) => {
    if (state?.id !== jobId || state.status !== "running") return null;
    return trackingEvent({ ...state, status: "paused", captchaTabId: tabId, currentOrder: order },
      "warn", "captcha", "1688 запросил проверку. Пройдите её во вкладке браузера и нажмите «Продолжить».", { order });
  });
  if (!paused) return false;
  await Promise.all([
    chrome.tabs.update(tabId, { active: true }).catch(() => {}),
    ...Object.values(paused.activeTabsByOrder).filter((id) => id !== tabId)
      .map((id) => chrome.tabs.remove(id).catch(() => {}))
  ]);
  return true;
}

async function collectOrderTracking(order, expectedProducts, jobId, previousShipments = []) {
  const started = Date.now();
  let tabId = null;
  let keepCaptchaTab = false;
  let navigationMs = null;
  let componentMs = null;
  let contentMs = null;
  let attempts = 0;
  let source = "";
  let outcome = "timeout";
  let errorMessage = "";
  let shipments = previousShipments;
  try {
    const url = `https://air.1688.com/app/ctf-page/trade-order-detail/index.html?orderId=${encodeURIComponent(order)}&to=logisticsTabTitle`;
    const accepted = await updateTrackingJob(async (state) => {
      if (state?.id !== jobId || state.status !== "running") return null;
      const tab = await chrome.tabs.create({ url, active: false });
      tabId = tab.id;
      const activeTabsByOrder = { ...state.activeTabsByOrder, [order]: tabId };
      return trackingEvent({ ...state, activeTabsByOrder, currentOrder: Object.keys(activeTabsByOrder).join(", ") },
        "info", "tab_opened", "Открыта вкладка заказа", { order });
    });
    if (!accepted) return null;
    const deadline = Date.now() + TRACKING_TIMEOUT_MS;
    let orderPageUrl = "";
    let stableSince = 0;
    let stableSignature = "";
    while (Date.now() < deadline) {
      const state = await getStoredJob();
      if (state?.id !== jobId || state.status !== "running") return null;
      const currentTab = await chrome.tabs.get(tabId);
      const currentUrl = currentTab.url || "";
      if (await trackingCaptchaStatus(currentTab)) {
        keepCaptchaTab = await pauseTrackingForCaptcha(jobId, order, tabId);
        return null;
      }
      if (/login|signin/i.test(currentUrl)) throw new Error("1688 перенаправил на страницу входа.");
      if (/\/trade-order-detail\/index\.html/.test(currentUrl) &&
          new URL(currentUrl).searchParams.get("orderId") === order) {
        orderPageUrl = currentUrl;
        if (navigationMs == null) navigationMs = Date.now() - started;
        attempts += 1;
        let components = [];
        try {
          components = filterShipmentCandidates(await collectLogisticsFromMainWorld(tabId), order, expectedProducts);
          errorMessage = "";
        } catch (error) {
          errorMessage = String(error?.message || error);
        }
        if (components.length && componentMs == null) componentMs = Date.now() - started;
        shipments = mergeShipments(shipments, components);
        let content = [];
        if (!hasCompleteTracking(components, expectedProducts) &&
            Date.now() - started - navigationMs >= TRACKING_CONTENT_FALLBACK_MS) {
          content = filterShipmentCandidates(await collectLogisticsFromContentScript(tabId, expectedProducts),
            order, expectedProducts);
          if (content.length && contentMs == null) contentMs = Date.now() - started;
          shipments = mergeShipments(shipments, content);
        }
        if ((components.length || content.length) && hasCompleteTracking(shipments, expectedProducts)) {
          const signature = JSON.stringify(shipments.map((shipment) => [
            shipment.trackingNumber, shipment.products.map(shipmentProductKey).sort()
          ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
          if (signature !== stableSignature) {
            stableSignature = signature;
            stableSince = Date.now();
          }
          if (Date.now() - stableSince >= TRACKING_STABLE_MS) {
            outcome = "success";
            break;
          }
        } else {
          stableSignature = "";
        }
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(500, remaining)));
    }
    const state = await getStoredJob();
    if (state?.id !== jobId || state.status !== "running") return null;
    const currentTab = await chrome.tabs.get(tabId);
    if (await trackingCaptchaStatus(currentTab)) {
      keepCaptchaTab = await pauseTrackingForCaptcha(jobId, order, tabId);
      return null;
    }
    source = [componentMs != null ? "components" : "", contentMs != null ? "content" : ""].filter(Boolean).join("+");
    if (!shipments.length && orderPageUrl && currentTab.url === orderPageUrl) {
      shipments = filterShipmentCandidates(await collectTrackingTextFromMainWorld(tabId).catch(() => []),
        order, expectedProducts);
      if (shipments.length) source = "text";
    }
    if (outcome === "success") errorMessage = "";
  } catch (error) {
    outcome = "error";
    errorMessage = String(error?.message || error);
  } finally {
    if (tabId != null && !keepCaptchaTab) await chrome.tabs.remove(tabId).catch(() => {});
  }
  return { shipments, outcome, error: errorMessage, metrics: {
    elapsedMs: Date.now() - started, navigationMs, componentMs, contentMs,
    attempts, source,
    shipments: shipments.length, tracks: [...new Set(shipments.map((item) => item.trackingNumber))].length
  } };
}

async function downloadWorkbook(output, filename) {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  const contexts = chrome.runtime.getContexts
    ? await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [offscreenUrl] })
    : [];
  if (!contexts.length) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Создание Blob URL для скачивания большого Excel-файла с картинками"
    }).catch((error) => {
      if (!/single offscreen document/i.test(String(error?.message || error))) throw error;
    });
  }
  const response = await chrome.runtime.sendMessage({
    type: "WB_1688_CREATE_DOWNLOAD_URL",
    base64: bytesToBase64(output)
  });
  if (!response?.ok || !response.url) throw new Error(response?.error || "Не удалось подготовить итоговый Excel.");
  await chrome.downloads.download({
    url: response.url,
    filename,
    saveAs: true
  });
}

async function downloadResult(state, sourceBase64) {
  const trackingSource = {
    ...state.trackingByOrder,
    shipmentDataByOrder: state.shipmentDataByOrder || {}
  };
  const output = await WB1688TrackingXlsx.enrichTrackingWorkbook(base64ToBytes(sourceBase64), trackingSource);
  const stem = state.fileName.replace(/\.(xlsx|xlsm)$/i, "");
  await downloadWorkbook(output, stem.endsWith("_с_треками") ? `${stem}_обновлено.xlsx` : `${stem}_с_треками.xlsx`);
}

async function collectOrderDelivery(order, expectedTracks, jobId) {
  const started = Date.now();
  let tabId = null;
  let navigationMs = null;
  let firstShipmentMs = null;
  let attempts = 0;
  let results = [];
  let lastError = "";
  let outcome = "timeout";
  const expected = new Set(expectedTracks.map((track) => track.toUpperCase()));
  try {
    const url = `https://air.1688.com/app/ctf-page/trade-order-detail/index.html?orderId=${encodeURIComponent(order)}&to=logisticsTabTitle`;
    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab.id;
    const accepted = await updateDeliveryJob((state) => {
      if (state?.status !== "running" || state.jobId !== jobId) return null;
      const activeTabsByOrder = { ...state.activeTabsByOrder, [order]: tabId };
      return deliveryEvent({ ...state, activeTabsByOrder, currentOrder: Object.keys(activeTabsByOrder).join(", ") },
        "info", "tab_opened", "Открыта вкладка заказа", { order });
    });
    if (!accepted) return null;

    // A 1688 page often keeps loading after the logistics component is ready.
    // Probe the committed document immediately; do not wait for tab 'complete'.
    while (Date.now() - started < DELIVERY_TIMEOUT_MS) {
      const state = await getStoredDeliveryJob();
      if (state?.status !== "running" || state.jobId !== jobId) return null;
      const currentTab = await chrome.tabs.get(tabId);
      const currentUrl = currentTab.url || "";
      if (/\/trade-order-detail\/index\.html/.test(currentUrl) && currentUrl.includes(`orderId=${encodeURIComponent(order)}`)) {
        if (navigationMs == null) navigationMs = Date.now() - started;
        attempts += 1;
        try {
          const execution = await chrome.scripting.executeScript({
            target: { tabId },
            world: "MAIN",
            injectImmediately: true,
            func: WB1688DeliveryParser.readDeliveryStatusesInPage
          });
          const currentResults = execution?.[0]?.result || [];
          if (currentResults.length) {
            results = currentResults;
            if (firstShipmentMs == null) firstShipmentMs = Date.now() - started;
          }
          const found = new Set(results.filter((item) => item.statusText || item.statusCode)
            .map((item) => String(item.trackingNumber || "").toUpperCase()));
          if ([...expected].every((track) => found.has(track))) {
            outcome = "success";
            break;
          }
        } catch (error) {
          // Script injection can race a navigation; retry until the deadline.
          lastError = String(error?.message || error);
        }
      } else if (/login|signin/i.test(currentUrl)) {
        throw new Error("1688 перенаправил на страницу входа.");
      }
      await new Promise((resolve) => setTimeout(resolve, 750));
    }
  } catch (error) {
    outcome = "error";
    lastError = String(error?.message || error);
  } finally {
    if (tabId != null) await chrome.tabs.remove(tabId).catch(() => {});
  }
  if (outcome === "timeout" && results.length) outcome = "partial";
  const byTrack = new Map(results.map((item) => [String(item.trackingNumber || "").toUpperCase(), item]));
  const statuses = Object.fromEntries(expectedTracks.map((track) => {
    const found = byTrack.get(track.toUpperCase());
    const status = found && (found.statusText || found.statusCode)
      ? WB1688DeliveryParser.normalizeDeliveryStatus(found.statusText, found.statusCode)
      : results.length ? "Трек не найден на странице" : "Не удалось проверить";
    return [track, status];
  }));
  return {
    statuses,
    outcome,
    metrics: {
      elapsedMs: Date.now() - started,
      navigationMs,
      firstShipmentMs,
      attempts,
      matched: expectedTracks.filter((track) => {
        const found = byTrack.get(track.toUpperCase());
        return Boolean(found && (found.statusText || found.statusCode));
      }).length,
      expected: expectedTracks.length
    },
    error: lastError
  };
}

async function processDeliveryJob() {
  if (processingDeliveryJob) return;
  processingDeliveryJob = true;
  let jobId = null;
  try {
    let state = await getStoredDeliveryJob();
    if (!state || !["idle", "running", "finalizing"].includes(state.status)) return;
    jobId = state.jobId;
    // Resume a job that was created by the earlier version of this extension.
    if (state.sourceBase64) {
      await chrome.storage.local.set({ [DELIVERY_SOURCE_KEY]: state.sourceBase64 });
      state = await updateDeliveryJob((current) => {
        if (current?.jobId !== jobId) return null;
        const { sourceBase64, ...metadata } = current;
        return deliveryEvent(metadata, "info", "migrated", "Исходный файл перенесён в отдельное хранилище");
      });
      if (!state) return;
    }
    if (state.status !== "finalizing") {
      const staleTabs = [
        ...Object.values(state.activeTabsByOrder || {}),
        ...(state.currentTabId != null ? [state.currentTabId] : [])
      ];
      await Promise.all(staleTabs.map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
      state = await updateDeliveryJob((current) => {
        if (!current || current.jobId !== jobId || !["idle", "running"].includes(current.status)) return null;
        return deliveryEvent({ ...current, status: "running", activeTabsByOrder: {}, currentTabId: null, currentOrder: "" },
          "info", staleTabs.length ? "resumed" : "started",
          staleTabs.length ? "Продолжение после перезапуска" : "Проверка запущена",
          { total: current.orders.length, parallel: DELIVERY_CONCURRENCY });
      });
      if (!state) return;
      const pending = state.orders.filter((order) => !Object.hasOwn(state.statusesByOrder || {}, order));
      await WB1688DeliveryJob.runDeliveryPool(pending, DELIVERY_CONCURRENCY, async (order) => {
        const current = await getStoredDeliveryJob();
        if (current?.status !== "running" || current.jobId !== jobId) return;
        const result = await collectOrderDelivery(order, current.tracksByOrder[order], jobId);
        if (!result) return;
        await updateDeliveryJob((latest) => {
          if (latest?.status !== "running" || latest.jobId !== jobId) return null;
          const activeTabsByOrder = { ...latest.activeTabsByOrder };
          delete activeTabsByOrder[order];
          const statusesByOrder = { ...latest.statusesByOrder, [order]: result.statuses };
          const processed = Object.keys(statusesByOrder).length;
          const next = {
            ...latest, activeTabsByOrder, statusesByOrder, index: processed,
            remaining: latest.orders.length - processed,
            progress: Math.round(processed * 100 / latest.orders.length),
            currentOrder: Object.keys(activeTabsByOrder).join(", ")
          };
          return deliveryEvent(next, result.outcome === "success" ? "info" : "warn", "order_done",
            result.outcome === "success" ? "Статусы получены" : "Проверка завершена с проблемой",
            { order, outcome: result.outcome, ...result.metrics, ...(result.error ? { error: result.error } : {}) });
        });
      });
      state = await updateDeliveryJob((current) => {
        if (current?.status !== "running" || current.jobId !== jobId || Object.keys(current.statusesByOrder).length !== current.orders.length) return null;
        return deliveryEvent({ ...current, status: "finalizing", currentOrder: "" },
          "info", "finalizing", "Формируется итоговый файл");
      });
    }
    if (state?.status === "finalizing") {
      const finalizingStarted = Date.now();
      const sourceBase64 = (await chrome.storage.local.get(DELIVERY_SOURCE_KEY))[DELIVERY_SOURCE_KEY];
      if (!sourceBase64) throw new Error("Исходный Excel не найден в хранилище расширения.");
      const output = await WB1688TrackingXlsx.enrichDeliveryWorkbook(base64ToBytes(sourceBase64), state.statusesByOrder);
      const stem = state.fileName.replace(/\.(xlsx|xlsm)$/i, "");
      await downloadWorkbook(output, `${stem}_со_статусами.xlsx`);
      await updateDeliveryJob((current) => current?.status === "finalizing" && current.jobId === jobId
        ? deliveryEvent({ ...current, status: "completed", progress: 100, remaining: 0 },
          "info", "completed", "Итоговый файл сохранён", { elapsedMs: Date.now() - finalizingStarted }) : null);
      await chrome.storage.local.remove(DELIVERY_SOURCE_KEY);
    }
  } catch (error) {
    const message = String(error?.message || error);
    const state = await getStoredDeliveryJob();
    if (state?.jobId === jobId) {
      await Promise.all(Object.values(state.activeTabsByOrder || {}).map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
    }
    await updateDeliveryJob((current) => current && current.jobId === jobId && !["cancelled", "cancelling"].includes(current.status)
      ? deliveryEvent({ ...current, status: "failed", error: message, activeTabsByOrder: {}, currentOrder: "" },
        "error", "failed", "Задание прервано", { error: message }) : null);
    if ((await getStoredDeliveryJob())?.jobId === jobId) await chrome.storage.local.remove(DELIVERY_SOURCE_KEY);
  } finally {
    processingDeliveryJob = false;
    const next = await getStoredDeliveryJob();
    if (next?.jobId !== jobId && ["idle", "running", "finalizing"].includes(next?.status)) processDeliveryJob();
  }
}

async function processTrackingJob() {
  if (processingJob) return;
  processingJob = true;
  let jobId = null;
  try {
    let state = await getStoredJob();
    if (!state || !["idle", "running", "finalizing"].includes(state.status)) return;
    jobId = state.id;
    if (state.sourceBase64) {
      await chrome.storage.local.set({ [TRACKING_SOURCE_KEY]: state.sourceBase64 });
      state = await updateTrackingJob((current) => {
        if (current?.id !== jobId) return null;
        const { sourceBase64, ...metadata } = current;
        return trackingEvent(metadata, "info", "migrated", "Исходный файл перенесён в отдельное хранилище");
      });
      if (!state) return;
    }
    if (state.status !== "finalizing") {
      const staleTabs = [
        ...Object.values(state.activeTabsByOrder || {}),
        ...(state.currentTabId != null ? [state.currentTabId] : [])
      ];
      await Promise.all(staleTabs.map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
      state = await updateTrackingJob((current) => {
        if (current?.id !== jobId || !["idle", "running"].includes(current.status)) return null;
        const { captchaTabId, ...metadata } = current;
        const resumed = captchaTabId != null || staleTabs.length > 0;
        const message = captchaTabId != null ? "Поиск треков продолжен"
          : resumed ? "Продолжение после перезапуска" : "Поиск треков запущен";
        const pendingRechecks = current.pendingRechecks ?? Object.keys(current.trackingByOrder)
          .filter((order) => !current.trackingByOrder[order].length);
        return trackingEvent({ ...metadata, status: "running", activeTabsByOrder: {}, currentTabId: null,
          currentOrder: "", pendingRechecks },
          "info", resumed ? "resumed" : "started", message,
          { total: current.orders.length, parallel: TRACKING_CONCURRENCY });
      });
      if (!state) return;
      const pending = state.orders.filter((order) => !Object.hasOwn(state.trackingByOrder, order));
      const checkOrder = async (order, recheck = false) => {
        const current = await getStoredJob();
        if (current?.id !== jobId || current.status !== "running") return false;
        const previousShipments = recheck ? current.shipmentDataByOrder?.[order] || [] : [];
        const result = await collectOrderTracking(order, current.productsByOrder?.[order] || [], jobId, previousShipments);
        if (!result) return false;
        return Boolean(await updateTrackingJob((latest) => {
          if (latest?.id !== jobId || latest.status !== "running") return null;
          const activeTabsByOrder = { ...latest.activeTabsByOrder };
          delete activeTabsByOrder[order];
          const pendingRechecks = (latest.pendingRechecks || []).filter((id) => id !== order);
          if (!recheck && result.outcome !== "success") pendingRechecks.push(order);
          const completed = WB1688TrackingJob.completeOrder(latest, order, result.shipments);
          const next = { ...completed, status: "running", activeTabsByOrder, pendingRechecks,
            currentOrder: Object.keys(activeTabsByOrder).join(", ") };
          const messages = {
            success: "Треки получены",
            timeout: result.shipments.length ? "Найденные треки сохранены" : "Данные логистики не получены",
            error: "Ошибка при проверке заказа"
          };
          return trackingEvent(next, result.outcome === "success" ? "info" : "warn",
            recheck ? "order_rechecked" : "order_done",
            recheck ? `Повторная проверка. ${messages[result.outcome]}` : messages[result.outcome],
            { order, outcome: result.outcome, ...result.metrics, ...(result.error ? { error: result.error } : {}) });
        }));
      };
      await WB1688DeliveryJob.runDeliveryPool(pending, TRACKING_CONCURRENCY, checkOrder);
      state = await updateTrackingJob((current) => {
        if (current?.id !== jobId || current.status !== "running" || !current.pendingRechecks?.length) return null;
        return trackingEvent(current, "info", "rechecking", "Повторная проверка заказов перед выгрузкой",
          { total: current.pendingRechecks.length });
      });
      for (const order of state?.pendingRechecks || []) {
        if (!await checkOrder(order, true)) return;
      }
      state = await updateTrackingJob((current) => {
        if (current?.id !== jobId || current.status !== "running" ||
            Object.keys(current.trackingByOrder).length !== current.orders.length ||
            current.pendingRechecks?.length) return null;
        return trackingEvent({ ...current, status: "finalizing", currentOrder: "" },
          "info", "finalizing", "Формируется итоговый файл");
      });
    }
    if (state?.status === "finalizing") {
      const finalizingStarted = Date.now();
      const sourceBase64 = (await chrome.storage.local.get(TRACKING_SOURCE_KEY))[TRACKING_SOURCE_KEY];
      if (!sourceBase64) throw new Error("Исходный Excel не найден в хранилище расширения.");
      await downloadResult(state, sourceBase64);
      await updateTrackingJob((current) => current?.id === jobId && current.status === "finalizing"
        ? trackingEvent({ ...current, status: "completed", progress: 100, remaining: 0 },
          "info", "completed", "Итоговый файл сохранён", { elapsedMs: Date.now() - finalizingStarted }) : null);
      await chrome.storage.local.remove(TRACKING_SOURCE_KEY);
    }
  } catch (error) {
    const message = String(error?.message || error);
    const state = await getStoredJob();
    if (state?.id === jobId && state.status !== "paused") {
      await Promise.all(Object.values(state.activeTabsByOrder || {}).map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
      await updateTrackingJob((current) => current?.id === jobId && !["cancelled", "cancelling"].includes(current.status)
        ? trackingEvent({ ...current, status: "failed", error: message, activeTabsByOrder: {}, currentOrder: "" },
          "error", "failed", "Задание прервано", { error: message }) : null);
      await chrome.storage.local.remove(TRACKING_SOURCE_KEY);
    }
  } finally {
    processingJob = false;
    const next = await getStoredJob();
    if (next?.status === "idle" || (next?.id !== jobId && ["running", "finalizing"].includes(next?.status))) {
      processTrackingJob();
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "WB_1688_DOWNLOAD") {
    chrome.downloads.download({ url: msg.url, filename: msg.filename, saveAs: true }, () => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "WB_1688_TRACKING_START") {
    (async () => {
      const current = await getStoredJob();
      if (current && ["idle", "running", "paused", "finalizing", "cancelling"].includes(current.status)) throw new Error("Уже выполняется другое задание.");
      const delivery = await getStoredDeliveryJob();
      if (delivery && ["idle", "running", "finalizing", "cancelling"].includes(delivery.status)) throw new Error("Уже выполняется другое задание.");
      const created = WB1688TrackingJob.createTrackingJob(msg.fileName, msg.orders, msg.sourceBase64, msg.productsByOrder || {});
      const { sourceBase64, ...state } = created;
      await chrome.storage.local.set({ [TRACKING_SOURCE_KEY]: sourceBase64 });
      const queued = await updateTrackingJob(() => trackingEvent(state, "info", "queued", "Файл принят", {
        total: state.orders.length, parallel: TRACKING_CONCURRENCY,
        skippedTrackedRows: Number(msg.skippedTrackedRows || 0)
      }));
      processTrackingJob();
      return { ok: true, state: WB1688TrackingJob.snapshot(queued) };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type === "WB_1688_TRACKING_GET") {
    getStoredJob().then((state) => {
      if (["idle", "running", "finalizing"].includes(state?.status)) processTrackingJob();
      sendResponse({ ok: true, state: state ? WB1688TrackingJob.snapshot(state) : null });
    });
    return true;
  }
  if (msg?.type === "WB_1688_TRACKING_RESUME") {
    (async () => {
      const paused = await getStoredJob();
      if (paused?.status !== "paused") return { ok: true, state: WB1688TrackingJob.snapshot(paused) };
      const tab = await chrome.tabs.get(paused.captchaTabId).catch(() => null);
      if (tab && (await trackingCaptchaStatus(tab)) !== false) {
        return { ok: false, error: "Завершите проверку во вкладке 1688 и снова нажмите «Продолжить»." };
      }
      const state = await updateTrackingJob((current) => current?.id === paused.id && current.status === "paused" &&
        current.captchaTabId === paused.captchaTabId
        ? { ...current, status: "idle", currentOrder: "" }
        : null);
      if (state) processTrackingJob();
      return { ok: true, state: WB1688TrackingJob.snapshot(state || await getStoredJob()) };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type === "WB_1688_TRACKING_CANCEL") {
    (async () => {
      const existing = await getStoredJob();
      if (!existing || ["completed", "cancelled", "failed"].includes(existing.status)) {
        return { ok: true, state: existing ? WB1688TrackingJob.snapshot(existing) : null };
      }
      const state = await updateTrackingJob((current) => {
        if (!current) return null;
        if (current.status === "finalizing") throw new Error("Итоговый файл уже создаётся.");
        if (!["idle", "running", "paused", "cancelling"].includes(current.status)) return null;
        return trackingEvent({ ...current, status: "cancelling" }, "warn", "cancelling", "Остановка поиска треков");
      });
      if (!state) return { ok: true, state: WB1688TrackingJob.snapshot(await getStoredJob()) };
      const tabs = [...Object.values(state.activeTabsByOrder || {}), ...(state.currentTabId != null ? [state.currentTabId] : [])];
      await Promise.all(tabs.map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
      await chrome.storage.local.remove(TRACKING_SOURCE_KEY);
      const cancelled = await updateTrackingJob((current) => trackingEvent(WB1688TrackingJob.cancelJob(current),
        "warn", "cancelled", "Поиск треков остановлен"));
      return { ok: true, state: WB1688TrackingJob.snapshot(cancelled) };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type === "WB_1688_DELIVERY_START") {
    (async () => {
      const current = await getStoredDeliveryJob();
      const tracking = await getStoredJob();
      if ([current, tracking].some((job) => job && ["idle", "running", "paused", "finalizing", "cancelling"].includes(job.status))) throw new Error("Уже выполняется другое задание.");
      const state = {
        jobId: crypto.randomUUID(),
        fileName: msg.fileName,
        orders: msg.orders,
        tracksByOrder: msg.tracksByOrder,
        statusesByOrder: {},
        index: 0,
        remaining: msg.orders.length,
        progress: 0,
        currentOrder: "",
        activeTabsByOrder: {},
        events: [],
        status: "idle",
        error: ""
      };
      await chrome.storage.local.set({ [DELIVERY_SOURCE_KEY]: msg.sourceBase64 });
      const queued = await updateDeliveryJob(() => deliveryEvent(state, "info", "queued", "Файл принят", {
        total: msg.orders.length, parallel: DELIVERY_CONCURRENCY
      }));
      processDeliveryJob();
      return { ok: true, state: deliverySnapshot(queued) };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type === "WB_1688_DELIVERY_GET") {
    getStoredDeliveryJob().then((state) => {
      if (state?.status === "running" || state?.status === "finalizing") processDeliveryJob();
      sendResponse({ ok: true, state: deliverySnapshot(state) });
    });
    return true;
  }
  if (msg?.type === "WB_1688_DELIVERY_CANCEL") {
    (async () => {
      const existing = await getStoredDeliveryJob();
      if (!existing || ["completed", "cancelled", "failed"].includes(existing.status)) {
        return { ok: true, state: deliverySnapshot(existing) };
      }
      const state = await updateDeliveryJob((current) => {
        if (!current) return null;
        if (current.status === "finalizing") throw new Error("Итоговый файл уже создаётся.");
        if (!["idle", "running", "cancelling"].includes(current.status)) return null;
        return deliveryEvent({ ...current, status: "cancelling" }, "warn", "cancelling", "Остановка проверки");
      });
      if (!state) return { ok: true, state: deliverySnapshot(await getStoredDeliveryJob()) };
      await Promise.all(Object.values(state.activeTabsByOrder || {}).map((tabId) => chrome.tabs.remove(tabId).catch(() => {})));
      await chrome.storage.local.remove(DELIVERY_SOURCE_KEY);
      const cancelled = await updateDeliveryJob((current) => deliveryEvent({
        ...current, status: "cancelled", activeTabsByOrder: {}, currentOrder: ""
      }, "warn", "cancelled", "Проверка остановлена"));
      return { ok: true, state: deliverySnapshot(cancelled) };
    })().then(sendResponse).catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
});

getStoredJob().then((state) => {
  if (["idle", "running", "finalizing"].includes(state?.status)) processTrackingJob();
});
getStoredDeliveryJob().then((state) => {
  if (["running", "finalizing"].includes(state?.status)) processDeliveryJob();
});
