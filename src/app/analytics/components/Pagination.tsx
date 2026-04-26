'use client';

import { useEffect, useMemo, useState } from 'react';

export const PAGE_SIZE = 20;

/** 서버 페이징용 입력 검색 박스 — 디바운스 250ms */
export function SearchInput({
  value, onChange, placeholder = '심볼/전략/근거 검색...',
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const [local, setLocal] = useState(value);
  useEffect(() => { setLocal(value); }, [value]);
  useEffect(() => {
    const t = setTimeout(() => { if (local !== value) onChange(local); }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [local]);

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 160 }}>
      <input
        value={local}
        onChange={e => setLocal(e.target.value)}
        placeholder={placeholder}
        style={{
          flex: 1, padding: '6px 12px', borderRadius: 8, fontSize: 13,
          background: 'var(--bg2)', color: 'var(--text)',
          border: '1px solid var(--border)', outline: 'none',
        }}
      />
      {local && (
        <button
          onClick={() => { setLocal(''); onChange(''); }}
          style={{
            padding: '4px 10px', borderRadius: 8, fontSize: 11, fontWeight: 600,
            background: 'var(--bg3)', color: 'var(--muted)',
            border: '1px solid var(--border)', cursor: 'pointer',
          }}
        >
          ✕
        </button>
      )}
    </div>
  );
}

export function usePagination<T>(items: T[]): {
  page: number;
  totalPages: number;
  pageItems: T[];
  setPage: (n: number) => void;
} {
  const [page, setPage] = useState(1);
  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));

  // 데이터/필터 변경으로 totalPages가 줄어들면 1페이지로 초기화
  useEffect(() => { if (page > totalPages) setPage(1); }, [page, totalPages]);

  const pageItems = useMemo(
    () => items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [items, page],
  );
  return { page, totalPages, pageItems, setPage };
}

export function Pagination({
  page, totalPages, onPageChange, totalItems,
}: {
  page: number;
  totalPages: number;
  onPageChange: (n: number) => void;
  totalItems: number;
}) {
  if (totalItems <= PAGE_SIZE) return null;

  const start = (page - 1) * PAGE_SIZE + 1;
  const end = Math.min(page * PAGE_SIZE, totalItems);

  const btn = (label: string, target: number, disabled: boolean) => (
    <button
      onClick={() => onPageChange(target)}
      disabled={disabled}
      style={{
        minWidth: 32, padding: '6px 10px', borderRadius: 8, fontSize: 12, fontWeight: 600,
        background: disabled ? 'var(--bg3)' : 'var(--bg2)',
        color: disabled ? 'var(--muted)' : 'var(--text)',
        border: '1px solid var(--border)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {label}
    </button>
  );

  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      padding: '10px 4px', gap: 8, flexWrap: 'wrap',
    }}>
      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
        {start}–{end} / {totalItems}
      </div>
      <div style={{ display: 'flex', gap: 4 }}>
        {btn('‹', page - 1, page <= 1)}
        <span style={{ display: 'inline-flex', alignItems: 'center', padding: '0 10px', fontSize: 12, fontWeight: 600 }}>
          {page} / {totalPages}
        </span>
        {btn('›', page + 1, page >= totalPages)}
      </div>
    </div>
  );
}
