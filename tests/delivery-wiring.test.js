const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const popupHtml = fs.readFileSync(require.resolve("../popup.html"), "utf8");
const popupJs = fs.readFileSync(require.resolve("../popup.js"), "utf8");
const background = fs.readFileSync(require.resolve("../background.js"), "utf8");

async function showDeliveryInspection(inspection) {
  const listener = popupJs.slice(
    popupJs.indexOf('deliveryFileEl.addEventListener("change"'),
    popupJs.indexOf('deliveryStopBtn.addEventListener(')
  );
  let onChange;
  const deliveryLog = { textContent: "" };
  const deliveryChooseBtn = { disabled: false };
  vm.runInNewContext(listener, {
    deliveryFileEl: {
      files: [{ name: "orders.xlsx", arrayBuffer: async () => new ArrayBuffer(0) }],
      value: "", addEventListener(_event, handler) { onChange = handler; }
    },
    deliveryChooseBtn, deliveryFileNameEl: { textContent: "" },
    $: () => deliveryLog, log() {}, Uint8Array,
    WB1688TrackingXlsx: { inspectDeliveryWorkbook: async () => inspection }
  });
  await onChange();
  return { message: deliveryLog.textContent, disabled: deliveryChooseBtn.disabled };
}

test("delivery control starts only for workbook orders with tracks", () => {
  assert.match(popupHtml, /<script src="config\.js"><\/script>\s*<script src="tracking-xlsx\.js"><\/script>/);
  assert.match(background, /importScripts\("config\.js",/);
  assert.match(popupHtml, /Проверить доставку/);
  assert.match(popupHtml, /id="deliveryFile"/);
  assert.match(popupJs, /inspectDeliveryWorkbook\(bytes\)/);
  assert.match(popupJs, /orders:\s*inspection\.orders/);
  assert.match(popupJs, /tracksByOrder:\s*inspection\.tracksByOrder/);
});

test("reports no work when only skipped WeChat rows remain", async () => {
  for (const skippedDeliveredOrders of [0, 1]) {
    const { message, disabled } = await showDeliveryInspection({ orders: [], skippedDeliveredOrders, skippedDeliveryRows: 1 });
    assert.match(message, /Нет трек-номеров, требующих проверки/);
    assert.doesNotMatch(message, /Ошибка|Все .* доставлены/);
    if (skippedDeliveredOrders) assert.match(message, /Доставленных заказов: 1/);
    assert.equal(disabled, false);
  }
});

test("keeps the missing-tracks error for a workbook without WeChat rows", async () => {
  const { message } = await showDeliveryInspection({ orders: [], skippedDeliveredOrders: 0, skippedDeliveryRows: 0 });
  assert.equal(message, "Ошибка: В файле нет заказов с трек-номерами.");
});

test("keeps the delivered-only message", async () => {
  const { message } = await showDeliveryInspection({ orders: [], skippedDeliveredOrders: 1, skippedDeliveryRows: 0 });
  assert.equal(message, "Все 1 заказов уже доставлены. Повторная проверка не требуется.");
});

test("delivery job reads each page and downloads a separate workbook", () => {
  assert.match(background, /WB_1688_DELIVERY_START/);
  assert.match(background, /WB_1688_DELIVERY_GET/);
  assert.match(background, /WB_1688_DELIVERY_CANCEL/);
  assert.match(background, /readDeliveryStatusesInPage/);
  assert.match(background, /enrichDeliveryWorkbook/);
  assert.match(background, /_со_статусами\.xlsx/);
});

test("delivery job probes before full load, uses three tabs and stores workbook separately", () => {
  const collection = background.slice(background.indexOf("async function collectOrderDelivery"), background.indexOf("async function processDeliveryJob"));
  assert.doesNotMatch(collection, /waitForTabComplete/);
  assert.match(collection, /injectImmediately: true/);
  assert.match(background, /DELIVERY_CONCURRENCY = 3/);
  assert.match(background, /runDeliveryPool\(pending, DELIVERY_CONCURRENCY/);
  assert.match(background, /DELIVERY_SOURCE_KEY/);
  assert.match(background, /events: \[\]/);
  assert.match(popupHtml, /id="deliveryLog"/);
  assert.match(popupJs, /formatJobEvent/);
  assert.match(popupJs, /deliveryLog"\)\.textContent = ""/);
  assert.doesNotMatch(background, /\.slice\(-200\)/);
});
