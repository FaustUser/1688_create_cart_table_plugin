const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

function makeHarness({
  blockScripts = false, tabStatus = "complete", emptyComponents = false, componentDataForOrder,
  contentDataForOrder = (order) => [{ trackingNumber: `T${order}`, products: [{ offerId: `P${order}` }] }],
  challengeOrder, virtualTime = false
} = {}) {
  const values = {};
  const writes = [];
  const tabs = new Map();
  const openedOrders = [];
  const activatedTabs = [];
  const downloads = [];
  let listener;
  let nextTabId = 1;
  let peakTabs = 0;
  let workbookCalls = 0;
  let workbookTracking;
  let scriptCalls = 0;
  let contentCalls = 0;
  let challengeVisible = Boolean(challengeOrder);
  const componentCallsByOrder = {};
  let now = Date.now();
  let releaseScripts;
  const scriptsGate = blockScripts ? new Promise((resolve) => { releaseScripts = resolve; }) : null;
  const chrome = {
    storage: { local: {
      async get(key) { return { [key]: values[key] }; },
      async set(data) { Object.assign(values, data); writes.push(data); },
      async remove(key) { delete values[key]; }
    } },
    tabs: {
      async create({ url }) {
        openedOrders.push(new URL(url).searchParams.get("orderId"));
        const tab = { id: nextTabId++, url, status: tabStatus };
        tabs.set(tab.id, tab);
        peakTabs = Math.max(peakTabs, tabs.size);
        return tab;
      },
      async get(id) { return tabs.get(id); },
      async update(id, { active }) { if (active) activatedTabs.push(id); },
      async remove(id) { tabs.delete(id); },
      async sendMessage(id) {
        contentCalls += 1;
        const order = new URL(tabs.get(id).url).searchParams.get("orderId");
        return { ok: true, shipments: contentDataForOrder(order, id) };
      },
      onUpdated: { addListener() {}, removeListener() {} }
    },
    scripting: { async executeScript({ target, func }) {
      const order = new URL(tabs.get(target.tabId).url).searchParams.get("orderId");
      if (func.name === "hasCaptchaInPage") {
        context.document = {
          querySelectorAll: () => [],
          title: "1688",
          body: { innerText: challengeVisible && order === challengeOrder ? "请拖动下方滑块完成验证" : "运单号码" }
        };
        return [{ result: func() }];
      }
      if (func.name === "readTrackingNumbersFromPageText") return [{ result: [] }];
      scriptCalls += 1;
      if (scriptsGate) await scriptsGate;
      componentCallsByOrder[order] = (componentCallsByOrder[order] || 0) + 1;
      const result = componentDataForOrder
        ? componentDataForOrder(order, componentCallsByOrder[order], target.tabId)
        : emptyComponents ? [] : [{ trackData: { order }, productData: { order } }];
      return [{ result }];
    } },
    runtime: {
      onMessage: { addListener(callback) { listener = callback; } },
      getURL(path) { return `chrome-extension://test/${path}`; },
      async getContexts() { return [{}]; },
      async sendMessage(message) {
        return message.type === "WB_1688_CREATE_DOWNLOAD_URL" ? { ok: true, url: "blob:test" } : { ok: true };
      }
    },
    downloads: { async download(options) { downloads.push(options); } }
  };
  const context = {
    chrome, console: { info() {}, warn() {}, error() {} }, crypto: webcrypto, importScripts() {},
    WB1688TrackingJob: require("../tracking-job.js"),
    WB1688DeliveryJob: require("../delivery-job.js"),
    WB1688TrackingParser: { shipmentFromComponentData(trackData, productData) {
      return { trackingNumber: trackData.trackingNumber || `T${trackData.order}`,
        products: Array.isArray(productData) ? productData : [{ offerId: `P${trackData.order}` }] };
    } },
    WB1688TrackingMatcher: require("../tracking-matcher.js"),
    WB1688TrackingXlsx: { async enrichTrackingWorkbook(_source, tracking) {
      workbookCalls += 1;
      workbookTracking = tracking;
      return Uint8Array.of(1);
    } },
    setTimeout, clearTimeout, atob, btoa, URL
  };
  if (virtualTime) {
    context.Date = class extends Date { static now() { return now; } };
    context.setTimeout = (resolve, ms) => { now += ms; queueMicrotask(resolve); };
  }
  vm.runInNewContext(fs.readFileSync(require.resolve("../background.js"), "utf8"), context);
  return {
    values, writes, tabs, downloads, context, openedOrders, activatedTabs,
    solveChallenge() { challengeVisible = false; },
    get peakTabs() { return peakTabs; },
    get workbookCalls() { return workbookCalls; },
    get workbookTracking() { return workbookTracking; },
    get scriptCalls() { return scriptCalls; },
    get contentCalls() { return contentCalls; },
    releaseScripts() { releaseScripts?.(); },
    send(message) { return new Promise((resolve) => listener(message, {}, resolve)); }
  };
}

