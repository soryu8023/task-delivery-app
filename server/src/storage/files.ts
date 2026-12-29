import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export interface StoredFile {
  sha256: string;
  storageKey: string;
  path: string;
  size: number;
}

const ALLOWED: Record<string, string[]> = {
  pdf: ['application/pdf'],
  doc: ['application/msword', 'application/octet-stream'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip', 'application/octet-stream'],
  xls: ['application/vnd.ms-excel', 'application/octet-stream'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip', 'application/octet-stream'],
  ppt: ['application/vnd.ms-powerpoint', 'application/octet-stream'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/zip', 'application/octet-stream'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  webp: ['image/webp'],
  txt: ['text/plain', 'application/octet-stream'],
  md: ['text/markdown', 'text/plain', 'application/octet-stream'],
  zip: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'],
};

export function extensionOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

export function assertAllowedFile(name: string, mime: string): string {
  const ext = extensionOf(name);
  if (!ALLOWED[ext]) throw new Error(`UNSUPPORTED_MEDIA_TYPE:不支持的文件类型 .${ext || '(无扩展名)'}`);
  if (mime && !ALLOWED[ext].includes(mime) && !mime.startsWith('image/')) {
    // 浏览器对 office 文件 MIME 不稳定，允许 octet-stream；其他不匹配拒绝
    if (mime !== 'application/octet-stream') {
      throw new Error(`UNSUPPORTED_MEDIA_TYPE:文件 MIME 与扩展名不匹配`);
    }
  }
  return ext;
}

/** 魔数校验：至少覆盖常见二进制类型；文本类不校验。 */
export function magicMatches(buffer: Buffer, ext: string): boolean {
  const hex = buffer.subarray(0, 8).toString('hex');
  if (['png'].includes(ext)) return hex.startsWith('89504e47');
  if (['jpg', 'jpeg'].includes(ext)) return hex.startsWith('ffd8ff');
  if (ext === 'webp') return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (ext === 'pdf') return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  if (ext === 'zip' || ['docx', 'xlsx', 'pptx'].includes(ext)) return hex.startsWith('504b0304');
  if (['doc', 'xls', 'ppt'].includes(ext)) return hex.startsWith('d0cf11e0') || hex.startsWith('504b0304');
  return true;
}

export class FileStorage {
  constructor(private readonly root: string) {}

  private resolveKey(key: string): string {
    const full = resolve(join(this.root, key));
    const base = resolve(this.root);
    if (!full.startsWith(`${base}/`) && full !== base) throw new Error('FILE_STORAGE:非法存储路径');
    return full;
  }

  async save(buffer: Buffer, _originalName: string): Promise<StoredFile> {
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const key = `${sha256.slice(0, 2)}/${sha256}`;
    const target = this.resolveKey(key);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, buffer);
    try {
      await rename(tmp, target);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    return { sha256, storageKey: key, path: target, size: buffer.length };
  }

  async read(key: string): Promise<Buffer> {
    return readFile(this.resolveKey(key));
  }

  async remove(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true });
  }
}
