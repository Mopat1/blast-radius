import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { searchSymbols, type GraphIndex } from '../lib/graph';
import { SearchIcon } from './icons';

const KIND_COLOR: Record<string, string> = {
  function: 'var(--node)', method: 'var(--node)', class: 'var(--class)', test: 'var(--test)', api_endpoint: 'var(--endpoint)',
};
const KIND_LABEL: Record<string, string> = {
  function: 'function', method: 'method', class: 'class', test: 'test', api_endpoint: 'endpoint',
};

export function SymbolSearch({ ix, disabled, onPick }: { ix: GraphIndex | null; disabled: boolean; onPick: (id: string) => void }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  const results = useMemo(() => (ix ? searchSymbols(ix, q) : []), [ix, q]);
  useEffect(() => setSel(0), [q]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input, textarea, select, [contenteditable]');
      if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing)) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pick = (id: string) => {
    onPick(id);
    setQ('');
    setOpen(false);
    input.current?.blur();
  };

  return (
    <div className="search" role="search">
      <SearchIcon />
      <input
        ref={input}
        className="input"
        type="search"
        placeholder={disabled ? 'Open a repository to search its symbols' : 'Find a function, class or endpoint'}
        aria-label="Find a symbol"
        role="combobox"
        aria-expanded={open && !!q}
        aria-controls={listId}
        aria-activedescendant={open && results[sel] ? `${listId}-${sel}` : undefined}
        disabled={disabled}
        value={q}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(s + 1, results.length - 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
          if (e.key === 'Enter' && results[sel]) pick(results[sel].id);
          if (e.key === 'Escape') { setQ(''); input.current?.blur(); }
        }}
      />
      {!disabled && <kbd aria-hidden="true">⌘K</kbd>}
      {open && q && (
        <div className="results" id={listId} role="listbox">
          {results.length === 0 && <div className="empty">No symbols match “{q}”.</div>}
          {results.map((n, i) => (
            <button key={n.id} id={`${listId}-${i}`} role="option" aria-selected={i === sel} type="button"
              onMouseDown={(e) => e.preventDefault()} onClick={() => pick(n.id)} onMouseEnter={() => setSel(i)}>
              <i className="dot" style={{ background: KIND_COLOR[n.kind] }} />
              <span className="mono">{n.id}</span>
              <span className="sub">{KIND_LABEL[n.kind]} in {n.file}:{n.line}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
