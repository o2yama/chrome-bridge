function requireBookmarkId(value, name = "id") {
  if (typeof value !== "string" || !/^\d+$/.test(value)) badArgs(`${name}が不正です`);
  return value;
}

function requireBookmarkInteger(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) badArgs(`${name}が不正です`);
  return value;
}

function bookmarkApiError(error, message = "ブックマークを変更できません") {
  if (error instanceof BridgeError) return error;
  return new BridgeError("BOOKMARK_LOCKED", message, { cause: String(error?.message || error) });
}

function missingBookmark(error) {
  return /can't find bookmark|bookmark[^\n]*(?:not found|does not exist)|no bookmark/i.test(String(error?.message || error));
}

async function bookmarkCall(operation, message) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw bookmarkApiError(error, message);
  }
}

async function findBookmark(id) {
  let items;
  try {
    items = await chrome.bookmarks.get(id);
  } catch (error) {
    if (missingBookmark(error)) throw new BridgeError("NO_SUCH_BOOKMARK", "指定されたブックマークがありません", { id });
    throw bookmarkApiError(error, "ブックマークを取得できません");
  }
  const item = items?.[0];
  if (!item) throw new BridgeError("NO_SUCH_BOOKMARK", "指定されたブックマークがありません", { id });
  return item;
}

async function bookmarkChildren(node) {
  if (node.url !== undefined) return null;
  if (Array.isArray(node.children)) return node.children;
  return bookmarkCall(() => chrome.bookmarks.getChildren(node.id), "ブックマークを取得できません");
}

async function bookmarkNode(node) {
  const children = await bookmarkChildren(node);
  return {
    id: String(node.id),
    parentId: node.parentId === undefined ? null : String(node.parentId),
    index: Number.isInteger(node.index) ? node.index : null,
    title: typeof node.title === "string" ? node.title : "",
    url: node.url === undefined ? null : node.url,
    dateAdded: Number.isFinite(node.dateAdded) ? node.dateAdded : null,
    childCount: children === null ? null : children.length,
    locked: String(node.id) === "0" || String(node.parentId) === "0" || Boolean(node.unmodifiable),
  };
}

async function bookmarkFolder(id, name) {
  const node = await findBookmark(requireBookmarkId(id, name));
  if (node.url !== undefined) badArgs(`${name}はフォルダを指定してください`, { [name]: id });
  return node;
}

function requireBookmarkText(value, name, max) {
  if (typeof value !== "string" || value.length > max) badArgs(`${name}が不正です`);
  return value;
}

function requireBookmarkUrl(value) {
  const url = requireBookmarkText(value, "url", 2000);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    badArgs("urlが不正です");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) badArgs("urlはhttpまたはhttpsで指定してください");
  return url;
}

function requireMutationGuard(args, action) {
  if (args.userInstructed !== true) {
    throw new BridgeError("INPUT_BLOCKED", `ブックマークの${action}にはユーザーの明示的な指示が必要です`);
  }
}

function ensureBookmarkUnlocked(node) {
  if (String(node.id) === "0" || String(node.parentId) === "0" || node.unmodifiable) {
    throw new BridgeError("BOOKMARK_LOCKED", "このブックマークは変更できません", { id: String(node.id) });
  }
}

async function bookmarkTree(args) {
  const folderId = args.folder === undefined ? "0" : requireBookmarkId(args.folder, "folder");
  const depth = args.depth === undefined ? 2 : requireBookmarkInteger(args.depth, "depth", 1, 10);
  await bookmarkFolder(folderId, "folder");
  let trees;
  try {
    trees = await chrome.bookmarks.getSubTree(folderId);
  } catch (error) {
    if (missingBookmark(error)) throw new BridgeError("NO_SUCH_BOOKMARK", "指定されたブックマークがありません", { id: folderId });
    throw bookmarkApiError(error, "ブックマークを取得できません");
  }
  const root = trees?.[0];
  if (!root) throw new BridgeError("NO_SUCH_BOOKMARK", "指定されたブックマークがありません", { id: folderId });
  const found = [];
  const visit = (children, level) => {
    if (level > depth) return;
    for (const child of children || []) {
      found.push(child);
      if (child.url === undefined) visit(child.children, level + 1);
    }
  };
  visit(root.children, 1);
  const limited = found.slice(0, 2000);
  return {
    root: await bookmarkNode(root),
    nodes: await Promise.all(limited.map(bookmarkNode)),
    total: found.length,
    truncated: found.length > limited.length,
  };
}

async function bookmarkSearch(args) {
  if (typeof args.query !== "string" || !args.query.trim()) badArgs("queryが不正です");
  const limit = args.limit === undefined ? 50 : requireBookmarkInteger(args.limit, "limit", 1, 500);
  const found = await bookmarkCall(() => chrome.bookmarks.search(args.query), "ブックマークを取得できません");
  const limited = found.slice(0, limit);
  return {
    nodes: await Promise.all(limited.map(bookmarkNode)),
    total: found.length,
    truncated: found.length > limited.length,
  };
}