async function waitFor(predicate) {
  for (let i = 0; i < 600 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(predicate(), "background job did not reach the expected state");
}

test("tracking checks three orders in parallel, logs every order and saves once", async () => {
  const h = makeHarness();
  const response = await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders_с_треками.xlsx",
    sourceBase64: btoa("source"), orders: ["1", "2", "3", "4"], skippedTrackedRows: 7,
    productsByOrder: {}
  });
  assert.equal(response.ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  const state = h.values.wb1688TrackingJob;
  assert.equal(h.peakTabs, 3);
  assert.equal(h.contentCalls, 0);
  assert.equal(h.tabs.size, 0);
  assert.equal(h.workbookCalls, 1);
  assert.equal(h.downloads[0].filename, "orders_с_треками_обновлено.xlsx");
  assert.equal(h.values.wb1688TrackingSource, undefined);
  assert.equal(h.writes.filter((entry) => Object.hasOwn(entry, "wb1688TrackingSource")).length, 1);
  assert.ok(h.writes.filter((entry) => Object.hasOwn(entry, "wb1688TrackingJob"))
    .every((entry) => !Object.hasOwn(entry.wb1688TrackingJob, "sourceBase64")));
  assert.equal(state.found, 4);
  assert.equal(state.events.filter((event) => event.phase === "order_done").length, 4);
  assert.equal(state.events[0].skippedTrackedRows, 7);
  assert.ok(state.events.filter((event) => event.phase === "order_done")
    .every((event) => event.elapsedMs >= 0 && event.navigationMs >= 0));
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "again.xlsx", sourceBase64: btoa("second"),
    orders: ["5"], productsByOrder: {}
  })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed" &&
    h.values.wb1688TrackingJob.fileName === "again.xlsx");
  assert.equal(h.values.wb1688TrackingJob.events.filter((event) => event.phase === "order_done").length, 1);
  assert.equal(h.values.wb1688TrackingJob.events[0].phase, "queued");
});

test("tracking reads complete component data before the tab load event", async () => {
  const h = makeHarness({ tabStatus: "loading" });
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx", sourceBase64: btoa("source"),
    orders: ["1"], productsByOrder: {}
  })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  assert.equal(h.contentCalls, 0);
  assert.equal(h.values.wb1688TrackingJob.events.find((event) => event.phase === "order_done").source, "components");
});

test("tracking waits for all product shipments before closing the tab", async () => {
  const h = makeHarness({ virtualTime: true, contentDataForOrder: () => [], componentDataForOrder(_order, call) {
    const first = { trackData: { trackingNumber: "TRACK-10001" },
      productData: [{ offerId: "100", title: "First" }] };
    const second = { trackData: { trackingNumber: "TRACK-20002" },
      productData: [{ offerId: "200", title: "Second" }] };
    return call < 21 ? [first] : [first, second];
  } });
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx", sourceBase64: btoa("source"),
    orders: ["1"], productsByOrder: { "1": [
      { link: "https://detail.1688.com/offer/100.html", title: "First" },
      { link: "https://detail.1688.com/offer/200.html", title: "Second" }
    ] }
  })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  assert.equal(h.values.wb1688TrackingJob.shipmentDataByOrder["1"].length, 2);
  assert.deepEqual(h.openedOrders, ["1"]);
});

