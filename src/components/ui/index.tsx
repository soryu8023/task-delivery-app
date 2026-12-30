import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

// ----------------------------- Button -----------------------------

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  pending?: boolean;
  size?: 'sm' | 'md';
}

export function Button({
  variant = 'secondary',
  pending = false,
  size = 'md',
  className = '',
  disabled,
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`btn btn-${variant} btn-${size} ${className}`}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      {...rest}
    >
      {pending ? <span className="btn-spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

// ----------------------------- Badge -----------------------------

type BadgeTone = 'neutral' | 'primary' | 'success' | 'warning' | 'danger';

export function Badge({ tone = 'neutral', children, className = '', title }: { tone?: BadgeTone; children: ReactNode; className?: string; title?: string }) {
  return <span className={`badge badge-${tone} ${className}`} title={title}>{children}</span>;
}

export function PriorityBadge({ priority }: { priority: 'high' | 'medium' | 'low' }) {
  const tone: BadgeTone = priority === 'high' ? 'danger' : priority === 'medium' ? 'warning' : 'neutral';
  const label = priority === 'high' ? '高' : priority === 'medium' ? '中' : '低';
  return <Badge tone={tone}>{label}</Badge>;
}

// ----------------------------- Field -----------------------------

const DESCRIBABLE_CONTROLS = new Set(['input', 'select', 'textarea']);

/**
 * 把帮助/错误文本自动关联到直接子控件，避免每个调用方重复写 aria-describedby。
 * 只处理原生 input/select/textarea；复合控件（例如标签输入）由调用方自行关联。
 */
function withFieldA11y(
  children: ReactNode,
  htmlFor: string,
  error: string | undefined,
  help: string | undefined,
  required: boolean | undefined,
): ReactNode {
  return Children.map(children, (child) => {
    if (!isValidElement(child) || typeof child.type !== 'string' || !DESCRIBABLE_CONTROLS.has(child.type)) {
      return child;
    }
    const props = child.props as Record<string, unknown>;
    const tokens = new Set<string>();
    if (typeof props['aria-describedby'] === 'string') {
      props['aria-describedby'].split(/\s+/).filter(Boolean).forEach((token) => tokens.add(token));
    }
    if (help) tokens.add(`${htmlFor}-help`);
    if (error) tokens.add(`${htmlFor}-error`);
    const describedBy = [...tokens].join(' ');
    return cloneElement(child as ReactElement<Record<string, unknown>>, {
      'aria-describedby': describedBy || undefined,
      'aria-invalid': error ? true : props['aria-invalid'],
      'aria-required': required ? true : props['aria-required'],
    });
  });
}

export function Field({
  label,
  htmlFor,
  error,
  help,
  required,
  children,
  className = '',
}: {
  label: string;
  htmlFor: string;
  error?: string;
  help?: string;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`field ${error ? 'field-invalid' : ''} ${className}`}>
      <label htmlFor={htmlFor}>
        {label}
        {required ? <span className="required-mark" aria-hidden="true"> *</span> : null}
        {required ? <span className="sr-only">（必填）</span> : null}
      </label>
      {withFieldA11y(children, htmlFor, error, help, required)}
      {help ? <p className="field-help" id={`${htmlFor}-help`}>{help}</p> : null}
      {error ? <p className="field-error" id={`${htmlFor}-error`} role="alert">{error}</p> : null}
    </div>
  );
}

export function fieldProps(id: string, error?: string, help?: string) {
  const describedBy = [help ? `${id}-help` : null, error ? `${id}-error` : null].filter(Boolean).join(' ');
  return {
    id,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy || undefined,
  } as const;
}

// ----------------------------- Dialog -----------------------------

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

// 模态层使用引用计数，避免嵌套 Dialog 关闭时提前移除 body 滚动锁或应用主体的 inert。
let bodyModalLocks = 0;
let shellInertLocks = 0;

// 全局模态栈：只有最上层 Dialog 响应 Esc/背景点击/Tab 焦点陷阱。
const modalStack: symbol[] = [];
const handledEscapeEvents = new WeakSet<Event>();

function isTopModal(token: symbol): boolean {
  return modalStack[modalStack.length - 1] === token;
}

/**
 * 注册一个非 Dialog 的模态层（例如整页任务编辑器）。
 * 返回的 isTop() 用于判断自身是否仍是栈顶；嵌套 Dialog 打开后会自动让出
 * Esc/Tab 处理权，关闭后重新成为栈顶。
 */
export function registerModalLayer(): { isTop: () => boolean; release: () => void } {
  const token = Symbol('layer');
  modalStack.push(token);
  let released = false;
  return {
    isTop: () => isTopModal(token),
    release: () => {
      if (released) return;
      released = true;
      const index = modalStack.indexOf(token);
      if (index >= 0) modalStack.splice(index, 1);
    },
  };
}

export function lockModalLayer({ inertShell = true }: { inertShell?: boolean } = {}): () => void {
  bodyModalLocks += 1;
  document.body.classList.add('modal-open');
  const shell = document.querySelector<HTMLElement>('.app-shell');
  const ownsShellInert = inertShell && !!shell;
  if (ownsShellInert) {
    shellInertLocks += 1;
    shell.setAttribute('inert', '');
    shell.setAttribute('aria-hidden', 'true');
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bodyModalLocks = Math.max(0, bodyModalLocks - 1);
    if (bodyModalLocks === 0) document.body.classList.remove('modal-open');
    if (ownsShellInert) {
      shellInertLocks = Math.max(0, shellInertLocks - 1);
      if (shellInertLocks === 0) {
        shell.removeAttribute('inert');
        shell.removeAttribute('aria-hidden');
      }
    }
  };
}

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  danger = false,
  dismissible = true,
  width = 'md',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  danger?: boolean;
  dismissible?: boolean;
  width?: 'sm' | 'md' | 'lg';
}) {
  const ref = useRef<HTMLDivElement>(null);
  const modalTokenRef = useRef<symbol | null>(null);
  if (modalTokenRef.current === null) modalTokenRef.current = Symbol('dialog');
  const titleId = useId();
  const descId = useId();
  // 父组件常常以内联函数传入 onClose；放进 effect 依赖会让每次输入都重跑
  // “记录焦点 → focusFirst”，导致输入框每敲一个字符就丢焦点。
  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  useEffect(() => {
    onCloseRef.current = onClose;
    dismissibleRef.current = dismissible;
  }, [onClose, dismissible]);

  useEffect(() => {
    if (!open) return;
    const token = modalTokenRef.current as symbol;
    modalStack.push(token);
    const previous = document.activeElement as HTMLElement | null;
    const node = ref.current;
    const focusFirst = () => {
      if (!node) return;
      // 表单对话框应优先聚焦第一个可输入控件，而不是右上角关闭按钮。
      const firstControl = node.querySelector<HTMLElement>(
        'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([disabled]), select:not([disabled]), textarea:not([disabled])',
      );
      const target = firstControl ?? node.querySelector<HTMLElement>(FOCUSABLE);
      (target ?? node).focus();
    };
    const timer = window.setTimeout(focusFirst, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (handledEscapeEvents.has(event)) return;
      if (!isTopModal(token)) return;
      if (event.key === 'Escape' && dismissibleRef.current) {
        handledEscapeEvents.add(event);
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !node) return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const releaseModal = lockModalLayer();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown);
      const index = modalStack.indexOf(token);
      if (index >= 0) modalStack.splice(index, 1);
      releaseModal();
      previous?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (dismissible && modalTokenRef.current && isTopModal(modalTokenRef.current) && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className={`dialog dialog-${width} ${danger ? 'dialog-danger' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        tabIndex={-1}
      >
        <div className="dialog-head">
          <h2 id={titleId}>{title}</h2>
          {dismissible ? (
            <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭对话框">×</button>
          ) : null}
        </div>
        {description ? <p id={descId} className="dialog-desc">{description}</p> : null}
        <div className="dialog-body">{children}</div>
        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  danger = false,
  pending = false,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={pending ? () => undefined : onCancel}
      title={title}
      description={description}
      danger={danger}
      dismissible={!pending}
      footer={
        <>
          <Button onClick={onCancel} disabled={pending}>{cancelLabel}</Button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} pending={pending}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

// ----------------------------- States -----------------------------

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <h2>{title}</h2>
      {description ? <p>{description}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ rows = 4, label = '正在加载数据' }: { rows?: number; label?: string }) {
  return (
    <div className="skeleton" role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div className="skeleton-row" key={i} aria-hidden="true" />
      ))}
    </div>
  );
}

export function ErrorPanel({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="error-panel" role="alert">
      <strong>操作失败</strong>
      <p>{message}</p>
      {onRetry ? <Button onClick={onRetry}>重试</Button> : null}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  meta,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description ? <p className="page-desc">{description}</p> : null}
        {meta ? <div className="page-meta">{meta}</div> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

// ----------------------------- Toast -----------------------------

type ToastTone = 'success' | 'error' | 'info';
interface ToastItem { id: number; message: string; tone: ToastTone }

const ToastContext = createContext<{ push: (message: string, tone?: ToastTone) => void } | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const counter = useRef(0);
  const push = useCallback((message: string, tone: ToastTone = 'success') => {
    counter.current += 1;
    const id = counter.current;
    setItems((prev) => [...prev, { id, message, tone }]);
    window.setTimeout(() => setItems((prev) => prev.filter((t) => t.id !== id)), 4200);
  }, []);
  const value = useMemo(() => ({ push }), [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-region" aria-live="polite" aria-atomic="false">
        {items.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`} role={t.tone === 'error' ? 'alert' : 'status'}>
            {t.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
}

// ----------------------------- Async hook -----------------------------

export function useAsyncAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setPending(true);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setError(err);
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  return { pending, error, setError, run };
}

export function Section({ title, description, actions, children, className = '' }: {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`section ${className}`}>
      <div className="section-head">
        <div>
          <h2>{title}</h2>
          {description ? <p className="section-desc">{description}</p> : null}
        </div>
        {actions ? <div className="section-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}
