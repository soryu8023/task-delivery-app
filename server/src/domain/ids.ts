import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 26 字符 ULID（时间有序 + 80bit 随机）。 */
export function ulid(now: number = Date.now()): string {
  let time = Math.floor(now);
  let timePart = '';
  for (let i = 0; i < 10; i += 1) {
    timePart = ALPHABET[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  const bytes = randomBytes(16);
  let randomPart = '';
  for (let i = 0; i < 16; i += 1) randomPart += ALPHABET[bytes[i] % 32];
  return timePart + randomPart;
}

export function newId(prefix: string, now?: number): string {
  return `${prefix}_${ulid(now)}`;
}

export function requestId(): string {
  return `req_${ulid()}`;
}
