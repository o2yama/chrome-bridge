function applicationAction(args, actions) {
  requireTabId(args);
  requireBooleanIfPresent(args, "reveal");
  requireBooleanIfPresent(args, "userInstructed");
  const action = args.action === undefined ? "list" : args.action;
  if (!actions.includes(action)) badArgs("操作が不正です");
  return action;
}

function applicationMutation(args) {
  if (args.userInstructed !== true) throw new BridgeError("INPUT_BLOCKED", "状態の変更には userInstructed: true が必要です");
}

function applicationString(args, name, optional = false, empty = false) {
  if (optional && args[name] === undefined) return;
  if (typeof args[name] !== "string" || (!empty && !args[name])) badArgs(`${name}が不正です`);
}

function applicationUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    return url;
  } catch { badArgs("http(s) URLが必要です"); }
}

function applicationPage(args) {
  const skip = args.skip === undefined ? 0 : args.skip;
  const limit = args.limit === undefined ? 20 : args.limit;
  if (!Number.isSafeInteger(skip) || skip < 0) badArgs("skipが不正です");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) badArgs("limitは1〜100で指定してください");
  return { skip, limit };
}

function applicationMaxChars(args) {
  const value = args.maxChars === undefined ? 20000 : args.maxChars;
  if (!Number.isSafeInteger(value) || value < 0) badArgs("maxCharsが不正です");
  return Math.min(value, 100000);
}

async function applicationConnection(args, domains, task) {
  return withDebugger(args.tabId, async send => {
    const enabled = [];
    try {
      for (const domain of domains) {
        if (domain === "Runtime" && debugConnections.has(args.tabId)) continue;
        await send(`${domain}.enable`);
        enabled.push(domain);
      }
      return await task(send);
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError("DEBUGGER_FAILED", "Application情報の取得・操作に失敗しました", { cause: String(error.message || error) });
    } finally {
      for (const domain of enabled.reverse()) await send(`${domain}.disable`).catch(() => {});
    }
  });
}

async function applicationOrigin(send) {
  const { frameTree } = await send("Page.getFrameTree");
  const frame = frameTree?.frame;
  if (!frame?.id || !frame.url) throw new BridgeError("CANNOT_ACCESS_PAGE", "最上位フレームを取得できません");
  const origin = applicationUrl(frame.url).origin;
  const { storageKey } = await send("Storage.getStorageKeyForFrame", { frameId: frame.id });
  if (typeof storageKey !== "string" || !storageKey) throw new BridgeError("DEBUGGER_FAILED", "storageKeyを取得できません");
  return { origin, storageKey, url: frame.url, frameId: frame.id };
}

function applicationValueLength(value) {
  if (typeof value === "string") return value.length;
  try { return (JSON.stringify(value) || "").length; } catch { return null; }
}

