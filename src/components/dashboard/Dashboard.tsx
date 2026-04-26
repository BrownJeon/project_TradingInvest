'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { CandleChart } from '@/components/CandleChart';
import { PnlChip } from '@/components/PnlChip';
import { SafetyBar } from '@/components/SafetyBar';
import { fmtNum, fmtPnl, pnlColor } from '@/lib/format';
import { formatRelativeTime, formatDateTimeKST, kstTodayStart } from '@/lib/time';
import type { Candle, Ticker } from '@/lib/exchanges/types';

interface Props {
  allowedSymbols: string[];
  defaultSymbol: string;
}

type Interval = '1h' | '4h' | '1d';

interface StrategyRow {
  id: string;
  name: string;
  tags: string[];
  enabled: boolean;
  stats: { return7d: number; winRate: number; signalCount: number };
}

type OrderStatus = 'pending' | 'accepted' | 'partially_filled' | 'filled' | 'cancelled' | 'rejected' | 'failed' | 'dry_run' | 'blocked';

interface OrderRow {
  id: number;
  symbol: string;
  side: 'buy' | 'sell';
  type: 'limit' | 'market';
  price: string | null;
  quantity: string | null;
  amount_krw: string | null;
  status: OrderStatus;
  blocked_by: string | null;
  source: 'manual' | 'signal' | 'auto';
  created_at: string;
}

interface PortfolioHolding {
  currency: string;
  symbol: string | null;
  qty: number;
  price: number;
  value_krw: number;
  open24h_krw: number;
  change_24h_pct: number | null;
  is_cash: boolean;
  entry_price?: number | null;
  pnl_pct?: number | null;
}

interface PortfolioData {
  total_krw: number;
  cash_krw: number;
  cash_pct: number;
  change_24h_krw: number;
  change_24h_pct: number;
  today_open_krw: number | null;
  today_change_krw: number | null;
  today_change_pct: number | null;
  holdings: PortfolioHolding[];
  updated_at: string;
}

// 자동 새로고침 주기 (ms)
const REFRESH_MS = 30_000;

