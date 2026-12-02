const panelTransfers = new Map();
const panelCaptureSizes = new Map();
const PANEL_EXPORT_LIMIT = 128 * 1024 * 1024;
const PANEL_EXPORT_TTL = 5 * 60 * 1000;
const panelExecutionContexts = new Map();
chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
  if (method === "Runtime.executionContextCreated") {
    if (!panelExecutionContexts.has(tabId)) panelExecutionContexts.set(tabId, new Map());
    panelExecutionContexts.get(tabId).set(params.context.id, params.context);
  } else if (method === "Runtime.executionContextDestroyed") panelExecutionContexts.get(tabId)?.delete(params.executionContextId);
  else if (method === "Runtime.executionContextsCleared") panelExecutionContexts.delete(tabId);
});
chrome.debugger.onDetach.addListener(({ tabId }) => panelExecutionContexts.delete(tabId));
chrome.tabs.onRemoved.addListener(tabId => panelExecutionContexts.delete(tabId));

function panelMaxChars(args) {
  const value = args.maxChars === undefined ? 20000 : args.maxChars;
  if (!Number.isSafeInteger(value) || value < 0) badArgs("maxCharsが不正です");
  return Math.min(value, 100000);
}

function panelText(value, maxChars) {
  return { source: value.slice(0, maxChars), totalChars: value.length, truncated: value.length > maxChars };
}

function panelList(values, key) {
  const items = [];
  let chars = 0;
  for (const value of values) {
    const length = JSON.stringify(value).length;
    if (items.length >= 1000 || chars + length > 100000) break;
    items.push(value);
    chars += length;
  }
  return { [key]: items, total: values.length, truncated: items.length !== values.length };
}

async function panelConnection(tabId, task) {
  return withDebugger(tabId, async send => {
    const enabled = [];
    const enable = async domain => {
      if (domain === "Runtime" && debugConnections.has(tabId)) return;
      await send(`${domain}.enable`);
      enabled.push(domain);
    };
    try {
      return await task(send, enable);
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError("DEBUGGER_FAILED", "CDPの情報を取得できません", { cause: String(error.message || error) });
    } finally {
      for (const domain of enabled.reverse()) await send(`${domain}.disable`).catch(() => {});
      if (enabled.includes("Runtime")) {
        inspectionContexts.delete(tabId);
        panelExecutionContexts.delete(tabId);
      }
    }
  });
}

async function panelSources(args, css) {
  const tabId = requireTabId(args);
  const action = args.action === undefined ? "list" : args.action;
  const idKey = css ? "styleSheetId" : "scriptId";
  const maxChars = panelMaxChars(args);
  if (!["list", "get"].includes(action)) badArgs("actionが不正です");
  if (action === "get") {
    if ((args[idKey] !== undefined) === (args.url !== undefined)) badArgs(`${idKey} または url を指定してください`);
    if (typeof (args[idKey] ?? args.url) !== "string" || !(args[idKey] ?? args.url)) badArgs("取得対象が不正です");
  } else if (args[idKey] !== undefined || args.url !== undefined || args.maxChars !== undefined) badArgs("listに取得対象やmaxCharsは指定できません");
  return panelConnection(tabId, async (send, enable) => {
    const records = new Map();
    const worlds = new Map();
    const onEvent = (target, method, params) => {
      if (target.tabId !== tabId) return;
      if (method === "Runtime.executionContextCreated") worlds.set(params.context.id, params.context);
      if (!css && method === "Debugger.scriptParsed") records.set(params.scriptId, params);
      if (css && method === "CSS.styleSheetAdded") records.set(params.header.styleSheetId, params.header);
    };
    chrome.debugger.onEvent.addListener(onEvent);
    try {
      await enable("Runtime");
      if (css) await enable("DOM");
      await enable(css ? "CSS" : "Debugger");
      const values = [...records.values()].filter(record => {
        const url = css ? record.sourceURL : record.url;
        const world = worlds.get(record.executionContextId) || panelExecutionContexts.get(tabId)?.get(record.executionContextId);
        return !/^chrome-extension:/i.test(url || "") && (!world || world.auxData?.isDefault !== false) && (!record.executionContextAuxData || record.executionContextAuxData.isDefault !== false);
      });
      const summary = record => ({ [idKey]: record[idKey], url: (css ? record.sourceURL : record.url) || "", length: record.length ?? null });
      if (action === "list") return panelList(values.map(summary), css ? "stylesheets" : "scripts");
      const matches = values.filter(record => args[idKey] !== undefined ? record[idKey] === args[idKey] : (css ? record.sourceURL : record.url) === args.url);
      if (!matches.length) throw new BridgeError("NO_SUCH_RESOURCE", "ソースが見つかりません");
      if (matches.length > 1) badArgs(`urlが複数に一致します。${idKey}を指定してください`);
      const record = matches[0];
      const result = await send(css ? "CSS.getStyleSheetText" : "Debugger.getScriptSource", { [idKey]: record[idKey] });
      return { ...summary(record), ...panelText(css ? result.text : result.scriptSource, maxChars) };
    } finally {
      chrome.debugger.onEvent.removeListener(onEvent);
    }
  });
}