function applicationRedact(value, key = "", reveal = false, seen = new WeakSet(), depth = 0) {
  if (depth > 30) return { truncated: true, totalChars: applicationValueLength(value) };
  if (!reveal && shouldRedactValue(key, value)) return { length: applicationValueLength(value) };
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const result = Array.isArray(value)
      ? value.map(item => applicationRedact(item, "", reveal, seen, depth + 1))
      : Object.fromEntries(Object.entries(value).map(([name, item]) => [name, applicationRedact(item, name, reveal, seen, depth + 1)]));
    seen.delete(value);
    return result;
  }
  if (!reveal && typeof value === "string" && /^[\s]*[\[{]/.test(value)) {
    let parsed;
    try { parsed = JSON.parse(value); } catch { return value; }
    try { return JSON.stringify(applicationRedact(parsed, "", false, seen, depth + 1)); }
    catch { return { length: value.length, truncated: true }; }
  }
  return value;
}

// A shared character/node budget keeps nested values and escaped JSON below Native Messaging's 1 MiB limit.
function applicationBound(value, budget = { chars: 100000, nodes: 4000, truncated: false }, depth = 0) {
  if (budget.nodes-- <= 0 || depth > 30 || budget.chars <= 0) {
    budget.truncated = true;
    return { truncated: true, totalChars: applicationValueLength(value) };
  }
  if (typeof value === "string") {
    const length = Math.min(value.length, budget.chars);
    budget.chars -= length;
    if (length < value.length) {
      budget.truncated = true;
      return { text: value.slice(0, length), totalChars: value.length, truncated: true };
    }
    return value;
  }
  if (value && typeof value === "object") {
    if (value.truncated === true) budget.truncated = true;
    const result = Array.isArray(value) ? [] : {};
    const pairs = Object.entries(value);
    let omitted = false;
    for (const [name, item] of pairs) {
      if (budget.nodes <= 0 || budget.chars < name.length) { budget.truncated = true; omitted = true; break; }
      budget.chars -= name.length;
      const bounded = applicationBound(item, budget, depth + 1);
      if (Array.isArray(result)) result.push(bounded);
      else Object.defineProperty(result, name, { value: bounded, enumerable: true, configurable: true, writable: true });
    }
    return omitted && depth > 1 ? { value: result, totalEntries: pairs.length, truncated: true } : result;
  }
  return value;
}

function applicationResult(result) {
  const budget = { chars: 100000, nodes: 4000, truncated: false };
  const bounded = applicationBound(result, budget);
  for (const name of ["total", "skip", "limit", "hasMore", "found"]) if (result[name] !== undefined) bounded[name] = result[name];
  return { ...bounded, truncated: Boolean(result.truncated || budget.truncated) };
}

function applicationList(name, rows) {
  return applicationResult({ [name]: rows.slice(0, 1000), total: rows.length, truncated: rows.length > 1000 });
}

async function cookies(args) {
  const action = applicationAction(args, ["list", "set", "delete", "clear"]);
  for (const name of ["all", "secure", "httpOnly"]) requireBooleanIfPresent(args, name);
  if (args.url !== undefined) applicationUrl(args.url);
  if (args.all && (args.url !== undefined || action !== "list")) badArgs("allはURL指定なしのlist専用です");
  for (const name of ["domain", "path"]) applicationString(args, name, true);
  if (args.sameSite !== undefined && !["Strict", "Lax", "None"].includes(args.sameSite)) badArgs("sameSiteが不正です");
  if (args.expires !== undefined && !Number.isFinite(args.expires)) badArgs("expiresが不正です");
  if (action === "set" || action === "delete") applicationString(args, "name");
  if (action === "set") applicationString(args, "value", false, true);
  if (action !== "list") applicationMutation(args);
  return applicationConnection(args, [], async send => {
    if (action === "list") {
      const response = args.all ? await send("Network.getAllCookies") : await send("Network.getCookies", { urls: [args.url || (await getTab(args.tabId)).url] });
      return applicationList("cookies", (response.cookies || []).map(cookie => ({ ...cookie, value: !args.reveal && shouldRedactValue(cookie.name, cookie.value, "cookie") ? { length: String(cookie.value || "").length } : cookie.value })));
    }
    if (action === "clear") {
      // The target agent resolves its own browser context; never use an unrelated browser endpoint.
      await send("Storage.clearCookies");
      return { cleared: true };
    }
    const params = { name: args.name };
    for (const name of ["domain", "path"]) if (args[name] !== undefined) params[name] = args[name];
    if (args.url !== undefined || args.domain === undefined) params.url = args.url || (await getTab(args.tabId)).url;
    if (action === "delete") {
      await send("Network.deleteCookies", params);
      return { deleted: true };
    }
    params.value = args.value;
    for (const name of ["secure", "httpOnly", "sameSite", "expires"]) if (args[name] !== undefined) params[name] = args[name];
    const response = await send("Network.setCookie", params);
    if (response.success === false) throw new BridgeError("DEBUGGER_FAILED", "Cookieを設定できません");
    return { set: true };
  });
}

async function storage(args) {
  const action = applicationAction(args, ["list", "get", "set", "delete", "clear"]);
  if (!["local", "session"].includes(args.area)) badArgs("areaはlocalまたはsessionで指定してください");
  if (["get", "set", "delete"].includes(action)) applicationString(args, "key", false, true);
  if (action === "set") applicationString(args, "value", false, true);
  if (["set", "delete", "clear"].includes(action)) applicationMutation(args);
  return applicationOptionalDomain(args, "DOMStorage", async send => {
    const { storageKey } = await applicationOrigin(send);
    const storageId = { storageKey, isLocalStorage: args.area === "local" };
    if (action === "set") {
      await send("DOMStorage.setDOMStorageItem", { storageId, key: args.key, value: args.value });
      return { set: true };
    }
    if (action === "delete") {
      await send("DOMStorage.removeDOMStorageItem", { storageId, key: args.key });
      return { deleted: true };
    }
    if (action === "clear") { await send("DOMStorage.clear", { storageId }); return { cleared: true }; }
    const { entries = [] } = await send("DOMStorage.getDOMStorageItems", { storageId });
    if (action === "get") {
      const entry = entries.find(([key]) => key === args.key);
      return applicationResult({ key: args.key, value: entry ? applicationRedact(entry[1], entry[0], args.reveal) : null, found: Boolean(entry) });
    }
    return applicationList("entries", entries.map(([key, value]) => ({ key, value: applicationRedact(value, key, args.reveal) })));
  }, async send => {
    const result = await applicationIsolated(send, applicationStoragePage, { ...args, action });
    if (action === "list") return applicationList("entries", result.entries.map(({ key, value }) => ({ key, value: applicationRedact(value, key, args.reveal) })));
    if (action === "get" && result.found) result.value = applicationRedact(result.value, args.key, args.reveal);
    return applicationResult(result);
  });
}

async function applicationRemoteValue(send, remote) {
  if (!remote) return null;
  if (remote.objectId) {
    const response = await send("Runtime.callFunctionOn", { objectId: remote.objectId, functionDeclaration: "function() { return this; }", returnByValue: true });
    if (response.exceptionDetails) throw new BridgeError("DEBUGGER_FAILED", "IndexedDBの値を展開できません");
    return response.result?.value ?? response.result?.unserializableValue ?? null;
  }
  return remote.value ?? remote.unserializableValue ?? null;
}

async function indexeddb(args) {
  const action = applicationAction(args, ["list", "schema", "records", "clear", "delete"]);
  if (action !== "list") applicationString(args, "database");
  if (["records", "clear"].includes(action)) applicationString(args, "store");
  applicationString(args, "index", true, true);
  const { skip, limit } = applicationPage(args);
  if (["clear", "delete"].includes(action)) applicationMutation(args);
  return applicationOptionalDomain(args, "IndexedDB", async send => {
    const { storageKey } = await applicationOrigin(send);
    const params = { storageKey };
    if (action === "list") {
      const response = await send("IndexedDB.requestDatabaseNames", params);
      return applicationList("databases", response.databaseNames || []);
    }
    params.databaseName = args.database;
    if (action === "schema") return applicationResult({ database: (await send("IndexedDB.requestDatabase", params)).databaseWithObjectStores });
    if (action === "delete") { await send("IndexedDB.deleteDatabase", params); return { deleted: true }; }
    params.objectStoreName = args.store;
    if (action === "clear") { await send("IndexedDB.clearObjectStore", params); return { cleared: true }; }
    const response = await send("IndexedDB.requestData", { ...params, indexName: args.index || "", skipCount: skip, pageSize: limit });
    const rows = response.objectStoreDataEntries || [];
    const entries = [];
    try {
      for (const row of rows) {
        const key = await applicationRemoteValue(send, row.key);
        const primaryKey = await applicationRemoteValue(send, row.primaryKey);
        const value = await applicationRemoteValue(send, row.value);
        entries.push({ key: applicationRedact(key, "", args.reveal), primaryKey: applicationRedact(primaryKey, "", args.reveal), value: applicationRedact(value, typeof primaryKey === "string" ? primaryKey : typeof key === "string" ? key : "", args.reveal) });
      }
    } finally {
      for (const objectId of new Set(rows.flatMap(row => [row.key?.objectId, row.primaryKey?.objectId, row.value?.objectId]).filter(Boolean))) await send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
    return applicationResult({ entries, skip, limit, hasMore: Boolean(response.hasMore), truncated: Boolean(response.hasMore) });
  }, send => applicationIndexedDBFallback(send, args, action, skip, limit));
}

function applicationTextMime(mime) {
  return /^(?:text\/|application\/(?:json|javascript|x-javascript|xml|x-www-form-urlencoded|graphql)(?:;|$)|[^;]+\+(?:json|xml)(?:;|$))/i.test(mime);
}

function applicationCacheUrl(value) {
  try {
    const url = new URL(redactUrl(value));
    for (const [name, item] of url.searchParams) if (shouldRedactValue(name, item)) url.searchParams.set(name, "[redacted]");
    return url.href;
  } catch { return redactUrl(value); }
}

function applicationCacheEntry(entry, reveal) {
  if (reveal) return entry;
  const headers = rows => (rows || []).map(({ name, value }) => ({ name, value: shouldRedactValue(name, value, "header") || shouldRedactValue(name, value) ? { length: value.length } : applicationRedact(value, name) }));
  return { ...entry, requestURL: applicationCacheUrl(entry.requestURL), requestHeaders: headers(entry.requestHeaders), responseHeaders: headers(entry.responseHeaders) };
}

async function cache(args) {
  const action = applicationAction(args, ["list", "entries", "body", "delete", "delete-entry"]);
  if (action !== "list") applicationString(args, "cacheId");
  if (["body", "delete-entry"].includes(action)) applicationUrl(args.url);
  const { skip, limit } = applicationPage(args);
  const maxChars = applicationMaxChars(args);
  if (["delete", "delete-entry"].includes(action)) applicationMutation(args);
  return applicationConnection(args, [], async send => {
    const { storageKey } = await applicationOrigin(send);
    const { caches = [] } = await send("CacheStorage.requestCacheNames", { storageKey });
    if (action === "list") return applicationList("caches", caches);
    if (!caches.some(item => item.cacheId === args.cacheId)) throw new BridgeError("NO_SUCH_RESOURCE", "このオリジンに該当するキャッシュがありません");
    if (action === "delete") { await send("CacheStorage.deleteCache", { cacheId: args.cacheId }); return { deleted: true }; }
    if (action === "delete-entry") { await send("CacheStorage.deleteEntry", { cacheId: args.cacheId, request: args.url }); return { deleted: true }; }
    if (action === "entries") {
      const response = await send("CacheStorage.requestEntries", { cacheId: args.cacheId, skipCount: skip, pageSize: limit });
      return applicationResult({ entries: (response.cacheDataEntries || []).map(item => applicationCacheEntry(item, args.reveal)), total: response.returnCount, skip, limit, truncated: skip + (response.cacheDataEntries || []).length < response.returnCount });
    }
    // CDP returns only the body; locate its headers first to avoid decoding a binary response as text.
    let match;
    for (let offset = 0; offset < 10000 && !match; offset += 100) {
      const response = await send("CacheStorage.requestEntries", { cacheId: args.cacheId, skipCount: offset, pageSize: 100, pathFilter: new URL(args.url).pathname });
      const entries = response.cacheDataEntries || [];
      match = entries.find(item => item.requestURL === args.url);
      if (offset + entries.length >= response.returnCount || entries.length < 100) break;
    }
    if (!match) throw new BridgeError("NO_SUCH_RESOURCE", "キャッシュエントリが見つかりません");
    const mime = (match.responseHeaders || []).find(item => item.name.toLowerCase() === "content-type")?.value || "";
    if (!applicationTextMime(mime)) return { body: null, truncated: false, bodyUnavailable: "non-text" };
    const response = await send("CacheStorage.requestCachedResponse", { cacheId: args.cacheId, requestURL: args.url, requestHeaders: match.requestHeaders || [] });
    const body = new TextDecoder().decode(Uint8Array.from(atob(response.response.body), char => char.charCodeAt(0)));
    const redacted = applicationRedact(body, args.url, args.reveal);
    const output = typeof redacted === "string" ? redacted : JSON.stringify(redacted);
    return { body: output.slice(0, maxChars), totalChars: body.length, truncated: output.length > maxChars };
  });
}

async function serviceWorker(args) {
  const action = applicationAction(args, ["list", "unregister", "update"]);
  if (action !== "list") { applicationUrl(args.scope); applicationMutation(args); }
  return applicationConnection(args, [], async send => {
    const { origin } = await applicationOrigin(send);
    if (args.scope !== undefined && applicationUrl(args.scope).origin !== origin) badArgs("scopeは対象タブと同じオリジンを指定してください");
    const registrations = new Map(), versions = new Map();
    let changedAt = Date.now();
    let registrationsReceived = false;
    const listener = (source, method, params) => {
      if (source.tabId !== args.tabId) return;
      if (method === "ServiceWorker.workerRegistrationUpdated") {
        registrationsReceived = true;
        for (const registration of params.registrations || []) {
          if (registration.isDeleted) registrations.delete(registration.registrationId);
          else registrations.set(registration.registrationId, registration);
        }
        changedAt = Date.now();
      } else if (method === "ServiceWorker.workerVersionUpdated") {
        for (const version of params.versions || []) versions.set(version.versionId, version);
        changedAt = Date.now();
      }
    };
    chrome.debugger.onEvent.addListener(listener);
    let enabled = false;
    try {
      try { await send("ServiceWorker.enable"); }
      catch (error) {
        if (!applicationUnsupported(error)) throw error;
        return applicationServiceWorkerFallback(send, args, action);
      }
      enabled = true;
      // Initial registrations and versions are delivered asynchronously, including an empty list.
      const deadline = Date.now() + 1000;
      do { await new Promise(resolve => setTimeout(resolve, 50)); } while (Date.now() < deadline && (!registrationsReceived || Date.now() - changedAt < 150));
      const rows = [...registrations.values()].filter(item => {
        try { return new URL(item.scopeURL).origin === origin; } catch { return false; }
      }).map(item => {
        const candidates = [...versions.values()].filter(version => version.registrationId === item.registrationId);
        const version = candidates.find(version => version.status === "activated") || candidates.at(-1);
        return { registrationId: item.registrationId, scope: item.scopeURL, scriptURL: version?.scriptURL ?? null, status: version?.status ?? null, runningStatus: version?.runningStatus ?? null };
      });
      if (action === "list") return applicationList("registrations", rows);
      if (!rows.some(item => item.scope === args.scope)) throw new BridgeError("NO_SUCH_RESOURCE", "Service Workerの登録が見つかりません");
      await send(action === "unregister" ? "ServiceWorker.unregister" : "ServiceWorker.updateRegistration", { scopeURL: args.scope });
      return action === "unregister" ? { unregistered: true } : { updated: true };
    } finally {
      if (enabled) await send("ServiceWorker.disable").catch(() => {});
      chrome.debugger.onEvent.removeListener(listener);
    }
  });
}

async function storageUsage(args) {
  requireTabId(args);
  return applicationConnection(args, [], async send => {
    const { origin } = await applicationOrigin(send);
    const { usage, quota, usageBreakdown } = await send("Storage.getUsageAndQuota", { origin });
    return { origin, usage, quota, usageBreakdown };
  });
}

async function storageClear(args) {
  requireTabId(args);
  requireBooleanIfPresent(args, "userInstructed");
  applicationMutation(args);
  const types = args.types === undefined ? "all" : args.types;
  const allowed = new Set(["appcache", "cookies", "file_systems", "indexeddb", "local_storage", "shader_cache", "websql", "service_workers", "cache_storage", "interest_groups", "shared_storage", "storage_buckets", "all", "other"]);
  if (typeof types !== "string" || !types || types.split(",").some(item => !allowed.has(item))) badArgs("typesが不正です");
  return applicationConnection(args, [], async send => {
    const { origin } = await applicationOrigin(send);
    await send("Storage.clearDataForOrigin", { origin, storageTypes: types });
    return { origin, types, cleared: true };
  });
}

function applicationUnsupported(error) {
  return /-32601|wasn't found|was not found|not supported|not allowed/i.test(String(error.message || error));
}

async function applicationOptionalDomain(args, domain, task, fallback) {
  return applicationConnection(args, [], async send => {
    let enabled = false;
    try {
      try { await send(`${domain}.enable`); }
      catch (error) { if (applicationUnsupported(error)) return fallback(send); throw error; }
      enabled = true;
      return await task(send);
    } finally {
      if (enabled) await send(`${domain}.disable`).catch(() => {});
    }
  });
}

async function applicationIsolated(send, fn, args) {
  const { frameId, origin } = await applicationOrigin(send);
  const { executionContextId } = await send("Page.createIsolatedWorld", { frameId, worldName: "chrome-bridge-application" });
  const response = await send("Runtime.evaluate", { expression: `(${fn.toString()})(${JSON.stringify({ ...args, expectedOrigin: origin })})`, contextId: executionContextId, awaitPromise: true, returnByValue: true });
  if (response.exceptionDetails || !response.result?.value) throw new BridgeError("DEBUGGER_FAILED", "ページ内のApplication情報を取得できません");
  const result = response.result.value;
  if (!result.ok) throw new BridgeError(result.error.code, result.error.message, result.error.detail || {});
  return result.result;
}

async function applicationIndexedDBFallback(send, args, action, skip, limit) {
  const result = await applicationIsolated(send, applicationIndexedDBPage, { ...args, action, skip, limit });
  if (action === "list") return applicationList("databases", result.databases);
  if (action === "records") result.entries = result.entries.map(({ key, primaryKey, value }) => ({ key: applicationRedact(key, "", args.reveal), primaryKey: applicationRedact(primaryKey, "", args.reveal), value: applicationRedact(value, typeof primaryKey === "string" ? primaryKey : typeof key === "string" ? key : "", args.reveal) }));
  return applicationResult(result);
}

async function applicationIndexedDBPage(args) {
  let db, transaction, cancelled = false;
  const fail = (code, message, detail) => { const error = new Error(message); error.code = code; error.detail = detail; throw error; };
  let timer;
  const work = async () => {
    if (location.origin !== args.expectedOrigin) fail("CANNOT_ACCESS_PAGE", "ページのオリジンが変わりました");
    if (typeof indexedDB.databases !== "function") fail("UNSUPPORTED", "IndexedDB.databasesが利用できません");
    const names = await indexedDB.databases();
    if (cancelled) return;
    if (args.action === "list") return { databases: names.map(item => item.name).filter(name => typeof name === "string") };
    if (!names.some(item => item.name === args.database)) fail("NO_SUCH_RESOURCE", "IndexedDBデータベースがありません");
    if (args.action === "delete") {
      await new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(args.database);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
      return { deleted: true };
    }
    db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(args.database);
      request.onupgradeneeded = event => {
        if (cancelled || event.oldVersion === 0) request.transaction.abort();
      };
      request.onerror = () => reject(Object.assign(new Error("IndexedDBを開けません（削除された可能性）"), { code: "NO_SUCH_RESOURCE" }));
      request.onsuccess = () => {
        if (cancelled) { request.result.close(); return; }
        resolve(request.result);
      };
    });
    if (cancelled) return;
    db.onversionchange = () => db.close();
    if (args.action === "schema") {
      const objectStores = [];
      if (db.objectStoreNames.length) {
        transaction = db.transaction([...db.objectStoreNames], "readonly");
        for (const name of db.objectStoreNames) {
          const store = transaction.objectStore(name);
          objectStores.push({ name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes: [...store.indexNames].map(indexName => {
            const index = store.index(indexName);
            return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
          }) });
        }
      }
      return { database: { name: db.name, version: db.version, objectStores } };
    }
    if (!db.objectStoreNames.contains(args.store)) fail("NO_SUCH_RESOURCE", "IndexedDBストアがありません");
    transaction = db.transaction(args.store, args.action === "clear" ? "readwrite" : "readonly");
    const store = transaction.objectStore(args.store);
    if (args.action === "clear") {
      await new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error("clear失敗"));
        store.clear();
      });
      return { cleared: true };
    }
    if (args.index && !store.indexNames.contains(args.index)) fail("NO_SUCH_RESOURCE", "IndexedDBインデックスがありません");
    let hasMore = false, serializationLimited = false;
    const jsonValue = value => {
      const seen = new WeakSet();
      const convert = (item, depth = 0) => {
        if (depth > 30) { serializationLimited = true; return { unavailable: "depth-limit" }; }
        if (item === undefined || typeof item === "bigint" || typeof item === "number" && !Number.isFinite(item)) { serializationLimited = true; return { type: typeof item, description: String(item) }; }
        if (!item || typeof item !== "object") return item;
        if (seen.has(item)) { serializationLimited = true; return { unavailable: "circular" }; }
        if (item instanceof Date) return { type: "Date", value: item.toISOString() };
        if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) { serializationLimited = true; return { type: Object.prototype.toString.call(item).slice(8, -1), size: item.size ?? item.byteLength ?? null }; }
        seen.add(item);
        const result = Array.isArray(item) ? item.map(value => convert(value, depth + 1)) : Object.fromEntries(Object.entries(item).map(([name, value]) => [name, convert(value, depth + 1)]));
        seen.delete(item);
        return result;
      };
      return convert(value);
    };
    const entries = await new Promise((resolve, reject) => {
      const rows = [];
      const request = (args.index ? store.index(args.index) : store).openCursor();
      let advanced = false;
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        if (cancelled) { try { transaction.abort(); } catch {} return; }
        const cursor = request.result;
        if (!cursor) { resolve(rows); return; }
        if (!advanced && args.skip > 0) { advanced = true; cursor.advance(args.skip); return; }
        if (rows.length === args.limit) { hasMore = true; resolve(rows); return; }
        try { rows.push({ key: jsonValue(cursor.key), primaryKey: jsonValue(cursor.primaryKey), value: jsonValue(cursor.value) }); }
        catch (error) { reject(error); return; }
        cursor.continue();
      };
    });
    return { entries, skip: args.skip, limit: args.limit, hasMore, truncated: hasMore, ...(serializationLimited ? { serializationLimited: true } : {}) };
  };
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        cancelled = true;
        try { transaction?.abort(); } catch {}
        reject(Object.assign(new Error("IndexedDBの応答がありません（blockedの可能性）"), { code: "TIMEOUT", detail: { pendingMayComplete: args.action === "delete" } }));
      }, 10000);
    });
    return { ok: true, result: await Promise.race([work(), timeout]) };
  } catch (error) {
    return { ok: false, error: { code: error.code || "DEBUGGER_FAILED", message: error.message, detail: error.detail } };
  } finally {
    clearTimeout(timer);
    try { db?.close(); } catch {}
  }
}

