export interface LanguageFileStyle {
  indent: number;
  trailingNewline: boolean;
}

/** 检测原文件缩进（默认 4 空格）与末尾换行。 */
export function detectFileStyle(text: string): LanguageFileStyle {
  const match = /\n([ \t]+)"/.exec(text);
  let indent = 4;
  if (match) {
    const prefix = match[1] ?? '';
    indent = prefix.includes('\t') ? 1 : prefix.length;
  }
  return { indent, trailingNewline: text.endsWith('\n') };
}

export function serializeLanguageFile(
  entries: Record<string, string>,
  style: LanguageFileStyle,
): string {
  const body = JSON.stringify(entries, null, style.indent);
  return style.trailingNewline ? `${body}\n` : body;
}

function prefixOf(key: string): string {
  const index = key.indexOf('.');
  return index === -1 ? key : key.slice(0, index);
}

/**
 * 合并一层：已有键原位改值；新键插到“最后一个同顶层前缀键”之后；找不到就追加。
 * 不删除任何键（历史兼容键必须保留）。
 */
export function mergeLayer(
  current: Record<string, string>,
  updates: ReadonlyMap<string, string>,
  newKeyMode: 'after-prefix' | 'append' = 'after-prefix',
): { merged: Record<string, string>; newKeys: string[]; changedKeys: string[] } {
  const merged: Record<string, string> = { ...current };
  const changedKeys: string[] = [];
  for (const [key, value] of updates) {
    if (!(key in merged)) continue;
    if (merged[key] !== value) changedKeys.push(key);
    merged[key] = value;
  }

  const newKeys = [...updates.keys()]
    .filter((key) => !(key in current))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (newKeyMode === 'append') {
    for (const newKey of newKeys) merged[newKey] = updates.get(newKey) ?? '';
    return { merged, newKeys, changedKeys };
  }

  for (const newKey of newKeys) {
    const prefix = prefixOf(newKey);
    const keys = Object.keys(merged);
    let insertAt = -1;
    for (let index = keys.length - 1; index >= 0; index -= 1) {
      if (prefixOf(keys[index] ?? '') === prefix) {
        insertAt = index + 1;
        break;
      }
    }
    if (insertAt === -1) {
      merged[newKey] = updates.get(newKey) ?? '';
      continue;
    }
    const rebuilt: Record<string, string> = {};
    keys.forEach((key, index) => {
      if (index === insertAt) rebuilt[newKey] = updates.get(newKey) ?? '';
      rebuilt[key] = merged[key] ?? '';
    });
    if (insertAt >= keys.length) rebuilt[newKey] = updates.get(newKey) ?? '';
    Object.keys(merged).forEach((key) => delete merged[key]);
    Object.assign(merged, rebuilt);
  }

  return { merged, newKeys, changedKeys };
}