function sources(args) { return panelSources(args, false); }
function stylesheets(args) { return panelSources(args, true); }

function certificateDetails(encoded) {
  if (!encoded) return null;
  try {
    const data = Uint8Array.from(atob(encoded), value => value.charCodeAt(0));
    const read = (start, end) => {
      const tag = data[start++];
      let length = data[start++];
      if (length & 128) {
        const count = length & 127;
        if (!count || count > 4) throw new Error("DER length");
        length = 0;
        for (let i = 0; i < count; i++) length = length * 256 + data[start++];
      }
      if (!Number.isFinite(length) || start + length > end) throw new Error("DER boundary");
      return { tag, start, end: start + length };
    };
    const children = node => {
      const result = [];
      for (let offset = node.start; offset < node.end;) {
        const child = read(offset, node.end);
        result.push(child);
        offset = child.end;
      }
      return result;
    };
    const decode = node => new TextDecoder().decode(data.slice(node.start, node.end));
    const oid = node => [...data.slice(node.start, node.end)].join(",");
    const visit = (node, depth = 0) => {
      if (!(node.tag & 32) || depth > 30) return null;
      const list = children(node);
      const index = list.findIndex(child => child.tag === 6 && oid(child) === "85,29,17");
      const octet = index < 0 ? null : list.slice(index + 1).find(child => child.tag === 4);
      if (octet) {
        const names = read(octet.start, octet.end);
        return children(names).flatMap(name => {
          const bytes = data.slice(name.start, name.end);
          if (name.tag === 130) return [decode(name)];
          if (name.tag === 135 && bytes.length === 4) return [[...bytes].join(".")];
          if (name.tag === 135 && bytes.length === 16) return [Array.from({ length: 8 }, (_, i) => ((bytes[i * 2] << 8) | bytes[i * 2 + 1]).toString(16)).join(":")];
          return [];
        });
      }
      for (const child of list) {
        const result = visit(child, depth + 1);
        if (result) return result;
      }
      return null;
    };
    const root = read(0, data.length);
    const result = { subject: null, issuer: null, validFrom: null, validTo: null, san: visit(root) };
    const top = children(root);
    if (top.length < 3 || top[0].tag !== 48) return result;
    const fields = children(top[0]);
    const versionOffset = fields[0]?.tag === 160 ? 1 : 0;
    const dn = node => {
      const pairs = children(node).flatMap(set => children(set).map(sequence => children(sequence)));
      const common = pairs.find(pair => pair[0]?.tag === 6 && oid(pair[0]) === "85,4,3");
      if (common?.[1]) return decode(common[1]);
      return pairs.map(pair => pair[1] ? decode(pair[1]) : "").filter(Boolean).join(", ") || null;
    };
    const time = node => {
      const value = decode(node);
      const match = /^(\d{2}|\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(value);
      if (!match) return null;
      let year = Number(match[1]);
      if (match[1].length === 2) year += year >= 50 ? 1900 : 2000;
      return Date.UTC(year, Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])) / 1000;
    };
    result.issuer = dn(fields[versionOffset + 2]);
    result.subject = dn(fields[versionOffset + 4]);
    const validity = children(fields[versionOffset + 3]);
    result.validFrom = time(validity[0]);
    result.validTo = time(validity[1]);
    return result;
  } catch { return null; }
}

function certificateSAN(encoded) { return certificateDetails(encoded)?.san ?? null; }

function unavailablePanelDomain(error) {
  return /wasn.t found|not found|not allowed|unsupported|method.*not.*available/i.test(String(error?.message || error));
}