async function bookmarkGet(args) {
  const node = await findBookmark(requireBookmarkId(args.id));
  const names = [];
  let parentId = node.parentId;
  while (parentId !== undefined && parentId !== null && String(parentId) !== "0") {
    const parent = await findBookmark(String(parentId));
    names.push(parent.title || "");
    parentId = parent.parentId;
  }
  names.reverse();
  return { ...(await bookmarkNode(node)), path: names };
}

async function bookmarkParent(value, name = "parent") {
  const parent = await bookmarkFolder(value, name);
  if (String(parent.id) === "0") throw new BridgeError("BOOKMARK_LOCKED", "ルート直下には追加・移動できません", { id: "0" });
  return parent;
}

async function bookmarkAdd(args) {
  const title = requireBookmarkText(args.title, "title", 1000);
  const create = { title };
  if (args.parent !== undefined) create.parentId = String((await bookmarkParent(args.parent)).id);
  if (args.url !== undefined) create.url = requireBookmarkUrl(args.url);
  if (args.index !== undefined) create.index = requireBookmarkInteger(args.index, "index", 0);
  const created = await bookmarkCall(() => chrome.bookmarks.create(create));
  return bookmarkNode(created);
}

async function bookmarkUpdate(args) {
  requireMutationGuard(args, "変更");
  const node = await findBookmark(requireBookmarkId(args.id));
  ensureBookmarkUnlocked(node);
  if (args.title === undefined && args.url === undefined) badArgs("titleまたはurlが必要です");
  const changes = {};
  if (args.title !== undefined) changes.title = requireBookmarkText(args.title, "title", 1000);
  if (args.url !== undefined) {
    if (node.url === undefined) badArgs("フォルダにurlは指定できません");
    changes.url = requireBookmarkUrl(args.url);
  }
  const before = await bookmarkNode(node);
  const updated = await bookmarkCall(() => chrome.bookmarks.update(node.id, changes));
  return { before, after: await bookmarkNode(updated) };
}

async function bookmarkMove(args) {
  requireMutationGuard(args, "移動");
  const node = await findBookmark(requireBookmarkId(args.id));
  ensureBookmarkUnlocked(node);
  if (args.parent === undefined && args.index === undefined) badArgs("parentまたはindexが必要です");
  const destination = {};
  let parent;
  if (args.parent !== undefined) {
    parent = await bookmarkParent(args.parent);
    destination.parentId = String(parent.id);
  }
  if (args.index !== undefined) destination.index = requireBookmarkInteger(args.index, "index", 0);
  if (node.url === undefined && parent) {
    let ancestor = parent;
    while (ancestor) {
      if (String(ancestor.id) === String(node.id)) badArgs("フォルダを自分自身または配下へ移動できません");
      if (ancestor.parentId === undefined || ancestor.parentId === null) break;
      ancestor = await findBookmark(String(ancestor.parentId));
    }
  }
  const before = await bookmarkNode(node);
  const moved = await bookmarkCall(() => chrome.bookmarks.move(node.id, destination));
  return { before, after: await bookmarkNode(moved) };
}

function subtreeCount(node) {
  return 1 + (node.children || []).reduce((total, child) => total + subtreeCount(child), 0);
}

async function bookmarkRemove(args) {
  requireMutationGuard(args, "削除");
  requireBooleanIfPresent(args, "recursive");
  const node = await findBookmark(requireBookmarkId(args.id));
  ensureBookmarkUnlocked(node);
  let removedCount = 1;
  if (node.url === undefined) {
    const trees = await bookmarkCall(() => chrome.bookmarks.getSubTree(node.id));
    const tree = trees?.[0] || node;
    const childCount = (tree.children || []).length;
    if (childCount && args.recursive !== true) badArgs("中身のあるフォルダの削除にはrecursiveが必要です", { childCount });
    removedCount = subtreeCount(tree);
  }
  const removed = await bookmarkNode(node);
  await bookmarkCall(() => node.url === undefined && args.recursive === true
    ? chrome.bookmarks.removeTree(node.id)
    : chrome.bookmarks.remove(node.id));
  return { removed, removedCount };
}

async function bookmarks(args) {
  const action = args.action === undefined ? "tree" : args.action;
  if (action === "tree") return bookmarkTree(args);
  if (action === "search") return bookmarkSearch(args);
  if (action === "get") return bookmarkGet(args);
  if (action === "add") return bookmarkAdd(args);
  if (action === "update") return bookmarkUpdate(args);
  if (action === "move") return bookmarkMove(args);
  if (action === "remove") return bookmarkRemove(args);
  badArgs("actionが不正です");
}
