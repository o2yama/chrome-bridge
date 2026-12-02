const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

async function writeExport(call, command, args, outputPath) {
  const target = path.resolve(outputPath);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.part`);
  let descriptor;
  let transfer;
  let committed = false;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    transfer = await call(command, args);
    if (typeof transfer.transferId !== 'string' || !Number.isSafeInteger(transfer.totalChars) || transfer.totalChars < 0) throw new Error('exportの応答が不正です');
    let offset = 0;
    let trailing = '';
    for (;;) {
      const response = await call('exportRead', { tabId: args.tabId, transferId: transfer.transferId, offset });
      if (typeof response.chunk !== 'string' || response.nextOffset !== offset + response.chunk.length || response.nextOffset > transfer.totalChars || (response.nextOffset === offset && !response.done)) throw new Error('exportのチャンクが不正です');
      let chunk = trailing + response.chunk;
      trailing = '';
      // UTF-16のチャンク境界がサロゲートペアを分断してもUTF-8を壊さない。
      if (!response.done && /[\uD800-\uDBFF]$/.test(chunk)) {
        trailing = chunk.slice(-1);
        chunk = chunk.slice(0, -1);
      }
      fs.writeSync(descriptor, chunk, null, 'utf8');
      offset = response.nextOffset;
      if (response.done) {
        if (offset !== transfer.totalChars) throw new Error('exportが途中で終了しました');
        break;
      }
    }
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, target);
    committed = true;
    return { path: target, size: fs.statSync(target).size };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (!committed && fs.existsSync(temporary)) fs.unlinkSync(temporary);
    if (transfer?.transferId) await call('exportRelease', { tabId: args.tabId, transferId: transfer.transferId }).catch(() => {});
  }
}

module.exports = { writeExport };
