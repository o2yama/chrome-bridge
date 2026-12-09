ObjC.import('ApplicationServices');
ObjC.import('AppKit');
ObjC.import('Foundation');

const MAX_DEPTH = 40;
const TEXT_LIMIT = 120;
const ANCESTOR_LIMIT = 3;
const ELEMENT_ATTRIBUTES = ['AXRole', 'AXSubrole', 'AXTitle', 'AXDescription', 'AXValue', 'AXEnabled', 'AXFocused', 'AXChildren', 'AXTitleUIElement', 'AXDOMIdentifier', 'AXIdentifier'];

function fail(code, message, detail) {
  const error = new Error(message);
  error.bridge = { code, message, detail: detail || {} };
  throw error;
}

function readInput() {
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  return JSON.parse($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js);
}

function copyAttribute(element, name) {
  const ref = Ref();
  const error = $.AXUIElementCopyAttributeValue(element, $(name), ref);
  return { error, value: error === 0 ? ObjC.castRefToObject(ref[0]) : null };
}

function isKind(object, type) {
  try { return Boolean(object) && object.isKindOfClass(type); } catch (_) { return false; }
}

function plain(object) {
  if (isKind(object, $.NSString)) return object.js;
  if (isKind(object, $.NSNumber)) return ObjC.unwrap(object);
  return null;
}

function text(object) {
  const value = plain(object);
  return value === null || value === undefined ? '' : String(value);
}

function isElement(object) {
  try { return Boolean(object) && $.CFGetTypeID(object) === $.AXUIElementGetTypeID(); } catch (_) { return false; }
}

function readElement(element) {
  const ref = Ref();
  const error = $.AXUIElementCopyMultipleAttributeValues(element, $(ELEMENT_ATTRIBUTES), 0, ref);
  const values = error === 0 ? ObjC.castRefToObject(ref[0]) : null;
  const at = (index) => (values && values.count > index ? values.objectAtIndex(index) : null);
  const children = at(7);
  return {
    role: text(at(0)),
    subrole: text(at(1)),
    title: text(at(2)),
    description: text(at(3)),
    rawValue: plain(at(4)),
    enabled: Boolean(plain(at(5))),
    focused: Boolean(plain(at(6))),
    children: isKind(children, $.NSArray) ? children : null,
    titleElement: at(8),
    id: text(at(9)) || text(at(10)),
  };
}

function elementName(info) {
  let name = info.title || info.description;
  if (!name && isElement(info.titleElement)) {
    name = text(copyAttribute(info.titleElement, 'AXValue').value) || text(copyAttribute(info.titleElement, 'AXTitle').value);
  }
  return name.slice(0, TEXT_LIMIT);
}

function elementValue(info) {
  if (info.role === 'AXSecureTextField' || info.subrole === 'AXSecureTextField') return null;
  if (info.rawValue === null || info.rawValue === undefined) return null;
  return String(info.rawValue).slice(0, TEXT_LIMIT);
}

// 道筋と役割が同じまま中身が入れ替わった要素を押さないための照合値。
// 同じ名前とidのボタンが項目ごとに並ぶページでも区別できるよう、近い祖先の名前とidも混ぜる。
function checksum(name, id, ancestors) {
  const source = [name, id].concat(ancestors).join('\u0000');
  let hash = 0x811c9dc5;
  for (let index = 0; index < source.length; index += 1) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 0x01000193) >>> 0;
  }
  return ((hash ^ (hash >>> 16)) & 0xffff).toString(16).padStart(4, '0');
}

function withAncestor(ancestors, name, id) {
  return name || id ? [`${name}\u0000${id}`].concat(ancestors).slice(0, ANCESTOR_LIMIT) : ancestors;
}

function actionNames(element) {
  const ref = Ref();
  if ($.AXUIElementCopyActionNames(element, ref) !== 0) return [];
  return ObjC.deepUnwrap(ObjC.castRefToObject(ref[0])) || [];
}

function permissionError() {
  fail('OS_PERMISSION', 'アクセシビリティの許可がありません', {
    hint: 'システム設定 > プライバシーとセキュリティ > アクセシビリティ で、cb を実行している端末アプリを許可してください',
  });
}

