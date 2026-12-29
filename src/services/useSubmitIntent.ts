import { useCallback, useRef } from 'react';
import { newId } from '../domain/ids';

function signatureOf(payload: unknown): string {
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

/**
 * 保存“一次提交意图”的幂等键。
 *
 * - 首次提交生成键；同一载荷的失败重试（含“已写入但响应丢失”）复用同一个键，
 *   服务端因此能返回首次结果而不是重复写入。
 * - 载荷变化（用户改了表单）会生成新键，避免把新内容当作旧提交重放。
 * - 提交成功后调用 reset()，下一次提交是新的意图。
 */
export function useSubmitIntent() {
  const ref = useRef<{ key: string; signature: string } | null>(null);

  const keyFor = useCallback((payload: unknown) => {
    const signature = signatureOf(payload);
    if (!ref.current || ref.current.signature !== signature) {
      ref.current = { key: newId('idem'), signature };
    }
    return ref.current.key;
  }, []);

  const reset = useCallback(() => {
    ref.current = null;
  }, []);

  return { keyFor, reset };
}