async function applicationServiceWorkerFallback(send, args, action) {
  const result = await applicationIsolated(send, applicationServiceWorkerPage, { ...args, action });
  if (action === "list") return applicationList("registrations", result.registrations);
  return result;
}

async function applicationServiceWorkerPage(args) {
  let timer, cancelled = false;
  const work = async () => {
    if (location.origin !== args.expectedOrigin) throw Object.assign(new Error("ページのオリジンが変わりました"), { code: "CANNOT_ACCESS_PAGE" });
    if (!navigator.serviceWorker) throw Object.assign(new Error("Service Worker APIが利用できません"), { code: "UNSUPPORTED" });
    const registrations = await navigator.serviceWorker.getRegistrations();
    if (cancelled) return;
    const own = registrations.filter(registration => new URL(registration.scope).origin === location.origin);
    if (args.action === "list") return { registrations: own.map(registration => {
      const worker = registration.active || registration.waiting || registration.installing;
      return { registrationId: null, scope: registration.scope, scriptURL: worker?.scriptURL ?? null, status: worker?.state ?? null, runningStatus: null };
    }) };
    const registration = own.find(item => item.scope === args.scope);
    if (!registration) throw Object.assign(new Error("Service Workerの登録が見つかりません"), { code: "NO_SUCH_RESOURCE" });
    if (args.action === "unregister") return { unregistered: await registration.unregister() };
    await registration.update();
    return { updated: true };
  };
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        cancelled = true;
        reject(Object.assign(new Error("Service Workerの応答がありません"), { code: "TIMEOUT", detail: { pendingMayComplete: args.action !== "list" } }));
      }, 10000);
    });
    return { ok: true, result: await Promise.race([work(), timeout]) };
  } catch (error) { return { ok: false, error: { code: error.code || "DEBUGGER_FAILED", message: error.message, detail: error.detail } }; }
  finally { clearTimeout(timer); }
}

function applicationStoragePage(args) {
  try {
    if (location.origin !== args.expectedOrigin) return { ok: false, error: { code: "CANNOT_ACCESS_PAGE", message: "ページのオリジンが変わりました" } };
    const storage = args.area === "local" ? localStorage : sessionStorage;
    let result;
    if (args.action === "list") {
      const entries = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key !== null) entries.push({ key, value: storage.getItem(key) });
      }
      result = { entries };
    } else if (args.action === "get") {
      const value = storage.getItem(args.key);
      result = { key: args.key, value, found: value !== null };
    } else if (args.action === "set") { storage.setItem(args.key, args.value); result = { set: true }; }
    else if (args.action === "delete") { storage.removeItem(args.key); result = { deleted: true }; }
    else { storage.clear(); result = { cleared: true }; }
    return { ok: true, result };
  } catch (error) { return { ok: false, error: { code: "CANNOT_ACCESS_PAGE", message: error.message } }; }
}
