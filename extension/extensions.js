function extensionSummary(info) {
  return {
    id: info.id,
    name: info.name || "",
    version: info.version || "",
    type: info.type || "",
    enabled: Boolean(info.enabled),
    installType: info.installType || "",
    mayDisable: Boolean(info.mayDisable),
    disabledReason: info.enabled ? null : info.disabledReason || null,
    optionsUrl: info.optionsUrl || "",
    isSelf: info.id === chrome.runtime.id,
  };
}

function requireExtensionId(args) {
  if (typeof args.id !== "string" || !/^[a-p]{32}$/.test(args.id)) badArgs("idが不正です");
  return args.id;
}

async function findExtension(id) {
  const info = (await chrome.management.getAll()).find((item) => item.id === id);
  if (!info) throw new BridgeError("NO_SUCH_EXTENSION", "指定された拡張機能がありません", { id });
  return info;
}

async function setExtensionEnabled(args, enabled) {
  const id = requireExtensionId(args);
  if (args.userInstructed !== true) {
    throw new BridgeError("INPUT_BLOCKED", "拡張機能の有効・無効の切り替えにはユーザーの明示的な指示が必要です", { id });
  }
  if (id === chrome.runtime.id) badArgs("chrome-bridge自身は切り替えられません", { id });
  const info = await findExtension(id);
  if (!enabled && !info.mayDisable) {
    throw new BridgeError("EXTENSION_LOCKED", "この拡張機能は無効化できません", { id, installType: info.installType || "" });
  }
  try {
    await chrome.management.setEnabled(id, enabled);
  } catch (error) {
    throw new BridgeError("EXTENSION_LOCKED", "拡張機能の状態を変更できません", { id, cause: String(error?.message || error) });
  }
  return { id, enabled: Boolean((await findExtension(id)).enabled) };
}

function extensionPagePath(value) {
  if (typeof value !== "string") badArgs("pathが不正です");
  const path = value.replace(/^\/+/, "");
  if (!path || /\.\.|%2e|\\|\/\/|^[a-z][a-z0-9+.-]*:/i.test(path)) badArgs("pathが不正です");
  return path;
}

async function openExtensionPage(args) {
  const id = requireExtensionId(args);
  requireBooleanIfPresent(args, "front");
  requireBooleanIfPresent(args, "window");
  if (args.window === true && args.front === true) badArgs("windowはfrontと併用できません");
  if (!["details", "options", "path"].includes(args.page)) badArgs("pageが不正です");
  const path = args.page === "path" ? extensionPagePath(args.path) : "";
  const info = await findExtension(id);
  let url;
  if (args.page === "details") url = `chrome://extensions/?id=${id}`;
  else if (args.page === "path") url = `chrome-extension://${id}/${path}`;
  else {
    url = info.optionsUrl || "";
    if (!url) throw new BridgeError("NO_SUCH_RESOURCE", "この拡張機能には設定ページがありません", { id });
  }
  return args.window === true ? createOwnedWindow(url) : createOwnedTab(url, args.front === true);
}

// chrome://extensions の「削除」はアクセシビリティのactionでは動かないので、
// 自分のページのボタンをCDPの実入力で押し、その中で management.uninstall を呼ばせる。
const UNINSTALL_CLICK_WAIT_MS = 5000;
const UNINSTALL_SETTLE_MS = 300;

function uninstallFailed(id, cause) {
  return new BridgeError("DEBUGGER_FAILED", "削除の確認を開けませんでした", { id, cause });
}

async function clickUninstallButton(tabId, id) {
  return withDebugger(tabId, async (send) => {
    const read = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.value;
    const point = await read(`(() => {
      const rect = document.getElementById("uninstall").getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw uninstallFailed(id, "button not found");
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
    const state = () => read("document.documentElement.dataset.state || ''");
    const deadline = Date.now() + UNINSTALL_CLICK_WAIT_MS;
    let current = await state();
    while (!current && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      current = await state();
    }
    if (!current) throw uninstallFailed(id, "click did not reach the page");
    // ユーザー操作と認められなかった呼び出しは、ダイアログを出さずにすぐ失敗する。
    await new Promise((resolve) => setTimeout(resolve, UNINSTALL_SETTLE_MS));
    current = await state();
    if (current !== "called") throw uninstallFailed(id, String(current || "page closed").replace(/^failed:/, ""));
  }, { input: true });
}

async function uninstallExtension(args) {
  const id = requireExtensionId(args);
  if (args.userInstructed !== true) {
    throw new BridgeError("INPUT_BLOCKED", "拡張機能の削除にはユーザーの明示的な指示が必要です", { id });
  }
  if (id === chrome.runtime.id) badArgs("chrome-bridge自身は削除できません", { id });
  const info = await findExtension(id);
  if (!info.mayDisable) {
    throw new BridgeError("EXTENSION_LOCKED", "この拡張機能は削除できません", { id, installType: info.installType || "" });
  }
  const opened = await createOwnedWindow(`chrome-extension://${chrome.runtime.id}/uninstall.html?id=${id}`);
  try {
    await clickUninstallButton(opened.tabId, id);
  } catch (error) {
    await chrome.tabs.remove(opened.tabId).catch(() => {});
    throw error?.code === "DEBUGGER_FAILED" ? error : uninstallFailed(id, String(error?.message || error));
  }
  return { id, name: info.name || "", tabId: opened.tabId, windowId: opened.windowId, pending: true };
}

async function extensions(args) {
  const action = args.action === undefined ? "list" : args.action;
  if (action === "list") {
    const list = (await chrome.management.getAll()).map(extensionSummary);
    list.sort((a, b) => a.name.localeCompare(b.name));
    return { extensions: list, total: list.length };
  }
  if (action === "get") {
    const info = await findExtension(requireExtensionId(args));
    return {
      ...extensionSummary(info),
      description: info.description || "",
      homepageUrl: info.homepageUrl || "",
      permissions: info.permissions || [],
      hostPermissions: info.hostPermissions || [],
    };
  }
  if (action === "enable" || action === "disable") return setExtensionEnabled(args, action === "enable");
  if (action === "open") return openExtensionPage(args);
  if (action === "uninstall") return uninstallExtension(args);
  badArgs("actionが不正です");
}