export function Dashboard({ allowedSymbols, defaultSymbol }: Props) {
  const [portfolio, setPortfolio] = useState<PortfolioData | null>(null);
  const [portfolioError, setPortfolioError] = useState<string | null>(null);
  const [symbol, setSymbol] = useState<string>(defaultSymbol);
  const [interval, setInterval] = useState<Interval>('4h');
  const [ticker, setTicker] = useState<Ticker | null>(null);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [strategies, setStrategies] = useState<StrategyRow[]>([]);
  const [orders, setOrders]         = useState<OrderRow[]>([]);
  const [listTab, setListTab] = useState<'hold' | 'watch'>('hold');
  const [todaySignalCount, setTodaySignalCount] = useState<number>(0);
  const [lastFetchedAt, setLastFetchedAt] = useState<number | null>(null);
  const [, forceTick] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [watchSymbols, setWatchSymbols] = useState<string[]>(allowedSymbols);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [allSymbols, setAllSymbols] = useState<string[]>([]);
  const [pickerFilter, setPickerFilter] = useState('');

  // 관심 종목 DB 동기화
  useEffect(() => {
    fetch('/api/settings/watch-symbols')
      .then(r => r.json())
      .then(j => { if (j.ok) setWatchSymbols(j.symbols ?? []); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!pickerOpen || allSymbols.length > 0) return;
    fetch('/api/ticker/all')
      .then(r => r.json())
      .then(j => { if (j.ok) setAllSymbols(j.symbols ?? []); })
      .catch(() => {});
  }, [pickerOpen, allSymbols.length]);

  function saveWatchSymbols(symbols: string[]) {
    setWatchSymbols(symbols);
    fetch('/api/settings/watch-symbols', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbols }),
    }).catch(() => {});
  }

  // 자동 새로고침 + 상대 시각 표시용 tick
  useEffect(() => {
    const iv = window.setInterval(() => setReloadKey((k) => k + 1), REFRESH_MS);
    const tick = window.setInterval(() => forceTick((n) => n + 1), 10_000);
    return () => { window.clearInterval(iv); window.clearInterval(tick); };
  }, []);

  useEffect(() => {
    let alive = true;
    fetch('/api/strategies').then(r => r.json()).then(j => {
      if (alive && j.ok) setStrategies(j.strategies ?? []);
    }).catch(() => {});
    return () => { alive = false; };
  }, [reloadKey]);

  useEffect(() => {
    let alive = true;
    fetch('/api/orders?limit=20').then(r => r.json()).then(j => {
      if (alive && j.ok) setOrders(j.data ?? []);
    }).catch(() => {});
    return () => { alive = false; };
  }, [reloadKey]);

  useEffect(() => {
    let alive = true;
    fetch('/api/signals?limit=200').then(r => r.json()).then(j => {
      if (!alive || !j.ok) return;
      const todayKey = new Date().toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' });
      const count = (j.data as { created_at: string }[]).filter(s =>
        new Date(s.created_at).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }) === todayKey
      ).length;
      setTodaySignalCount(count);
    }).catch(() => {});
    return () => { alive = false; };
  }, [reloadKey]);

  useEffect(() => {
    let alive = true;
    setPortfolioError(null);
    fetch('/api/portfolio').then((r) => r.json()).then((j) => {
      if (!alive) return;
      if (j.ok) setPortfolio(j.data as PortfolioData);
      else setPortfolioError(j.error ?? 'unknown');
      setLastFetchedAt(Date.now());
    }).catch((e) => { if (alive) { setPortfolioError(String(e)); setLastFetchedAt(Date.now()); } });
    return () => { alive = false; };
  }, [reloadKey]);

  useEffect(() => {
    let alive = true;
    fetch(`/api/ticker?symbol=${encodeURIComponent(symbol)}`).then((r) => r.json()).then((j) => {
      if (alive && j.ok) setTicker(j.data as Ticker);
    }).catch(() => {});
    return () => { alive = false; };
  }, [symbol, reloadKey]);

  useEffect(() => {
    let alive = true;
    fetch(`/api/candles?symbol=${encodeURIComponent(symbol)}&interval=${interval}&count=120`)
      .then((r) => r.json()).then((j) => {
        if (alive && j.ok) setCandles(j.data as Candle[]);
      }).catch(() => {});
    return () => { alive = false; };
  }, [symbol, interval, reloadKey]);

  const isWhitelisted = (s: string) => watchSymbols.includes(s);

  const chipSymbols = useMemo(() => {
    const set = new Set<string>(watchSymbols);
    portfolio?.holdings.forEach((h) => { if (h.symbol) set.add(h.symbol); });
    return [...set];
  }, [watchSymbols, portfolio]);

  const ticker24hPct = ticker?.open24h && ticker.open24h > 0
    ? ((ticker.price - ticker.open24h) / ticker.open24h) * 100
    : null;

  return (
    <main style={{ display: 'grid', gridTemplateRows: 'auto auto auto auto auto auto auto auto auto' }}>

      {/* 상단 요약 */}
      <div style={sx.top}>
        <div style={sx.brand}>
          Trading<span style={{ color: 'var(--accent)' }}>·</span>Invest — swing · crypto
        </div>
        <div className="num" style={sx.total}>
          {portfolio ? fmtNum(portfolio.total_krw) : '-'}{' '}
          <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 500 }}>KRW</span>
        </div>
        <div style={sx.sub}>
          {portfolioError ? (
            <span style={{ fontSize: 12, color: 'var(--danger)' }}>
              잔고 조회 실패: {portfolioError.slice(0, 40)}
            </span>
          ) : portfolio ? (
            <>
              <span className="num" style={{ fontSize: 13, fontWeight: 600, color: pnlColor(portfolio.change_24h_pct) }}>
                {fmtPnl(portfolio.change_24h_pct)} (24h)
              </span>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                · 현금 <span className="num">{portfolio.cash_pct.toFixed(1)}%</span>
              </span>
              <span style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 'auto' }}>
                {formatRelativeTime(lastFetchedAt)}
              </span>
            </>
          ) : (
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>로딩...</span>
          )}
        </div>
        <button style={sx.refresh} aria-label="새로고침" onClick={() => setReloadKey((k) => k + 1)}>↻</button>
      </div>

      {/* 자동매매 상태 카드 */}
      <AutoTradingStatusCard portfolio={portfolio} strategies={strategies} orders={orders} todaySignalCount={todaySignalCount} />

      {/* 운용 전략 */}
      <ActiveStrategiesSection strategies={strategies} />

      {/* 최근 체결 타임라인 */}
      <RecentExecutionsSection orders={orders} />

      {/* 보유/관심 탭 */}
      <div style={sx.tabs}>
        <TabBtn label={`보유 ${portfolio?.holdings.filter((h) => !h.is_cash || h.qty > 0).length ?? '-'}`} active={listTab === 'hold'} onClick={() => setListTab('hold')} />
        <TabBtn label={`관심 ${watchSymbols.length}`} active={listTab === 'watch'} onClick={() => setListTab('watch')} />
      </div>

      {/* 리스트 */}
      <div style={{ background: 'var(--bg)', overflowY: 'auto' }}>
        {listTab === 'hold' ? (
          portfolio?.holdings.length
            ? portfolio.holdings.map((h) => (
                <HoldingRow
                  key={h.currency}
                  h={h}
                  isActive={h.symbol === symbol}
                  isWhitelisted={h.symbol ? isWhitelisted(h.symbol) : false}
                  onSelect={() => h.symbol && setSymbol(h.symbol)}
                />
              ))
            : portfolio && (
                <div style={{ padding: 20, textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
                  보유 자산이 없습니다.
                </div>
              )
        ) : (
          <>
            {/* 관심 종목 추가 버튼 */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
              <button
                onClick={() => { setPickerOpen(v => !v); setPickerFilter(''); }}
                style={{
                  fontSize: 12, fontWeight: 700, padding: '6px 14px', borderRadius: 20,
                  background: pickerOpen ? 'var(--bg3)' : 'rgba(99,102,241,.15)',
                  color: pickerOpen ? 'var(--muted)' : '#818cf8',
                  border: '1px solid ' + (pickerOpen ? 'var(--border2)' : 'rgba(99,102,241,.3)'),
                }}
              >{pickerOpen ? '닫기' : '+ 종목 추가'}</button>
            </div>

            {/* 심볼 피커 */}
            {pickerOpen && (
              <div style={{ background: 'var(--bg2)', borderBottom: '1px solid var(--border)' }}>
                <div style={{ padding: '8px 12px' }}>
                  <input
                    autoFocus
                    placeholder="심볼 검색 (예: BTC)"
                    value={pickerFilter}
                    onChange={e => setPickerFilter(e.target.value.toUpperCase())}
                    style={{
                      width: '100%', padding: '8px 12px', borderRadius: 8, fontSize: 13,
                      background: 'var(--bg3)', border: '1px solid var(--border2)', color: 'var(--text)',
                      boxSizing: 'border-box',
                    }}
                  />
                </div>
                <div style={{ maxHeight: 220, overflowY: 'auto' }}>
                  {allSymbols.length === 0 ? (
                    <div style={{ padding: '12px 16px', fontSize: 12, color: 'var(--muted)', textAlign: 'center' }}>로딩...</div>
                  ) : (
                    allSymbols
                      .filter(s => !watchSymbols.includes(s) && (pickerFilter === '' || s.includes(pickerFilter)))
                      .slice(0, 30)
                      .map(s => (
                        <button
                          key={s}
                          onClick={() => { saveWatchSymbols([...watchSymbols, s]); setPickerOpen(false); }}
                          style={{
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                            width: '100%', padding: '10px 16px', borderBottom: '1px solid var(--border)',
                            fontSize: 13, color: 'var(--text)', textAlign: 'left',
                          }}
                        >
                          <span style={{ fontWeight: 600 }}>{s.replace('KRW-', '')}</span>
                          <span style={{ fontSize: 11, color: '#818cf8' }}>+ 추가</span>
                        </button>
                      ))
                  )}
                </div>
              </div>
            )}

            {/* 관심 종목 리스트 */}
            {watchSymbols.map((s) => (
              <WatchRow
                key={s}
                symbol={s}
                active={s === symbol}
                onClick={() => setSymbol(s)}
                reloadKey={reloadKey}
                onRemove={() => saveWatchSymbols(watchSymbols.filter(w => w !== s))}
              />
            ))}
            {watchSymbols.length === 0 && !pickerOpen && (
              <div style={{ padding: 24, textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
                관심 종목이 없습니다. + 종목 추가를 눌러 추가하세요.
              </div>
            )}
          </>
        )}
      </div>

      {/* 차트 섹션 (우선순위 하위) */}
      <div style={sx.chartSection}>
        <div style={sx.chartHeader}>
          <span style={{ fontSize: 12, color: 'var(--muted)', letterSpacing: '.6px', textTransform: 'uppercase' }}>
            차트
          </span>
        </div>

        <div style={sx.chips}>
          {chipSymbols.map((s) => {
            const active = s === symbol;
            const wl = isWhitelisted(s);
            return (
              <button
                key={s}
                onClick={() => setSymbol(s)}
                style={{
                  ...sx.chip,
                  background: active ? '#2b3244' : 'var(--bg3)',
                  borderColor: active ? '#3d4458' : 'var(--border2)',
                  color: active ? '#fff' : 'var(--text)',
                }}
              >
                {s.replace('KRW-', '')}
                <span style={{
                  fontSize: 10, marginLeft: 6, padding: '1px 6px', borderRadius: 8,
                  background: 'rgba(0,0,0,.35)', color: wl ? '#22c55e' : 'var(--muted)',
                }}>
                  {wl ? '매매' : '조회'}
                </span>
              </button>
            );
          })}
        </div>

        <div style={sx.ivBar}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>{symbol}</div>
          {ticker24hPct !== null && (
            <span className="num" style={{ fontSize: 12, fontWeight: 600, color: pnlColor(ticker24hPct) }}>
              {fmtPnl(ticker24hPct)}
            </span>
          )}
          <div style={sx.ivs}>
            {(['1h', '4h', '1d'] as Interval[]).map((iv) => (
              <button
                key={iv}
                onClick={() => setInterval(iv)}
                style={{
                  ...sx.iv,
                  background: iv === interval ? '#2b3244' : 'transparent',
                  color: iv === interval ? '#fff' : 'var(--muted)',
                }}
              >{iv}</button>
            ))}
          </div>
          <div className="num" style={{ marginLeft: 'auto', fontSize: 15, fontWeight: 700 }}>
            {ticker ? fmtNum(ticker.price) : '-'}
          </div>
        </div>

        <div style={{ background: 'var(--bg)', borderBottom: '1px solid var(--border)', height: '32vh', minHeight: 200, maxHeight: 360 }}>
          <CandleChart data={candles} />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 2, background: 'var(--border)' }}>
          <KpiBox label="24h 고" value={ticker?.high24h ? fmtNum(ticker.high24h) : '-'} />
          <KpiBox label="24h 저" value={ticker?.low24h ? fmtNum(ticker.low24h) : '-'} />
          <KpiBox
            label="24h 거래량"
            value={ticker?.volume24h ? fmtNum(ticker.volume24h, 2) + ' ' + symbol.split('-')[1] : '-'}
          />
        </div>
      </div>

      <SafetyBar />
    </main>
  );
}

const EXECUTED_STATUSES: OrderStatus[] = ['accepted', 'filled', 'partially_filled', 'dry_run'];

function todayStart() {
  return kstTodayStart().getTime();
}

function AutoTradingStatusCard({ portfolio, strategies, orders, todaySignalCount }: {
  portfolio: PortfolioData | null;
  strategies: StrategyRow[];
  orders: OrderRow[];
  todaySignalCount: number;
}) {
  const todayPct = portfolio?.today_change_pct;
  const todayKrw = portfolio?.today_change_krw;
  const hasTodayData = todayPct != null && todayKrw != null;

  const todayValue = hasTodayData
    ? (<span style={{ color: pnlColor(todayPct), display: 'inline-block' }}>{fmtPnl(todayPct)}</span>)
    : '준비 중';

  const todaySub = hasTodayData
    ? `${todayKrw >= 0 ? '+' : ''}${fmtNum(Math.round(todayKrw))} KRW`
    : '오늘 첫 접속';

  const activeCount   = strategies.filter(s => s.enabled).length;
  const ts            = todayStart();
  const todayExecuted = orders.filter(o =>
    EXECUTED_STATUSES.includes(o.status) && new Date(o.created_at).getTime() >= ts,
  ).length;

  return (
    <section style={sx.card}>
      <div style={sx.cardHeader}>
        <span style={{ fontSize: 12, color: 'var(--muted)', letterSpacing: '.6px', textTransform: 'uppercase' }}>
          자동매매 상태
        </span>
      </div>
      <div style={sx.cardGrid}>
        <Stat label="활성 전략" value={String(activeCount)} />
        <Stat label="오늘 시그널" value={String(todaySignalCount)} />
        <Stat label="오늘 체결" value={String(todayExecuted)} />
        <Stat label="포트폴리오 오늘" value={todayValue} sub={todaySub} />
      </div>
    </section>
  );
}

function ActiveStrategiesSection({ strategies }: { strategies: StrategyRow[] }) {
  const active = strategies.filter(s => s.enabled);
  return (
    <section style={sx.card}>
      <div style={sx.cardHeader}>
        <span style={{ fontSize: 12, color: 'var(--muted)', letterSpacing: '.6px', textTransform: 'uppercase' }}>
          운용 전략
        </span>
        <Link href="/strategy" style={{ fontSize: 11, color: 'var(--muted)' }}>전략 관리 →</Link>
      </div>
      {active.length === 0 ? (
        <div style={{ padding: '14px 16px', fontSize: 12, color: 'var(--muted)', textAlign: 'center' }}>
          운용 중인 전략 없음 · 전략 탭에서 활성화
        </div>
      ) : (
        active.map(s => <ActiveStrategyItem key={s.id} strategy={s} />)
      )}
    </section>
  );
}

function ActiveStrategyItem({ strategy }: { strategy: StrategyRow }) {
  const r = strategy.stats.return7d;
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      padding: '10px 16px', borderTop: '1px solid var(--border)',
    }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 600 }}>{strategy.name}</div>
        <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' as const }}>
          {strategy.tags.slice(0, 2).map(t => (
            <span key={t} style={{
              fontSize: 10, padding: '2px 6px', borderRadius: 8,
              background: 'var(--bg3)', color: 'var(--muted)', border: '1px solid var(--border2)',
            }}>{t}</span>
          ))}
        </div>
      </div>
      <div style={{ textAlign: 'right' as const, flexShrink: 0 }}>
        <div className="num" style={{ fontSize: 13, fontWeight: 700, color: pnlColor(r) }}>
          {r >= 0 ? '+' : ''}{r.toFixed(1)}%
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
          시그널 {strategy.stats.signalCount}건
        </div>
      </div>
    </div>
  );
}