async function securityFallback(tabId, send) {
  const tab = await getTab(tabId);
  let page;
  try { page = new URL(tab.url); } catch {}
  const normalized = value => { try { const url = new URL(value); url.hash = ""; return url.href; } catch { return value; } };
  const record = debugConnections.get(tabId)?.requests?.find(item => item.type === "Document" && normalized(item.url) === normalized(tab.url) && item.securityDetails);
  const details = record?.securityDetails;
  let parsed;
  if (page?.protocol === "https:") {
    const response = await send("Network.getCertificate", { origin: page.origin }).catch(() => null);
    parsed = certificateDetails(response?.tableNames?.[0]);
  }
  return {
    securityState: page?.protocol === "http:" ? "insecure" : record?.securityState ?? null,
    protocol: details?.protocol ?? null, keyExchange: details?.keyExchange || details?.keyExchangeGroup || null, cipher: details?.cipher ?? null,
    certificate: {
      subject: details?.subjectName ?? parsed?.subject ?? null,
      issuer: details?.issuer ?? parsed?.issuer ?? null,
      validFrom: details?.validFrom ?? parsed?.validFrom ?? null,
      validTo: details?.validTo ?? parsed?.validTo ?? null,
      san: details?.sanList ?? parsed?.san ?? null,
    },
    unavailable: "Security domain is unavailable; only cached certificate and recorded document security details are available",
  };
}

async function security(args) {
  const tabId = requireTabId(args);
  return panelConnection(tabId, async (send, enable) => {
    let visible, legacy;
    let notify;
    const arrived = new Promise(resolve => { notify = resolve; });
    const onEvent = (target, method, params) => {
      if (target.tabId !== tabId) return;
      if (method === "Security.visibleSecurityStateChanged") { visible = params.visibleSecurityState; notify(); }
      if (method === "Security.securityStateChanged") legacy = params;
    };
    chrome.debugger.onEvent.addListener(onEvent);
    try {
      try { await enable("Security"); }
      catch (error) {
        if (unavailablePanelDomain(error)) return securityFallback(tabId, send);
        throw error;
      }
      if (!visible) await Promise.race([arrived, new Promise(resolve => setTimeout(resolve, 250))]);
      if (!visible && !legacy) return securityFallback(tabId, send);
      const cert = visible?.certificateSecurityState;
      return {
        securityState: visible?.securityState ?? legacy?.securityState ?? null,
        protocol: cert?.protocol ?? null, keyExchange: cert?.keyExchange || cert?.keyExchangeGroup || null, cipher: cert?.cipher ?? null,
        certificate: { subject: cert?.subjectName ?? null, issuer: cert?.issuer ?? null, validFrom: cert?.validFrom ?? null, validTo: cert?.validTo ?? null, san: certificateSAN(cert?.certificate?.[0]) },
      };
    } finally { chrome.debugger.onEvent.removeListener(onEvent); }
  });
}

async function panelElement(args, task) {
  validateInspect(args);
  const tabId = args.tabId;
  return panelConnection(tabId, async (send, enable) => {
    const token = crypto.randomUUID();
    try {
      const inspected = (await executePage(tabId, "inspect", { ...args, token }, false, send))[0].result.result;
      const result = { count: inspected.count, element: inspected.element };
      if (!inspected.count) return result;
      await enable("Runtime");
      await enable("DOM");
      await send("DOM.getDocument", { depth: 0 });
      for (const context of inspectionContexts.get(tabId)?.values() || []) {
        const remote = await send("Runtime.evaluate", { expression: `globalThis.ChromeBridgePage?.inspectTarget(${JSON.stringify(token)})`, contextId: context.id, objectGroup: token, returnByValue: false }).catch(() => ({}));
        if (remote.result?.subtype !== "node" || !remote.result.objectId) continue;
        const { nodeId } = await send("DOM.requestNode", { objectId: remote.result.objectId });
        if (nodeId) return { ...result, ...await task(send, enable, nodeId, remote.result.objectId, token) };
      }
      throw new BridgeError("STALE_REF", "検査対象の要素が見つかりません（ページ遷移の可能性）");
    } finally {
      await send("Runtime.releaseObjectGroup", { objectGroup: token }).catch(() => {});
      await executePage(tabId, "releaseInspection", {}, false, send).catch(() => {});
    }
  });
}

