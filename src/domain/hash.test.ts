import { contentHash, hashLink, hashText, normalizeUrl, sha256Hex } from './hash';

describe('内容指纹', () => {
  it('SHA-256 与标准向量一致', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('Web Crypto 路径与纯 JS 回退一致', async () => {
    const value = '发布说明：同内容原样重传';
    expect(await contentHash(value)).toBe(sha256Hex(value));
  });

  it('链接规范化后哈希稳定，并拒绝非 http(s)', () => {
    expect(normalizeUrl(' https://Example.com/a/ ')).toBe('https://example.com/a');
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(hashLink('https://example.com/a')).toBe(hashText('https://example.com/a'));
  });

  it('文本去首尾空白后哈希', () => {
    expect(hashText('  abc  ')).toBe(sha256Hex('abc'));
  });
});
