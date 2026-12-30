import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Dialog, Field } from './index';

function Harness() {
  const [name, setName] = useState('');
  return (
    <Dialog
      open
      onClose={() => undefined}
      title="保存视图"
      footer={null}
    >
      <Field label="视图名称" htmlFor="view-name" help="1–30 个字符。" error={!name ? '名称必填' : undefined}>
        <input id="view-name" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
    </Dialog>
  );
}

describe('Dialog 焦点稳定性与字段可访问性', () => {
  it('父组件每次输入重渲染时不会把焦点移出输入框', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByLabelText('视图名称') as HTMLInputElement;

    await waitFor(() => expect(document.activeElement).toBe(input));
    await user.type(input, 'abc');

    expect(input.value).toBe('abc');
    expect(document.activeElement).toBe(input);
  });

  it('嵌套 Dialog 关闭一个不会提前解除滚动锁与背景 inert', () => {
    const shell = document.createElement('div');
    shell.className = 'app-shell';
    document.body.appendChild(shell);
    const noop = () => undefined;
    const view = render(
      <>
        <Dialog open title="外层" onClose={noop} />
        <Dialog open title="内层" onClose={noop} />
      </>,
    );

    expect(document.body).toHaveClass('modal-open');
    expect(shell).toHaveAttribute('inert');

    view.rerender(
      <>
        <Dialog open title="外层" onClose={noop} />
        <Dialog open={false} title="内层" onClose={noop} />
      </>,
    );
    expect(document.body).toHaveClass('modal-open');
    expect(shell).toHaveAttribute('inert');
    expect(shell).toHaveAttribute('aria-hidden', 'true');

    view.rerender(
      <>
        <Dialog open={false} title="外层" onClose={noop} />
        <Dialog open={false} title="内层" onClose={noop} />
      </>,
    );
    expect(document.body).not.toHaveClass('modal-open');
    expect(shell).not.toHaveAttribute('inert');
    expect(shell).not.toHaveAttribute('aria-hidden');

    view.unmount();
    shell.remove();
  });

  it('嵌套 Dialog 按 Esc 只关闭最上层，下层保持打开', () => {
    const calls = { outer: 0, inner: 0 };
    const view = render(
      <>
        <Dialog open title="外层" onClose={() => { calls.outer += 1; }} />
        <Dialog open title="内层" onClose={() => { calls.inner += 1; }} />
      </>,
    );

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(calls.inner).toBe(1);
    expect(calls.outer).toBe(0);

    view.rerender(
      <>
        <Dialog open title="外层" onClose={() => { calls.outer += 1; }} />
        <Dialog open={false} title="内层" onClose={() => { calls.inner += 1; }} />
      </>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(calls.outer).toBe(1);
    expect(calls.inner).toBe(1);
    view.unmount();
  });

  it('Field 自动把帮助与错误文本关联到控件', () => {
    render(
      <Field label="标题" htmlFor="task-title" help="最多 120 字" error="标题必填" required>
        <input id="task-title" />
      </Field>,
    );
    const input = screen.getByLabelText(/标题/);
    expect(input).toHaveAttribute('aria-required', 'true');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toContain('task-title-help');
    expect(input.getAttribute('aria-describedby')).toContain('task-title-error');
  });
});