const ORDER_STATUS_META: Record<OrderStatus, { text: string; color: string; bg: string }> = {
  pending:          { text: '대기',     color: 'var(--muted)',   bg: 'var(--bg3)'              },
  accepted:         { text: '접수됨',   color: '#818cf8',        bg: 'rgba(99,102,241,.18)'    },
  partially_filled: { text: '부분체결', color: 'var(--accent)',  bg: 'rgba(245,158,11,.18)'    },
  filled:           { text: '체결됨',   color: 'var(--ok)',      bg: 'rgba(34,197,94,.18)'     },
  cancelled:        { text: '취소됨',   color: 'var(--muted)',   bg: 'var(--bg3)'              },
  rejected:         { text: '거부됨',   color: 'var(--down)',    bg: 'rgba(239,68,68,.15)'     },
  failed:           { text: '실패',     color: 'var(--down)',    bg: 'rgba(239,68,68,.15)'     },
  dry_run:          { text: '테스트',   color: 'var(--accent)',  bg: 'rgba(245,158,11,.15)'    },
  blocked:          { text: '차단됨',   color: 'var(--down)',    bg: 'rgba(239,68,68,.15)'     },
};

function fmtOrderAmount(o: OrderRow): string {
  if (o.amount_krw) return `₩${fmtNum(parseFloat(o.amount_krw))}`;
  if (o.quantity)   return `${parseFloat(o.quantity).toFixed(4)} ${o.symbol.split('-')[1]}`;
  if (o.price && o.quantity) return `₩${fmtNum(parseFloat(o.price) * parseFloat(o.quantity))}`;
  return '-';
}