test("tracking uses the content fallback when components are missing", async () => {
  const h = makeHarness({ emptyComponents: true, virtualTime: true });
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx", sourceBase64: btoa("source"),
    orders: ["1"], productsByOrder: {}
  })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  assert.ok(h.contentCalls >= 1);
  assert.equal(h.values.wb1688TrackingJob.found, 1);
});

test("tracking reads a shipment that arrives well after page load in the first attempt", async () => {
  const h = makeHarness({
    virtualTime: true,
    componentDataForOrder: (_order, call) => call < 21 ? [] : [
      { trackData: { trackingNumber: "TRACK-10001" }, productData: [{ offerId: "100" }] }
    ],
    contentDataForOrder: () => []
  });
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx", sourceBase64: btoa("source"),
    orders: ["1"]
  })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  assert.deepEqual(Array.from(h.values.wb1688TrackingJob.trackingByOrder["1"]), ["TRACK-10001"]);
  assert.deepEqual(h.openedOrders, ["1"]);
  assert.equal(h.workbookCalls, 1);
});

test("tracking logs timeouts, retries missing or partial results once and merges before export", async () => {
  const first = { trackData: { trackingNumber: "TRACK-10001" }, productData: [{ offerId: "100" }] };
  const second = { trackData: { trackingNumber: "TRACK-20002" }, productData: [{ offerId: "200" }] };
  const h = makeHarness({
    virtualTime: true,
    componentDataForOrder: (order, _call, tabId) => {
      if (order === "1") return tabId <= 3 ? [first] : [second];
      if (order === "3" && tabId > 3) return [first];
      return [];
    },
    contentDataForOrder: () => []
  });
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx", sourceBase64: btoa("source"),
    orders: ["1", "2", "3"], productsByOrder: { "1": [
      { link: "https://detail.1688.com/offer/100.html" },
      { link: "https://detail.1688.com/offer/200.html" }
    ] }
  })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  const state = h.values.wb1688TrackingJob;
  assert.deepEqual(h.openedOrders, ["1", "2", "3", "1", "2", "3"]);
  assert.deepEqual(Array.from(state.trackingByOrder["1"]), ["TRACK-10001", "TRACK-20002"]);
  assert.deepEqual(Array.from(state.trackingByOrder["2"]), []);
  assert.deepEqual(Array.from(state.trackingByOrder["3"]), ["TRACK-10001"]);
  const originalAttempts = state.events.filter((event) => event.phase === "order_done");
  assert.equal(originalAttempts.length, 3);
  assert.ok(originalAttempts.every((event) => event.outcome === "timeout" && event.elapsedMs >= 35000));
  const retries = state.events.filter((event) => event.phase === "order_rechecked");
  assert.deepEqual(Array.from(retries, (event) => event.outcome), ["success", "timeout", "success"]);
  assert.deepEqual(Array.from(h.workbookTracking["1"]), ["TRACK-10001", "TRACK-20002"]);
  assert.deepEqual(Array.from(h.workbookTracking["3"]), ["TRACK-10001"]);
  assert.equal(h.activatedTabs.length, 0);
  assert.equal(h.workbookCalls, 1);
});

test("main-world reader uses the waybill label even without a track component", () => {
  const h = makeHarness();
  const item = (label, value) => ({ querySelector(selector) {
    return { textContent: selector === ".info-item-tit" ? label : value };
  } });
  const product = { tagName: "LOGISTICS-INFO-PRODUCT", data: [{ name: "Товар" }] };
  const message = { tagName: "LOGISTICS-INFO-MESSAGE",
    shadowRoot: { querySelectorAll(selector) {
      return selector === ".info-item" ? [
        item("物流编号：", "LP00851692921520"),
        item("运单号码：", "435403379191067")
      ] : [];
    } },
    parentElement: { querySelector(selector) {
      return selector === "logistics-info-product" ? product : null;
    } }
  };
  h.context.document = { querySelectorAll() { return [message, product]; } };
  const result = h.context.readLogisticsComponentsInPage();
  assert.equal(result.length, 1);
  assert.equal(result[0].trackData.waybillNo, "435403379191067");
  assert.equal(result[0].productData[0].name, "Товар");
  h.context.document = { body: { innerText: "物流编号：LP00851692921520\n运单号码：435403379191067" } };
  assert.deepEqual(Array.from(h.context.readTrackingNumbersFromPageText(),
    (shipment) => shipment.trackingNumber), ["435403379191067"]);
});