function listWindows(pid) {
  if (!$.AXIsProcessTrusted()) permissionError();
  const app = $.AXUIElementCreateApplication(pid);
  const windows = copyAttribute(app, 'AXWindows');
  if (windows.error === -25211) permissionError();
  if (windows.error !== 0) fail('OS_FAILED', 'ブラウザのウィンドウを取得できません', { cause: `AXWindows: AXError ${windows.error}` });
  const entries = [];
  const add = (element, info) => {
    entries.push({
      element,
      summary: {
        index: entries.length,
        title: info.title,
        role: info.role,
        subrole: info.subrole,
        minimized: Boolean(plain(copyAttribute(element, 'AXMinimized').value)),
        focused: Boolean(plain(copyAttribute(element, 'AXMain').value)),
      },
    });
  };
  for (let index = 0; index < windows.value.count; index += 1) {
    const element = windows.value.objectAtIndex(index);
    const info = readElement(element);
    add(element, info);
    // シートは親ウィンドウの子として出るので、選べるように1件として並べる。
    for (let child = 0; info.children && child < info.children.count; child += 1) {
      const sheet = info.children.objectAtIndex(child);
      const sheetInfo = readElement(sheet);
      if (sheetInfo.role === 'AXSheet') add(sheet, sheetInfo);
    }
  }
  return entries;
}

function selectWindow(input) {
  const entries = listWindows(input.pid);
  if (!Number.isInteger(input.window) || input.window < 0 || input.window >= entries.length) {
    fail('BAD_ARGS', 'windowの番号が範囲外です', { window: input.window, total: entries.length });
  }
  return entries[input.window];
}

function tree(input) {
  const entry = selectWindow(input);
  const area = input.area || 'all';
  const role = input.role || '';
  const name = String(input.name || '').toLowerCase();
  const id = String(input.id || '');
  const max = input.max || 300;
  const elements = [];
  let total = 0;
  const walk = (element, path, inWeb, ancestors) => {
    const info = readElement(element);
    const web = inWeb || info.role === 'AXWebArea';
    if (path.length) {
      const elementArea = web ? 'web' : 'native';
      const label = (area === 'all' || area === elementArea) && (!role || role === info.role) && (!id || id === info.id) ? elementName(info) : null;
      if (label !== null && (!name || label.toLowerCase().includes(name))) {
        total += 1;
        if (elements.length < max) {
          elements.push({
            ref: `${path.join('.')}:${info.role}:${checksum(label, info.id, ancestors)}`,
            role: info.role,
            subrole: info.subrole,
            id: info.id,
            name: label,
            value: elementValue(info),
            enabled: info.enabled,
            focused: info.focused,
            actions: actionNames(element),
            area: elementArea,
            depth: path.length,
          });
        }
      }
    }
    if (!info.children || path.length >= MAX_DEPTH || !info.children.count) return;
    const inner = withAncestor(ancestors, elementName(info), info.id);
    for (let index = 0; index < info.children.count; index += 1) {
      walk(info.children.objectAtIndex(index), path.concat(index), web, inner);
    }
  };
  walk(entry.element, [], false, []);
  return {
    window: { index: entry.summary.index, title: entry.summary.title },
    elements,
    total,
    truncated: total > elements.length,
  };
}

function resolve(input) {
  const stale = () => fail('STALE_REF', 'refの要素が見つかりません。treeを取り直してください', { ref: input.ref });
  const match = /^(\d+(?:\.\d+)*):([^:]+):([0-9a-f]{4})$/.exec(String(input.ref));
  if (!match) fail('BAD_ARGS', 'refが不正です', { ref: input.ref });
  let element = selectWindow(input).element;
  let info = readElement(element);
  let ancestors = [];
  for (const part of match[1].split('.')) {
    const index = Number(part);
    if (!info.children || index >= info.children.count) stale();
    ancestors = withAncestor(ancestors, elementName(info), info.id);
    element = info.children.objectAtIndex(index);
    info = readElement(element);
  }
  const name = elementName(info);
  if (info.role !== match[2] || checksum(name, info.id, ancestors) !== match[3]) stale();
  return { element, summary: { ref: input.ref, role: info.role, name } };
}

function setEnhanced(app, enabled) {
  // Chromeは設定が反映されても -25208 を返すので、戻り値では成否を判断しない。
  $.AXUIElementSetAttributeValue(app, $('AXEnhancedUserInterface'), ObjC.wrap(enabled));
}

// Chromeは通常、ページ内のボタンにAXPressを出さず、実行しても何も起きない。
// AXEnhancedUserInterfaceを立てると約1秒で出るので、押す間だけ立てて元に戻す。
function waitForPress(input) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    delay(0.2);
    const again = resolve(input);
    if (actionNames(again.element).includes('AXPress')) return again;
  }
  return null;
}