function domTree(node) {
  let total = 0, retained = 0, chars = 0, shortened = false;
  const visit = value => {
    total++;
    const attributes = value.attributes || [];
    const get = name => { const index = attributes.findIndex((item, i) => i % 2 === 0 && item === name); return index < 0 ? "" : attributes[index + 1]; };
    const item = { nodeName: value.nodeName, nodeType: value.nodeType, id: get("id").slice(0, 200), classes: get("class").slice(0, 200), text: (value.nodeValue || "").slice(0, 200), childNodeCount: value.childNodeCount || 0, children: [] };
    if (get("id").length > 200 || get("class").length > 200 || (value.nodeValue || "").length > 200) shortened = true;
    const length = JSON.stringify(item).length;
    const keep = retained < 1000 && chars + length <= 100000;
    if (keep) { retained++; chars += length; }
    for (const child of [...(value.children || []), ...(value.shadowRoots || [])]) {
      const result = visit(child);
      if (keep && result) item.children.push(result);
    }
    return keep ? item : null;
  };
  const tree = visit(node);
  return { tree, total, truncated: retained < total || shortened };
}

async function dom(args) {
  const maxChars = panelMaxChars(args);
  if (args.depth !== undefined && (!Number.isInteger(args.depth) || args.depth < 0 || args.depth > 10 || args.maxChars !== undefined)) badArgs("depthは0〜10、maxCharsと併用不可です");
  return panelElement(args, async (send, enable, nodeId) => {
    if (args.depth !== undefined) {
      // CDP expects a positive depth; omit children for a requested zero-depth summary.
      const { node } = await send("DOM.describeNode", { nodeId, depth: args.depth || 1, pierce: true });
      if (args.depth === 0) { delete node.children; delete node.shadowRoots; }
      return domTree(node);
    }
    const { outerHTML } = await send("DOM.getOuterHTML", { nodeId });
    const { source, ...rest } = panelText(outerHTML, maxChars);
    return { outerHTML: source, ...rest };
  });
}

async function listeners(args) {
  return panelElement(args, async (send, enable, nodeId, isolatedObjectId, token) => {
    // DOMDebugger only reports handlers in the resolved object's world.
    const { object } = await send("DOM.resolveNode", { nodeId, objectGroup: token });
    if (!object?.objectId) throw new BridgeError("STALE_REF", "イベントの検査対象が見つかりません");
    const result = await send("DOMDebugger.getEventListeners", { objectId: object.objectId, depth: 1, pierce: false });
    return panelList((result.listeners || []).map(({ type, useCapture, passive, once, scriptId, lineNumber, columnNumber }) => ({ type, useCapture, passive, once, scriptId, lineNumber, columnNumber })), "listeners");
  });
}

async function accessibility(args) {
  return panelElement(args, async (send, enable, nodeId) => {
    await enable("Accessibility");
    const result = await send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: true });
    return panelList((result.nodes || []).map(node => ({ nodeId: node.nodeId, backendDOMNodeId: node.backendDOMNodeId, ignored: node.ignored, role: node.role?.value ?? null, name: node.name?.value ?? null, value: node.value?.value ?? null, properties: (node.properties || []).map(property => ({ name: property.name, value: property.value?.value ?? null })), parentId: node.parentId, childIds: node.childIds })), "nodes");
  });
}

function removePanelTransfer(id) {
  const transfer = panelTransfers.get(id);
  if (transfer) clearTimeout(transfer.timer);
  panelTransfers.delete(id);
}

function prunePanelTransfers() {
  const now = Date.now();
  for (const [id, transfer] of panelTransfers) if (transfer.expires <= now) removePanelTransfer(id);
}

function storePanelTransfer(tabId, data) {
  prunePanelTransfers();
  const retained = [...panelTransfers.values()].reduce((sum, transfer) => sum + transfer.data.length, 0) + [...panelCaptureSizes.values()].reduce((sum, length) => sum + length, 0);
  if (retained + data.length > PANEL_EXPORT_LIMIT) throw new BridgeError("RESOURCE_LIMIT", "未取得の診断記録を含む保持量が128Mi文字を超えます");
  const transferId = crypto.randomUUID();
  const timer = setTimeout(() => removePanelTransfer(transferId), PANEL_EXPORT_TTL);
  timer?.unref?.();
  panelTransfers.set(transferId, { tabId, data, timer, expires: Date.now() + PANEL_EXPORT_TTL });
  return { transferId, totalChars: data.length };
}

