const UNINSTALL_WAIT_MS = 60000;
const targetId = new URLSearchParams(location.search).get("id") || "";
let started = false;

function setState(value) {
  document.documentElement.dataset.state = value;
}

async function closeSelf() {
  try {
    const tab = await chrome.tabs.getCurrent();
    await chrome.tabs.remove(tab.id);
  } catch {
    window.close();
  }
}

if (/^[a-p]{32}$/.test(targetId)) {
  document.getElementById("uninstall").addEventListener("click", async (event) => {
    // management.uninstallはユーザー操作の中でしか通らない。スクリプトのclick()では呼ばない。
    if (!event.isTrusted || started) return;
    started = true;
    setState("called");
    const timer = setTimeout(closeSelf, UNINSTALL_WAIT_MS);
    try {
      await chrome.management.uninstall(targetId, { showConfirmDialog: true });
      setState("done");
    } catch (error) {
      setState(`failed:${String(error?.message || error)}`);
    }
    clearTimeout(timer);
    await closeSelf();
  });
}
