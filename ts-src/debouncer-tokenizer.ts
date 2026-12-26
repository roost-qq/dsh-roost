/**
 * 去抖小模型（debouncer-small）的 WordPiece 分词器。
 *
 * 逐行照搬 aurabot V2 `src/core/llm/wordpiece.ts` 的 `buildTokenizer`：
 *   · `clean`：NFD 归一 → 去组合音标 → 小写 → 空白归一 → CJK 逐字两侧加空格
 *     → 标点/符号两侧加空格；字母数字保留。
 *   · `pieces`：整词命中直接返回；否则从最长前缀贪心匹配，后续子词带 `##`；
 *     任一段匹配不到整词退化为 `[UNK]`（注意：不是只把匹配不到的那一段退化为 UNK，
 *     而是整词退化为单个 UNK——与 V2 行为一致）。
 *   · 编码：`[CLS] + tokens + [SEP]`，最多 `maxLen` 个 id（默认 64）；
 *     输入先取**末尾 60 个字符**（`Array.from(text).slice(-60)`，按码点而非
 *     UTF-16 单元计数，与 V2 `completeness.ts` 的 `Array.from(text).slice(-60).join('')`
 *     一致）。
 */

/** 解析 vocab.txt → Map<token, id>（与 V2 buildTokenizer 同一规则：保留首行空 token） */
export function parseVocab(vocabText: string): Map<string, number> {
  const vocab = new Map<string, number>();
  String(vocabText ?? '')
    .split('\n')
    .forEach((line, i) => {
      const token = line.replace(/\r$/, '');
      if (token || i === 0) vocab.set(token, i);
    });
  return vocab;
}

/** 清洗文本（V2 `clean` 原样实现） */
export function cleanForWordPiece(text: string): string {
  let out = '';
  for (const ch of String(text ?? '').normalize('NFD')) {
    if (/[\u0300-\u036f]/.test(ch)) continue;
    const c = ch.toLowerCase();
    if (/\s/.test(c)) out += ' ';
    else if (/[\u4e00-\u9fff]/.test(c)) out += ` ${c} `;
    else if (/[\p{L}\p{N}]/u.test(c)) out += c;
    else out += ` ${c} `;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function piecesOf(token: string, vocab: Map<string, number>, unk: number): number[] {
  if (vocab.has(token)) return [vocab.get(token) as number];
  const out: number[] = [];
  let start = 0;
  while (start < token.length) {
    let end = token.length;
    let hit: number | null = null;
    while (start < end) {
      const piece = (start > 0 ? '##' : '') + token.slice(start, end);
      if (vocab.has(piece)) {
        hit = vocab.get(piece) as number;
        break;
      }
      end -= 1;
    }
    if (hit == null) return [unk];
    out.push(hit);
    start = end;
  }
  return out;
}

/** 逐 token 编码，最多取 maxTokens 个正文 id（不含 [CLS]/[SEP]） */
function encodeBody(
  tokens: string[],
  vocab: Map<string, number>,
  unk: number,
  maxTokens: number,
): number[] {
  const ids: number[] = [];
  for (const token of tokens) {
    if (!token) continue;
    for (const id of piecesOf(token, vocab, unk)) {
      if (ids.length >= maxTokens) return ids;
      ids.push(id);
    }
  }
  return ids;
}

/**
 * 把文本编码成 WordPiece id 序列。
 *
 * @param text 原文；内部按码点取末尾 60 字符（V2 completeness.ts 的规则）
 * @param vocab parseVocab 产出的词表
 * @param maxLen 最大 id 数（含 [CLS]/[SEP]），默认 64（V2 completeness.ts 传 64）
 */
export function wordPieceTokenize(
  text: string,
  vocab: Map<string, number>,
  maxLen = 64,
): number[] {
  const table = vocab instanceof Map ? vocab : new Map<string, number>();
  const cls = table.get('[CLS]') ?? 101;
  const sep = table.get('[SEP]') ?? 102;
  const unk = table.get('[UNK]') ?? 100;

  const limitRaw = Number(maxLen);
  const limit = Number.isFinite(limitRaw) && limitRaw >= 2 ? Math.floor(limitRaw) : 64;

  const tail = Array.from(String(text ?? '')).slice(-60).join('');
  const tokens = cleanForWordPiece(tail).split(' ');
  const body = encodeBody(tokens, table, unk, limit - 2);
  return [cls, ...body, sep];
}
