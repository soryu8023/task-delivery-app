import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props { children: ReactNode }
interface State { hasError: boolean; message: string }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): State {
    return { hasError: true, message: error instanceof Error ? error.message : '未知错误' };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('页面渲染出错', error, info);
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="app-recovery">
          <h1>页面出错</h1>
          <p>页面渲染时发生错误。请重新加载页面；若问题持续，请联系管理员。</p>
          <p className="muted">{this.state.message}</p>
          <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
