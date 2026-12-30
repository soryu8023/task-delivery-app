import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

/**
 * 同步 SHA-256（纯 JS，@noble/hashes），用于种子与集合指纹。
 * 在手机通过局域网 HTTP 访问、crypto.subtle 不可用时仍可工作。
 */
export function sha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === 'string' ? utf8ToBytes(input) : input;
  return bytesToHex(sha256(bytes));
}

/**
 * 内容指纹：优先浏览器 Web Crypto，非安全上下文/不支持时回退到随包纯 JS 实现。
 * 两种实现输出一致（有单测）。
 */
export async function contentHash(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? utf8ToBytes(input) : input;
  const subtle = typeof crypto !== 'undefined' ? crypto.subtle : undefined;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      const digest = await subtle.digest('SHA-256', buf);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      return sha256Hex(bytes);
    }
  }
  return sha256Hex(bytes);
}

export function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    let out = url.toString();
    if (out.endsWith('/')) out = out.slice(0, -1);
    return out;
  } catch {
    return null;
  }
}

export function hashLink(raw: string): string {
  return sha256Hex(normalizeUrl(raw) ?? raw.trim());
}

export function hashText(raw: string): string {
  return sha256Hex(raw.trim());
}
