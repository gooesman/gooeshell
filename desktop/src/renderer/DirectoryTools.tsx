import { useEffect, useState } from 'react';
import { Star, Trash2 } from 'lucide-react';
import { api } from './api';
import { compareLines } from './file-navigation';

function readFavorites(key: string): string[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(data)) return data.filter(path => typeof path === 'string' && path && !path.includes('\0')).slice(0, 100);
  } catch { /* Disabled storage still allows browsing. */ }
  return [];
}

export function Favorites({ scope, current, open }: { scope: string; current: string; open: (path: string) => void }) {
  const key = 'gooeshell.directories.v1.' + scope;
  const [paths, setPaths] = useState(() => readFavorites(key));
  const [error, setError] = useState('');
  const save = (next: string[]) => {
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setPaths(next);
      setError('');
    } catch { setError('本机存储不可用，收藏未保存。'); }
  };
  const saved = paths.includes(current);
  return <div className="modal-body directory-favorites">
    <button type="button" className="button secondary" disabled={saved || !current || paths.length >= 100} onClick={() => save([current, ...paths])}>
      <Star size={14} />{saved ? '已收藏当前目录' : paths.length >= 100 ? '已达 100 个收藏上限' : '收藏当前目录'}
    </button>
    <p className="muted">{current}</p>
    {error && <p role="alert">{error}</p>}
    {paths.map(path => <div key={path}>
      <button className="favorite-path" title={path} onClick={() => open(path)}>{path}</button>
      <button className="icon-button" title="移除收藏" aria-label={`移除收藏 ${path}`} onClick={() => save(paths.filter(p => p !== path))}><Trash2 size={14}/></button>
    </div>)}
  </div>;
}

export type CompareTarget = { local: string; remote: string; sessionId: string; connection: string };
export function FileComparison({ target }: { target: CompareTarget }) {
  const [result, setResult] = useState<ReturnType<typeof compareLines>>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([
      api.readTextFile({ side: 'local', sessionId: '', path: target.local }),
      api.readTextFile({ side: 'remote', sessionId: target.sessionId, path: target.remote }),
    ]).then(([a,b]) => {
      if (!active) return;
      if (a.truncated || b.truncated) throw new Error('无法读取完整文本，请选择较小的文件。');
      setResult(compareLines(a.text, b.text));
    }).catch(reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, [target]);
  return <div className="modal-body file-comparison">
    <header><div>本地 · {target.local}</div><div>{target.connection} · {target.remote}</div></header>
    {error ? <p role="alert">{error}</p> : !result ? <p>正在读取两个文件…</p> : !result.changes.length ?
      <p>文本内容相同。编码和字节顺序标记未参与比较。</p> : <>
        <p className="muted">{result.truncated ? '仅显示前 200 处差异' : `共 ${result.changes.length} 处差异`}
          {result.byPosition && ' · 变更范围较大，按行号对照'} · 空白行以 ↵ 表示</p>
        {result.changes.map(({ left, right, before, after }, i) => <div className="compare-line" key={i}>
          <div>{left && <><span>{left}</span><code>{before?.replace(/\r$/, '␍') || '↵'}</code></>}</div>
          <div>{right && <><span>{right}</span><code>{after?.replace(/\r$/, '␍') || '↵'}</code></>}</div>
        </div>)}
      </>}
  </div>;
}
