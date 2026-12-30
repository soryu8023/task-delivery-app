import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAppState } from '../../store/hooks';
import { asDatabase } from '../../services/projection';
import { validateCsv, type CsvPreview } from '../../domain/csv';
import { newId } from '../../domain/ids';
import { isServiceError, messageOf } from '../../domain/errors';
import * as api from '../../services/api';
import { setNavigationGuard } from '../../app/navigation';
import { Badge, Button, ConfirmDialog, EmptyState, PageHeader, Section, useToast } from '../../components/ui';

export function ImportPage() {
  const { visible, limits } = useAppState();
  const maxCsvBytes = limits?.maxCsvBytes ?? 1024 * 1024;
  const maxCsvLabel = maxCsvBytes >= 1024 * 1024 && maxCsvBytes % (1024 * 1024) === 0 ? `${maxCsvBytes / (1024 * 1024)} MiB` : `${maxCsvBytes} 字节`;
  const { push } = useToast();
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [csvText, setCsvText] = useState('');
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [result, setResult] = useState<{ imported: number; skipped: number; firstListId?: string } | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [leaveConfirm, setLeaveConfirm] = useState(false);
  const sentinelRef = useRef(false);
  const bypassRef = useRef(false);
  // 一次导入会话只用一个幂等键：响应丢失后重试必须复用，重新选择文件才换新键。
  const importKeyRef = useRef('');

  useEffect(() => {
    if (!preview || result) {
      setNavigationGuard(null);
      return;
    }
    // 站内链接由 navigation guard 拦截；浏览器后退需要 popstate 哨兵，否则 SPA 内后退不会触发 beforeunload。
    setNavigationGuard(() => window.confirm('CSV 预览尚未确认导入，离开将丢弃预览。确定离开吗？'));
    if (!sentinelRef.current) {
      sentinelRef.current = true;
      window.history.pushState(
        { ...(window.history.state ?? {}), __workplanImportGuard: true },
        '',
        window.location.href,
      );
    }
    const onPopState = () => {
      if (bypassRef.current) return;
      window.history.pushState(
        { ...(window.history.state ?? {}), __workplanImportGuard: true },
        '',
        window.location.href,
      );
      setLeaveConfirm(true);
    };
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('popstate', onPopState);
    window.addEventListener('beforeunload', handler);
    return () => {
      setNavigationGuard(null);
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('beforeunload', handler);
    };
  }, [preview, result]);

  const discardPreviewAndLeave = () => {
    bypassRef.current = true;
    setLeaveConfirm(false);
    reset();
    setNavigationGuard(null);
    if (sentinelRef.current) {
      sentinelRef.current = false;
      window.history.go(-2);
      // 直接以 /import 作为首条历史时 go(-2) 无处可去，兜底回任务页。
      window.setTimeout(() => {
        if (window.location.pathname === '/import') navigate('/tasks', { replace: true });
      }, 120);
    }
  };

  if (!visible) return null;

  const readFile = async (file: File) => {
    setError('');
    setResult(null);
    setFileName(file.name);
    importKeyRef.current = '';
    if (!file.name.toLowerCase().endsWith('.csv')) {
      setPreview(null);
      setError('请选择 .csv 文件');
      return;
    }
    if (file.size > maxCsvBytes) {
      setPreview(null);
      setError(`文件不能超过 ${maxCsvLabel}`);
      return;
    }
    try {
      const text = await file.text();
      setCsvText(text);
      const parsed = validateCsv(text, asDatabase(visible), visible.actor);
      setPreview(parsed);
      if (parsed.fatalError) setError(parsed.fatalError);
      else if (parsed.validCount > 0) importKeyRef.current = newId('idem');
    } catch {
      setPreview(null);
      setError('文件读取失败，请确认文件为 UTF-8 编码的 CSV');
    }
  };

  const confirmImport = async () => {
    if (!preview || preview.fatalError) return;
    setPending(true);
    setError('');
    const idempotencyKey = importKeyRef.current || newId('idem');
    importKeyRef.current = idempotencyKey;
    try {
      const imported = await api.importTasks(csvText, idempotencyKey);
      setResult(imported);
      setPreview(null);
      push(`成功 ${imported.imported} 条 / 跳过 ${imported.skipped} 条`, 'success');
    } catch (err) {
      if (isServiceError(err) && err.fieldErrors) setError(Object.values(err.fieldErrors)[0]);
      else setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  const reset = () => {
    setCsvText('');
    setPreview(null);
    setFileName('');
    setResult(null);
    setError('');
    importKeyRef.current = '';
    if (inputRef.current) inputRef.current.value = '';
  };

  return (
    <div>
      <PageHeader
        title="CSV 导入"
        description="先上传并预览，只有点击“确认导入”才写入。有效行全部成功或全部不写入（单事务）。"
        meta={<span>UTF-8，≤{maxCsvLabel}，≤1000 行</span>}
        actions={<Button onClick={reset}>清空</Button>}
      />

      <section className="panel">
        <div className="import-help">
          <div>
            <h2>模板与样例</h2>
            <p className="muted small">
              表头固定：title,list,due_date,priority,tags,assignee,estimate_hours,description。tags 用分号分隔，日期为 YYYY-MM-DD。
            </p>
          </div>
          <div className="inline-list">
            <a className="btn btn-secondary btn-sm" href="/csv/workplan-import-template.csv" download>下载模板</a>
            <a className="btn btn-secondary btn-sm" href="/csv/workplan-import-sample.csv" download>下载样例（4 有效 / 2 无效）</a>
          </div>
        </div>
        <div
          className={`drop-zone ${dragOver ? 'is-over' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const file = e.dataTransfer.files[0];
            if (file) void readFile(file);
          }}
        >
          <p><strong>拖放 CSV 文件到这里</strong>，或</p>
          <Button onClick={() => inputRef.current?.click()}>选择文件</Button>
          <input
            ref={inputRef}
            id="csv-file"
            type="file"
            accept=".csv,text/csv"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void readFile(file);
            }}
          />
          {fileName ? <p className="muted small">已选择：{fileName}</p> : null}
        </div>
        {error ? <div className="error-panel" role="alert">{error}</div> : null}
      </section>

      {result ? (
        <section className="panel" aria-live="polite">
          <h2>导入完成</h2>
          <p>成功 <strong>{result.imported}</strong> 条 / 跳过 <strong>{result.skipped}</strong> 条。</p>
          <div className="inline-list" style={{ marginTop: 10 }}>
            {result.firstListId ? <Button variant="primary" onClick={() => navigate(`/lists/${result.firstListId}`)}>查看导入清单</Button> : null}
            <Button onClick={reset}>继续导入</Button>
          </div>
        </section>
      ) : null}

      {preview ? (
        <Section
          title="导入预览"
          description={`总行数 ${preview.total}，有效 ${preview.validCount}，无效 ${preview.invalidCount}。未确认前不会写入任何数据。`}
          actions={
            <>
              <Badge tone="success">有效 {preview.validCount}</Badge>
              <Badge tone="danger">无效 {preview.invalidCount}</Badge>
              <Button variant="primary" disabled={!!preview.fatalError || preview.validCount === 0} pending={pending} onClick={() => void confirmImport()}>
                确认导入（{preview.validCount} 条）
              </Button>
            </>
          }
        >
          {preview.fatalError ? <div className="error-panel" role="alert">{preview.fatalError}</div> : null}
          <div className="table-wrap">
            <table className="data-table csv-table">
              <caption>CSV 逐行预览与校验结果</caption>
              <thead>
                <tr>
                  <th scope="col">行</th><th scope="col">标题</th><th scope="col">清单</th><th scope="col">截止</th>
                  <th scope="col">优先级</th><th scope="col">负责人</th><th scope="col">估算</th><th scope="col">结果</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row) => (
                  <tr key={row.line} className={row.valid ? '' : 'row-invalid'}>
                    <td>{row.line}</td>
                    <td>{row.title || <span className="muted">（空）</span>}</td>
                    <td>{row.listName || '—'}</td>
                    <td>{row.dueDate ?? '—'}</td>
                    <td>{row.priority}</td>
                    <td>{row.assigneeName ?? '—'}</td>
                    <td>{row.estimateHours ?? '—'}</td>
                    <td>
                      {row.valid ? <Badge tone="success">有效</Badge> : (
                        <div>
                          <Badge tone="danger">无效</Badge>
                          <ul className="row-errors">{row.errors.map((err) => <li key={err}>{err}</li>)}</ul>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      ) : !result ? (
        <EmptyState title="还没有预览" description="选择或拖放一个 CSV 文件后，会在这里逐行显示解析值与校验原因。" action={<Button onClick={() => inputRef.current?.click()}>选择 CSV 文件</Button>} />
      ) : null}

      <p className="muted small" style={{ marginTop: 16 }}>
        导入的清单按名称匹配当前身份可编辑的清单；负责人按姓名匹配有效账号，重名或不存在的行会被判为无效。
        <Link to="/tasks"> 返回全部任务</Link>
      </p>

      <ConfirmDialog
        open={leaveConfirm}
        title="CSV 预览尚未确认导入"
        description="离开将丢弃本次预览，不会写入任何数据。"
        confirmLabel="丢弃预览并离开"
        danger
        onCancel={() => setLeaveConfirm(false)}
        onConfirm={discardPreviewAndLeave}
      />
    </div>
  );
}
