import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEYLEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const [algo, n, r, p, saltB64, hashB64] = stored.split('$');
    if (algo !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = scryptSync(password, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const DUMMY = hashPassword('workplan-dummy-password');
export function verifyDummy(password: string): void {
  verifyPassword(password, DUMMY);
}

export function validatePassword(password: string, username?: string): string | null {
  if (typeof password !== 'string' || password.length < 8) return '密码至少 8 个字符';
  if (password.length > 128) return '密码最多 128 个字符';
  if (username && password.toLowerCase() === username.toLowerCase()) return '密码不能与用户名相同';
  return null;
}
