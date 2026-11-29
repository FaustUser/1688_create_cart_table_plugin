(function (root) {
  const config = { deliverySkipText: "WeChat" };
  root.WB1688Config = config;
  if (typeof module !== "undefined") module.exports = config;
})(typeof globalThis !== "undefined" ? globalThis : this);