function press(input) {
  let target = resolve(input);
  const app = $.AXUIElementCreateApplication(input.pid);
  let enhanced = false;
  try {
    if (!actionNames(target.element).includes('AXPress')) {
      if (!plain(copyAttribute(app, 'AXEnhancedUserInterface').value)) {
        enhanced = true;
        setEnhanced(app, true);
        target = waitForPress(input);
      } else target = null;
      if (!target) fail('BAD_ARGS', 'この要素は押せません', { ref: input.ref });
    }
    const error = $.AXUIElementPerformAction(target.element, $('AXPress'));
    if (error !== 0) fail('OS_FAILED', '要素を押せません', { cause: `AXPress: AXError ${error}`, ref: input.ref });
    return { pressed: target.summary, foregroundChanged: false };
  } finally {
    if (enhanced) {
      // 押した結果がページへ届く前に戻すと取りこぼすことがあるので、少し待つ。
      delay(0.3);
      setEnhanced(app, false);
    }
  }
}

function isSettable(element, name) {
  const settable = Ref();
  return $.AXUIElementIsAttributeSettable(element, $(name), settable) === 0 && Boolean(settable[0]);
}

// 一覧の行にはAXPressがなく、自分のAXSelectedか、親が持つ選択中の一覧でしか選べない。
function select(input) {
  const target = resolve(input);
  const parent = copyAttribute(target.element, 'AXParent').value;
  const ways = [[target.element, 'AXSelected', ObjC.wrap(true)]];
  if (isElement(parent)) {
    const only = $.NSArray.arrayWithObject(target.element);
    ways.push([parent, 'AXSelectedChildren', only], [parent, 'AXSelectedRows', only]);
  }
  const causes = [];
  for (const [element, name, value] of ways) {
    if (!isSettable(element, name)) continue;
    const error = $.AXUIElementSetAttributeValue(element, $(name), value);
    if (error === 0) return { selected: target.summary, foregroundChanged: false };
    causes.push(`${name}: AXError ${error}`);
  }
  if (!causes.length) fail('BAD_ARGS', 'この要素は選択できません', { ref: input.ref, role: target.summary.role });
  return fail('OS_FAILED', '要素を選択できません', { cause: causes.join(', '), ref: input.ref });
}

function setValue(input) {
  if (typeof input.text !== 'string') fail('BAD_ARGS', 'textが不正です');
  const target = resolve(input);
  if (!isSettable(target.element, 'AXValue')) fail('BAD_ARGS', 'この要素には値を設定できません', { ref: input.ref, role: target.summary.role });
  const error = $.AXUIElementSetAttributeValue(target.element, $('AXValue'), $(input.text));
  if (error !== 0) fail('OS_FAILED', '値を設定できません', { cause: `AXValue: AXError ${error}`, ref: input.ref });
  return { set: target.summary };
}

function frontPid() {
  // 実行ループを回さないと、NSWorkspaceは起動時の最前面を返し続ける。
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  return app.isNil() ? 0 : app.processIdentifier;
}

// macOSの確認ダイアログは、ブラウザが最前面でなくなると閉じてキャンセルになる。
// 元のアプリへ戻すと承認できなくなるので、戻さずに、ブラウザが最前面に残ったかだけを返す。
function foreground(input) {
  if (input.action === 'get') return { token: frontPid() };
  if (input.action !== 'restore' || !Number.isInteger(input.token)) fail('BAD_ARGS', 'actionかtokenが不正です');
  if (input.token === input.pid) return { foregroundChanged: false };
  const limit = Date.now() + 1000;
  while (Date.now() < limit) {
    if (frontPid() === input.pid) return { foregroundChanged: true };
  }
  return { foregroundChanged: false };
}

function handle(input) {
  if (!Number.isInteger(input.pid) || input.pid <= 0) fail('BAD_ARGS', 'pidが不正です');
  if (input.op === 'windows') {
    const windows = listWindows(input.pid).map((entry) => entry.summary);
    return { windows, total: windows.length };
  }
  if (input.op === 'tree') return tree(input);
  if (input.op === 'press') return press(input);
  if (input.op === 'select') return select(input);
  if (input.op === 'setValue') return setValue(input);
  if (input.op === 'foreground') return foreground(input);
  return fail('BAD_ARGS', 'opが不正です');
}

function run() {
  try {
    return JSON.stringify({ ok: true, result: handle(readInput()) });
  } catch (error) {
    return JSON.stringify({
      ok: false,
      error: error.bridge || { code: 'OS_FAILED', message: 'OSドライバが失敗しました', detail: { cause: String(error) } },
    });
  }
}
