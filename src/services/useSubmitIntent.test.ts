import { act, renderHook } from '@testing-library/react';
import { useSubmitIntent } from './useSubmitIntent';

describe('useSubmitIntent', () => {
  it('同一载荷的重试复用同一个幂等键，载荷变化或成功后重置', () => {
    const { result } = renderHook(() => useSubmitIntent());

    const first = result.current.keyFor({ name: '项目 A', hours: 4 });
    const retry = result.current.keyFor({ name: '项目 A', hours: 4 });
    expect(retry).toBe(first);

    const edited = result.current.keyFor({ name: '项目 B', hours: 4 });
    expect(edited).not.toBe(first);
    // 编辑后再改回原内容，不能复用更早的键（避免把新提交误当旧意图）。
    const back = result.current.keyFor({ name: '项目 A', hours: 4 });
    expect(back).not.toBe(first);
    expect(back).not.toBe(edited);

    act(() => result.current.reset());
    const next = result.current.keyFor({ name: '项目 A', hours: 4 });
    expect(next).not.toBe(back);
  });
});
