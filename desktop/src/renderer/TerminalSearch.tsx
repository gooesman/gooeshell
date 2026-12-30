import { useEffect, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { sessionName } from '../shared/sessions';
import type { SessionInfo } from '../shared/types';
import { searchScrollback, type TerminalHit, type TerminalSearchTarget } from './terminal-scrollback';
import { holdPasteEnter } from './terminal-paste-keys';
import './terminal-search.css';

type Group = { session: SessionInfo; hits: TerminalHit[] };
export function TerminalSearch({ initial, sessions, targets, choose }: {
  initial: string; sessions: SessionInfo[]; targets: Map<string, TerminalSearchTarget>;
  choose: (session: SessionInfo, query: string, index: number, hit: TerminalHit) => void;
}) {
  const [query, setQuery] = useState(initial);
  const [groups, setGroups] = useState<Group[]>([]);
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(40);
  useEffect(() => {
    setGroups([]);
    setBusy(!!query);
    if (!query) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const matches: Group[] = [];
      for (const session of sessions) {
        const target = targets.get(session.tabId || session.id);
        if (!target) continue;
        const hits = await searchScrollback(target.buffer(), query, limit + 1, controller.signal);
        if (controller.signal.aborted) return;
        if (hits.length) matches.push({ session, hits });
      }
      setGroups(matches);
      setBusy(false);
    }, 140);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, limit, sessions, targets]);

  return <div className="modal-body terminal-search-body" onKeyDownCapture={event => {
    // Both the search field and result buttons can move focus to another shell.
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) holdPasteEnter();
  }}>
    <div className="terminal-search-field">
      <Search size={16} />
      <textarea autoFocus rows={2} maxLength={1024} aria-label="搜索所有终端" placeholder="输入关键词，Shift + Enter 换行" value={query}
        onChange={event => { setQuery(event.target.value); setLimit(40); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
          event.preventDefault();
          if (groups.length && !busy) choose(groups[0].session, query, 0, groups[0].hits[0]);
        }} />
    </div>
    <div className="terminal-search-summary" role="status">{!query ? '搜索已打开终端的滚动缓冲区' : busy ? '正在搜索…' : !groups.length ? '未找到匹配内容' : groups.length + ' 个终端有匹配内容'}</div>
    <div className="terminal-search-results">
      {groups.map(({ session, hits }) => <section key={session.id}>
        <h3>#{sessions.indexOf(session) + 1} · {sessionName(session)} <span>{hits.length > limit ? limit + '+' : hits.length} 处</span></h3>
        {hits.slice(0, limit).map((hit, index) => <button type="button" key={index} className="terminal-search-hit"
          onClick={() => choose(session, query, index, hit)}>
          <span>{hit.row + 1}</span>
          <code>{hit.before}<mark>{hit.text}</mark>{hit.after}</code>
        </button>)}
      </section>)}
      {groups.some(group => group.hits.length > limit) && <button type="button" className="button secondary small" onClick={() => setLimit(limit + 40)}>显示更多结果</button>}
    </div>
  </div>;
}

const colors = {
  红色: 'light-dark(#bd454b, #ed858a)',
  橙色: 'light-dark(#b46516, #e7a65f)',
  绿色: 'light-dark(#248158, #64c695)',
  蓝色: 'light-dark(#376fc2, #80adf2)',
  紫色: 'light-dark(#8050bd, #b897ee)',
};
export function TabColors({ value, change }: { value?: string; change: (color: string) => void }) {
  return <div className="tab-colors" role="group" aria-label="标签颜色">
    {Object.entries(colors).map(([label, color]) => <button key={color} type="button" role="menuitemradio"
      title={label} aria-label={label} aria-checked={value === color} style={{ background: color }}
      onClick={() => change(color)}>{value === color && <Check size={14} />}</button>)}
    <button type="button" role="menuitem" disabled={!value} onClick={() => change('')}>重置</button>
  </div>;
}