test("both journals retain more than 200 events", () => {
  const h = makeHarness();
  let tracking = { events: [] };
  let delivery = { events: [] };
  for (let i = 0; i < 250; i++) {
    tracking = h.context.trackingEvent(tracking, "info", "test", `tracking ${i}`);
    delivery = h.context.deliveryEvent(delivery, "info", "test", `delivery ${i}`);
  }
  assert.equal(tracking.events.length, 250);
  assert.equal(delivery.events.length, 250);
});

test("tracking cancellation closes all three tabs and does not create a workbook", async () => {
  const h = makeHarness({ blockScripts: true });
  assert.equal((await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx",
    sourceBase64: btoa("source"), orders: ["1", "2", "3", "4"], productsByOrder: {}
  })).ok, true);
  await waitFor(() => h.scriptCalls === 3);
  const cancelled = await h.send({ type: "WB_1688_TRACKING_CANCEL" });
  assert.equal(cancelled.state.status, "cancelled");
  h.releaseScripts();
  await waitFor(() => h.tabs.size === 0);
  assert.equal(h.values.wb1688TrackingSource, undefined);
  assert.equal(h.values.wb1688TrackingJob.status, "cancelled");
  assert.equal(h.workbookCalls, 0);
  assert.equal(h.downloads.length, 0);
});

test("tracking stops opening tabs at a CAPTCHA, retains progress and resumes on request", async () => {
  const h = makeHarness({ challengeOrder: "4" });
  const started = await h.send({
    type: "WB_1688_TRACKING_START", fileName: "orders.xlsx", sourceBase64: btoa("source"),
    orders: ["1", "2", "3", "4", "5", "6", "7", "8"], productsByOrder: {}
  });
  assert.equal(started.ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "paused" && h.tabs.size === 1);
  const paused = h.values.wb1688TrackingJob;
  const [captchaTab] = h.tabs.values();
  assert.equal(new URL(captchaTab.url).searchParams.get("orderId"), "4");
  assert.deepEqual(h.activatedTabs, [captchaTab.id]);
  assert.equal(paused.empty, 0);
  assert.ok(paused.found > 0);
  assert.ok(!Object.hasOwn(paused.trackingByOrder, "4"));
  assert.equal(h.values.wb1688TrackingSource, btoa("source"));
  assert.equal(h.workbookCalls, 0);
  const openedBefore = h.openedOrders.length;
  assert.ok(openedBefore < paused.orders.length);
  assert.equal((await h.send({ type: "WB_1688_TRACKING_GET" })).state.status, "paused");
  assert.equal((await h.send({ type: "WB_1688_TRACKING_RESUME" })).ok, false);
  assert.equal(h.openedOrders.length, openedBefore);

  h.solveChallenge();
  assert.equal((await h.send({ type: "WB_1688_TRACKING_RESUME" })).ok, true);
  await waitFor(() => h.values.wb1688TrackingJob?.status === "completed");
  for (const order of Object.keys(paused.trackingByOrder)) {
    assert.equal(h.openedOrders.filter((opened) => opened === order).length, 1);
  }
  assert.equal(h.values.wb1688TrackingJob.found, 8);
  assert.equal(h.tabs.size, 0);
  assert.equal(h.workbookCalls, 1);
});

test("tracking recognizes a 1688 CAPTCHA redirect before the document is accessible", async () => {
  const h = makeHarness();
  assert.equal(await h.context.trackingCaptchaStatus({
    id: 1, url: "https://air.1688.com/app/ctf-page/_____tmd_____/punish?x5secdata=fixture"
  }), true);
  assert.equal(h.scriptCalls, 0);
});
