import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ArrowDownToLine, ArrowRightLeft, ArrowUpFromLine, ArrowUpDown, Ellipsis, RotateCw, Trash2, X } from 'lucide-react';
import type { TransferInfo } from '../shared/types';
import './transfer-workspace.css';

export const activeTransferStates: TransferInfo['state'][] = ['queued', 'checking', 'packing', 'transferring', 'extracting'];

const filters = { all: '全部', active: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消' };
type Filter = keyof typeof filters;
const directions = {
  upload: { icon: ArrowUpFromLine, label: '上传' },
  download: { icon: ArrowDownToLine, label: '下载' },
  server: { icon: ArrowRightLeft, label: '服务器间传输' },
};

function bytes(value: number) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  const unit = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)));
  const size = value / 1024 ** unit;
  return `${size.toFixed(size < 10 ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`;
}

function remainingTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '估算中';
  if (seconds < 1) return '即将传完';
  if (seconds < 60) return `剩余约 ${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `剩余约 ${Math.ceil(seconds / 60)} 分钟`;
  if (seconds < 86400) return `剩余约 ${(seconds / 3600).toFixed(1)} 小时`;
  return `剩余约 ${Math.ceil(seconds / 86400)} 天`;
}

type TransferActions = {
  cancel: (id: string) => void;
  retry: (transfer: TransferInfo) => void;
  context: (event: MouseEvent, id: string) => void;
};

function TransferRow({ transfer, cancel, retry, context, busy }: TransferActions & { transfer: TransferInfo; busy: boolean }) {
  const preparing = transfer.state === 'packing' || transfer.state === 'extracting';
  const checking = transfer.state === 'checking';
  const verification = checking ? transfer.verification : undefined;
  const indeterminate = (preparing && !transfer.total) || (checking && (!verification || !(verification.total > 0)));
  const archived = transfer.mode === 'archive';
  const transferring = transfer.state === 'transferring';
  const speed = transfer.bytesPerSecond;
  const validSpeed = speed !== undefined && Number.isFinite(speed) && speed >= 0;
  const eta = validSpeed && speed > 0 && transfer.total > 0 ? remainingTime(Math.max(0, transfer.total - transfer.done) / speed) : '估算中';
  const status = verification ? verification.stage === 'resume' ? '校验已有内容' : '校验文件' : ({ queued: '等待中', checking: '检查文件中', packing: '打包压缩中', transferring: '传输中', extracting: '自动解压中', completed: '已完成', cancelled: '已取消', failed: '失败' })[transfer.state];
  const progressDone = verification?.done ?? transfer.done, progressTotal = verification?.total ?? transfer.total;
  const percent = transfer.state === 'completed' ? 100 : indeterminate ? 0 : progressTotal > 0 ? Math.max(0, Math.min(100, progressDone / progressTotal * 100)) : 0;
  let detail = `${bytes(transfer.done)} / ${bytes(transfer.total)}`;
  if (verification) detail = `已校验 ${bytes(verification.done)} / ${bytes(verification.total)}`;
  else if (checking) detail = '正在检查文件';
  else if (archived) {
    if (preparing && transfer.total) detail = `文件 · ${detail}`;
    else if (preparing) detail = transfer.state === 'packing' ? '正在生成压缩包' : '正在恢复文件与目录';
    else if (transferring) detail = `压缩包 · ${detail}`;
    else if (transfer.state === 'completed') detail = '已传输并自动解压';
    else detail = transfer.state === 'queued' ? '等待开始' : '任务已停止';
  }

  const { icon: Direction, label } = directions[transfer.direction];
  const canRetry = transfer.state === 'failed' || transfer.state === 'cancelled';
  const retryLabel = archived ? '重新打包传输' : '继续传输';
  const route = transfer.route === 'pull' ? '反向拉取' : transfer.route === 'push' ? '直推' : '检测路线';
  const source = transfer.sourceName || (transfer.direction === 'upload' ? '本地' : '远程');
  const destination = transfer.destinationName || (transfer.direction === 'download' ? '本地' : '远程');
  const showPercent = !indeterminate && (progressTotal > 0 || transfer.state === 'completed');

  return <div className="transfer-row" data-transfer-id={transfer.id} tabIndex={0} onContextMenu={event => context(event, transfer.id)}>
    <div className="transfer-file">
      <Direction className="transfer-direction" size={16} aria-label={label} />
      <strong className="transfer-name" title={transfer.name}>{transfer.name}</strong>
      <span className="transfer-origin">{transfer.origin === 'mcp' ? 'MCP' : '手动'}</span>
    </div>
    <div className="transfer-path" title={`${source} · ${transfer.source}\n→ ${destination} · ${transfer.destination}`}>
      <span>{transfer.direction === 'server' ? route : label}{archived && ' · 压缩'}</span>
      <span className="transfer-connection">
        <span>{source}</span><span aria-hidden="true">→</span><span>{destination}</span>
      </span>
    </div>
    <div className="transfer-amount">
      <div className={`transfer-progress${indeterminate ? ' indeterminate' : ''}`} role="progressbar"
        aria-label={`${transfer.name}：${status}${archived && transferring ? '（压缩包）' : ''}`}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={indeterminate ? undefined : Math.round(percent)}>
        <span style={{ width: indeterminate ? '40%' : `${percent}%` }} />
      </div>
      <div className="transfer-stats">
        {showPercent && <span className={verification ? 'transfer-verification-percent' : undefined}>{Math.round(percent)}%</span>}
        <span className="transfer-detail" title={detail}>{detail}</span>
        {transferring && <div className="transfer-metrics" title={archived ? '速度和剩余时间按压缩包估算，不含打包与解压时间' : undefined}>
          <span className="transfer-speed">{validSpeed ? `${bytes(Math.round(speed))}/s` : '测速中'}</span>
          <span className="transfer-eta">{eta}</span>
        </div>}
      </div>
    </div>
    <span className={`transfer-status ${transfer.state}`}>{busy ? '正在停止…' : status}</span>
    <div className="transfer-actions">
      {activeTransferStates.includes(transfer.state) && <button type="button" className="icon-button" title="取消传输" aria-label="取消传输" disabled={busy} onClick={() => cancel(transfer.id)}><X size={15} /></button>}
      {canRetry && <button type="button" className="icon-button" title={retryLabel} aria-label={retryLabel} disabled={busy} onClick={() => retry(transfer)}><RotateCw size={14} /></button>}
      <button type="button" className="icon-button" title="更多操作" aria-label={`${transfer.name} 的更多操作`} aria-haspopup="menu" onClick={event => context(event, transfer.id)}><Ellipsis size={16} /></button>
    </div>
    {transfer.state === 'failed' && transfer.error && <div className="transfer-error">{transfer.error}</div>}
  </div>;
}

type Props = TransferActions & {
  transfers: TransferInfo[];
  busyIds: string[];
  clearFinished: () => void;
  onClose: () => void;
  focusRequest?: { id: string };
};

export default function TransferWorkspace({ transfers, busyIds, clearFinished, onClose, focusRequest, ...actions }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  const list = useRef<HTMLDivElement>(null);
  const focused = useRef<Props['focusRequest']>(undefined);
  const counts = { all: transfers.length, active: 0, completed: 0, failed: 0, cancelled: 0 };
  const visible = transfers.filter(transfer => {
    const state = transfer.state;
    const group = state === 'completed' || state === 'failed' || state === 'cancelled' ? state : 'active';
    counts[group]++;
    return filter === 'all' || group === filter;
  });

  useLayoutEffect(() => {
    if (!focusRequest || focused.current === focusRequest) return;
    if (filter !== 'all') { setFilter('all'); return; }
    const row = list.current?.querySelector<HTMLElement>(`[data-transfer-id="${CSS.escape(focusRequest.id)}"]`);
    if (!document.querySelector('[role="dialog"]:not(.transfer-popover)')) row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'center' });
    focused.current = focusRequest;
  }, [focusRequest, filter]);

  return <div id="transfer-workspace" className="transfer-area">
    <div className="transfer-header">
      <h2>传输管理</h2>
      <button type="button" className="transfer-clear" disabled={!counts.completed && !counts.cancelled}
        aria-label="清除已完成和已取消的记录" title="清除已完成和已取消的记录" onClick={clearFinished}>
        <Trash2 size={14} /><span>清除已完成和已取消</span>
      </button>
      <button type="button" className="icon-button" aria-label="关闭传输管理" title="关闭传输管理" onClick={onClose}><X size={16} /></button>
    </div>
    <div className="transfer-filters" role="group" aria-label="按状态筛选">
      {(Object.keys(filters) as Filter[]).map(key =>
        <button type="button" key={key} aria-label={filters[key]} aria-pressed={filter === key}
          onClick={() => { setFilter(key); list.current?.scrollTo(0, 0); }}>
          {filters[key]}<span>{counts[key]}</span>
        </button>
      )}
    </div>
    <div ref={list} className="transfer-list" id="transfer-queue-body">
      {visible.length ? visible.map(transfer =>
        <TransferRow key={transfer.id} transfer={transfer} busy={busyIds.includes(transfer.id)} {...actions} />
      ) : <div className="transfer-empty">
        <ArrowUpDown size={28} strokeWidth={1.4} />
        {filter === 'all' ? '暂无传输任务' : `暂无${filters[filter]}的任务`}
      </div>}
    </div>
  </div>;
}