function RecentExecutionsSection({ orders }: { orders: OrderRow[] }) {
  const display = orders.slice(0, 10);

  return (
    <section style={sx.card}>
      <div style={sx.cardHeader}>
        <span style={{ fontSize: 12, color: 'var(--muted)', letterSpacing: '.6px', textTransform: 'uppercase' }}>
          최근 주문
        </span>
        <Link href="/order" style={{ fontSize: 11, color: 'var(--muted)' }}>
          전체 보기 →
        </Link>
      </div>

      {display.length === 0 ? (
        <div style={{ padding: '16px 14px', textAlign: 'center', color: 'var(--muted)', fontSize: 12 }}>
          주문 이력 없음
        </div>
      ) : (
        display.map((o, i) => {
          const meta = ORDER_STATUS_META[o.status];
          return (
            <div key={o.id} style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '10px 14px', gap: 8,
              borderTop: i === 0 ? '1px solid var(--border)' : undefined,
              borderBottom: '1px solid var(--border)',
            }}>
              {/* Side + Symbol */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <span style={{
                  fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 6, flexShrink: 0,
                  background: o.side === 'buy' ? 'rgba(239,68,68,.18)' : 'rgba(59,130,246,.18)',
                  color: o.side === 'buy' ? 'var(--up)' : 'var(--down)',
                }}>{o.side === 'buy' ? '매수' : '매도'}</span>
                <span style={{ fontSize: 13, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {o.symbol.replace('KRW-', '')}
                </span>
              </div>

              {/* Amount + Status + Time */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <span className="num" style={{ fontSize: 12, color: 'var(--text)' }}>
                  {fmtOrderAmount(o)}
                </span>
                <span style={{
                  fontSize: 10, padding: '2px 6px', borderRadius: 8, fontWeight: 600,
                  color: meta.color, background: meta.bg,
                }}>{meta.text}</span>
                <span style={{ fontSize: 10, color: 'var(--muted)' }}>
                  {formatDateTimeKST(o.created_at)}
                </span>
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div style={{ background: 'var(--bg2)', padding: '12px 14px' }}>
      <div style={{ fontSize: 11, color: 'var(--muted)' }}>{label}</div>
      <div className="num" style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>{value}</div>
      {sub && <div className="num" style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

function KpiBox({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ background: 'var(--bg2)', padding: '10px 12px' }}>
      <div style={{ fontSize: 11, color: 'var(--muted)' }}>{label}</div>
      <div className="num" style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>{value}</div>
    </div>
  );
}

function TabBtn({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      style={{
        flex: 1, padding: '14px 0', fontSize: 14, fontWeight: 600,
        color: active ? 'var(--text)' : 'var(--muted)',
        borderBottom: `2px solid ${active ? 'var(--accent)' : 'transparent'}`,
      }}
    >{label}</button>
  );
}

function HoldingRow({
  h, isActive, isWhitelisted, onSelect,
}: {
  h: PortfolioHolding;
  isActive: boolean;
  isWhitelisted: boolean;
  onSelect: () => void;
}) {
  const title = h.is_cash ? 'KRW' : h.symbol ?? h.currency;
  const badge = h.is_cash
    ? null
    : isWhitelisted
      ? { label: '매매', color: '#22c55e', bg: '#133b2b' }
      : { label: '조회', color: '#8b93a7', bg: '#2b2f38' };

  return (
    <div
      onClick={!h.is_cash ? onSelect : undefined}
      style={{
        display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px',
        padding: '14px 16px 12px', borderBottom: '1px solid #20242f',
        minHeight: 72, alignItems: 'center', cursor: h.is_cash ? 'default' : 'pointer',
        background: isActive ? '#22293a' : 'transparent',
      }}
    >
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 14 }}>
          {title}
          {badge && (
            <span style={{
              fontSize: 10, padding: '2px 6px', borderRadius: 10,
              background: badge.bg, color: badge.color,
            }}>{badge.label}</span>
          )}
        </div>
        <div className="num" style={{ color: 'var(--muted)', fontSize: 11, marginTop: 2 }}>
          {h.is_cash ? fmtNum(h.qty) + ' KRW' : fmtNum(h.qty, 6) + ' ' + h.currency}
          {!h.is_cash && h.entry_price != null && h.entry_price > 0 && (
            <span style={{ marginLeft: 6, opacity: 0.7 }}>
              · 진입 ₩{fmtNum(Math.round(h.entry_price))}
            </span>
          )}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
        <div className="num" style={{ fontSize: 14, fontWeight: 600 }}>{fmtNum(h.value_krw)}</div>
        {!h.is_cash && h.pnl_pct != null && <PnlChip value={h.pnl_pct} />}
        {!h.is_cash && h.pnl_pct == null && h.change_24h_pct !== null && <PnlChip value={h.change_24h_pct} />}
      </div>
    </div>
  );
}

function WatchRow({ symbol, active, onClick, reloadKey, onRemove }: {
  symbol: string; active: boolean; onClick: () => void; reloadKey: number; onRemove: () => void;
}) {
  const [tk, setTk] = useState<Ticker | null>(null);
  useEffect(() => {
    let alive = true;
    fetch(`/api/ticker?symbol=${encodeURIComponent(symbol)}`).then((r) => r.json()).then((j) => {
      if (alive && j.ok) setTk(j.data as Ticker);
    }).catch(() => {});
    return () => { alive = false; };
  }, [symbol, reloadKey]);
  const change = tk?.open24h && tk.open24h > 0 ? ((tk.price - tk.open24h) / tk.open24h) * 100 : null;
  return (
    <div style={{ display: 'flex', alignItems: 'stretch', borderBottom: '1px solid #20242f', background: active ? '#22293a' : 'transparent' }}>
      <div
        onClick={onClick}
        style={{
          flex: 1, display: 'grid', gridTemplateColumns: '1fr auto', gap: '4px 12px',
          padding: '14px 16px 12px', minHeight: 72, alignItems: 'center', cursor: 'pointer',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 14 }}>
            {symbol}
            <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 10, background: '#133b2b', color: '#22c55e' }}>매매</span>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
          <div className="num" style={{ fontSize: 14, fontWeight: 600 }}>{tk ? fmtNum(tk.price) : '-'}</div>
          {change !== null && <PnlChip value={change} />}
        </div>
      </div>
      <button
        onClick={(e) => { e.stopPropagation(); onRemove(); }}
        style={{
          padding: '0 14px', fontSize: 16, color: 'var(--muted)',
          borderLeft: '1px solid var(--border)', flexShrink: 0,
        }}
        aria-label={`${symbol} 삭제`}
      >×</button>
    </div>
  );
}

const sx: Record<string, React.CSSProperties> = {
  top: {
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
    padding: '12px 16px', display: 'grid', gridTemplateColumns: '1fr auto',
    gap: '4px 12px', alignItems: 'center',
  },
  brand: { fontSize: 12, color: 'var(--muted)', letterSpacing: '.5px', gridColumn: '1/3' },
  total: { fontSize: 22, fontWeight: 700 },
  sub: { display: 'flex', gap: 10, fontSize: 12, color: 'var(--muted)', gridColumn: '1/2', alignItems: 'center' },
  refresh: {
    gridRow: '2/4', gridColumn: '2/3',
    width: 44, height: 44, borderRadius: 12,
    background: 'var(--bg3)', border: '1px solid var(--border2)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18,
  },

  card: { background: 'var(--bg2)', borderBottom: '1px solid var(--border)' },
  cardHeader: {
    padding: '10px 14px 6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
  },
  cardGrid: {
    display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 1,
    background: 'var(--border)', borderTop: '1px solid var(--border)',
  },

  tabs: { display: 'flex', background: 'var(--bg2)', borderBottom: '1px solid var(--border)', position: 'sticky', top: 0, zIndex: 5 },

  chartSection: { background: 'var(--bg)', borderTop: '1px solid var(--border)', minWidth: 0, overflow: 'hidden' },
  chartHeader: { padding: '10px 14px 6px' },
  chips: {
    display: 'flex', gap: 6, padding: '6px 12px 10px', overflowX: 'auto',
    background: 'var(--bg2)', borderBottom: '1px solid var(--border)',
    minWidth: 0,
  },
  chip: {
    flex: '0 0 auto', padding: '8px 14px', borderRadius: 999,
    border: '1px solid var(--border2)',
    fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', minHeight: 36,
  },
  ivBar: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: 'var(--bg2)' },
  ivs: { display: 'flex', gap: 4, background: 'var(--bg3)', padding: 3, borderRadius: 10 },
  iv: { padding: '8px 14px', borderRadius: 8, fontSize: 13, minWidth: 44, textAlign: 'center' },
};