function getPanelTransfer(args) {
  requireTabId(args);
  if (typeof args.transferId !== "string" || !args.transferId) badArgs("transferIdが不正です");
  prunePanelTransfers();
  const transfer = panelTransfers.get(args.transferId);
  if (!transfer || transfer.tabId !== args.tabId) throw new BridgeError("NO_SUCH_RESOURCE", "書き出しデータが見つかりません（期限切れの可能性）");
  return transfer;
}

function exportRead(args) {
  const transfer = getPanelTransfer(args);
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > transfer.data.length) badArgs("offsetが不正です");
  let end = Math.min(offset + 65536, transfer.data.length);
  // A UTF-16 surrogate pair must not be split across separately encoded JSON chunks.
  if (end < transfer.data.length && /[\uD800-\uDBFF]/.test(transfer.data[end - 1])) end--;
  return { chunk: transfer.data.slice(offset, end), nextOffset: end, done: end === transfer.data.length };
}

function exportRelease(args) {
  getPanelTransfer(args);
  removePanelTransfer(args.transferId);
  return { released: true };
}

chrome.tabs.onRemoved.addListener(tabId => {
  for (const [id, transfer] of panelTransfers) if (transfer.tabId === tabId) removePanelTransfer(id);
});

function panelCaptureLifetime(tabId) {
  let fail;
  const aborted = new Promise((resolve, reject) => { fail = reject; });
  aborted.catch(() => {});
  const timer = setTimeout(() => fail(new BridgeError("TIMEOUT", "診断記録の取得が時間切れになりました")), 110000);
  const onDetach = target => { if (target.tabId === tabId) fail(new BridgeError("DEBUGGER_FAILED", "診断記録の取得中に切断されました")); };
  chrome.debugger.onDetach.addListener(onDetach);
  return { aborted, fail, close: () => { clearTimeout(timer); chrome.debugger.onDetach.removeListener(onDetach); } };
}

async function trace(args) {
  const tabId = requireTabId(args);
  if (!Number.isFinite(args.seconds) || args.seconds <= 0 || args.seconds > 10) badArgs("secondsは0より大きく10以下にしてください");
  return panelConnection(tabId, async send => {
    const lifetime = panelCaptureLifetime(tabId);
    const captureId = crypto.randomUUID();
    panelCaptureSizes.set(captureId, 0);
    const chunks = [];
    let length = 0, first = true, started = false, ended = false, finished = false;
    const append = chunk => {
      if (finished) return;
      prunePanelTransfers();
      const retained = [...panelTransfers.values()].reduce((sum, transfer) => sum + transfer.data.length, 0) + [...panelCaptureSizes.values()].reduce((sum, count) => sum + count, 0);
      if (retained + chunk.length > PANEL_EXPORT_LIMIT) { finished = true; lifetime.fail(new BridgeError("RESOURCE_LIMIT", "診断記録の保持量が128Mi文字を超えました")); return; }
      length += chunk.length;
      panelCaptureSizes.set(captureId, length);
      chunks.push(chunk);
    };
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    const onEvent = (target, method, params) => {
      if (target.tabId !== tabId) return;
      if (method === "Tracing.dataCollected") {
        for (const event of params.value || []) { append((first ? "" : ",") + JSON.stringify(event)); first = false; }
      }
      if (method === "Tracing.tracingComplete") complete(params);
    };
    chrome.debugger.onEvent.addListener(onEvent);
    const wait = promise => Promise.race([promise, lifetime.aborted]);
    try {
      append('{"traceEvents":[');
      await wait(send("Tracing.start", { categories: "devtools.timeline,v8.execute,blink.user_timing,disabled-by-default-devtools.timeline", transferMode: "ReportEvents" }));
      started = true;
      await wait(new Promise(resolve => setTimeout(resolve, args.seconds * 1000)));
      await wait(send("Tracing.end"));
      ended = true;
      const result = await wait(completed);
      if (result.dataLossOccurred) throw new BridgeError("RESOURCE_LIMIT", "トレースのバッファで記録が失われました");
      append("]}");

      if (finished) await lifetime.aborted;
      finished = true;
      panelCaptureSizes.delete(captureId);
      return storePanelTransfer(tabId, chunks.join(""));
    } finally {
      finished = true;
      panelCaptureSizes.delete(captureId);
      lifetime.close();
      chrome.debugger.onEvent.removeListener(onEvent);
      if (started && !ended) await send("Tracing.end").catch(() => {});
    }
  });
}

