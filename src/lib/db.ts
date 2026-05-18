import mysql from 'mysql2/promise';

let pool: mysql.Pool | null = null;
let setupPromise: Promise<void> | null = null;

function createPool(): mysql.Pool {
  return mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PWD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    // DB 서버가 Asia/Seoul(KST) 기준으로 운영되므로 mysql2 timezone을 KST로 맞춤.
    // mysql2가 DATETIME 값을 KST로 해석해 올바른 UTC Date 객체를 생성함.
    timezone: '+09:00',
  });
}

export function getPool(): mysql.Pool {
  if (!pool) {
    pool = createPool();
    ensureSetup().catch((e) => console.error('[db] setup failed:', e));
  }
  return pool;
}

export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseDelayMs = 200): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** i));
    }
  }
  throw lastErr;
}

export async function ping(): Promise<boolean> {
  try {
    const p = getPool();
    await withRetry(() => p.query('SELECT 1'));
    return true;
  } catch (e) {
    console.error('[db] ping failed:', e);
    return false;
  }
}

export function ensureSetup(): Promise<void> {
  if (!setupPromise) setupPromise = setupDB();
  return setupPromise;
}

async function setupDB(): Promise<void> {
  const p = pool ?? (pool = createPool());

  await p.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INT PRIMARY KEY AUTO_INCREMENT,
      exchange VARCHAR(16) NOT NULL,
      label VARCHAR(64) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_exchange_label (exchange, label)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS holdings (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      account_id INT NOT NULL,
      currency VARCHAR(16) NOT NULL,
      balance DECIMAL(36,18) NOT NULL DEFAULT 0,
      locked DECIMAL(36,18) NOT NULL DEFAULT 0,
      avg_buy_price DECIMAL(36,8) NULL,
      snapshot_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_account_snapshot (account_id, snapshot_at DESC),
      CONSTRAINT fk_holdings_account FOREIGN KEY (account_id) REFERENCES accounts(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(
    `INSERT IGNORE INTO accounts (exchange, label) VALUES ('coinone', 'default')`,
  );

  await p.query(`
    CREATE TABLE IF NOT EXISTS portfolio_snapshots (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      ts DATETIME NOT NULL,
      total_krw BIGINT NOT NULL,
      positions JSON NOT NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'hourly',
      INDEX idx_ts (ts DESC)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      account_id INT NOT NULL,
      client_order_id VARCHAR(64) NOT NULL,
      exchange_order_id VARCHAR(64) NULL,
      asset_class VARCHAR(16) NOT NULL DEFAULT 'crypto',
      symbol VARCHAR(32) NOT NULL,
      side ENUM('buy','sell') NOT NULL,
      type ENUM('limit','market') NOT NULL,
      price DECIMAL(36,8) NULL,
      quantity DECIMAL(36,18) NULL,
      amount_krw DECIMAL(18,2) NULL,
      status ENUM('pending','accepted','partially_filled','filled','cancelled','rejected','failed','dry_run','blocked') NOT NULL DEFAULT 'pending',
      blocked_by VARCHAR(32) NULL,
      source ENUM('manual','signal','auto') NOT NULL DEFAULT 'manual',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_client_order_id (client_order_id),
      INDEX idx_account_created (account_id, created_at DESC),
      INDEX idx_symbol_status (symbol, status),
      CONSTRAINT fk_orders_account FOREIGN KEY (account_id) REFERENCES accounts(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS executions (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      order_id BIGINT NOT NULL,
      price DECIMAL(36,8) NOT NULL,
      quantity DECIMAL(36,18) NOT NULL,
      fee DECIMAL(36,8) NOT NULL DEFAULT 0,
      executed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_order (order_id, executed_at DESC),
      CONSTRAINT fk_exec_order FOREIGN KEY (order_id) REFERENCES orders(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS trade_logs (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      order_id BIGINT NULL,
      event VARCHAR(32) NOT NULL,
      payload JSON NOT NULL,
      occurred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_occurred (occurred_at DESC),
      INDEX idx_order_event (order_id, event),
      CONSTRAINT fk_log_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS strategies (
      id                   VARCHAR(64) PRIMARY KEY,
      name                 VARCHAR(64)  NOT NULL,
      description          VARCHAR(255) NOT NULL DEFAULT '',
      tags                 JSON,
      enabled              TINYINT(1)   NOT NULL DEFAULT 0,
      backtest_interval_h  FLOAT        NOT NULL DEFAULT 6,
      last_backtest_at     DATETIME     NULL,
      next_backtest_at     DATETIME     NULL,
      backtest_running     TINYINT(1)   NOT NULL DEFAULT 0,
      last_backtest_result JSON         NULL,
      stats_cache          JSON         NULL,
      created_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at           DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Migrate backtest_interval_h from INT to FLOAT to support sub-hour intervals (e.g. 1 min = 1/60 h)
  await p.query(`
    ALTER TABLE strategies MODIFY COLUMN backtest_interval_h FLOAT NOT NULL DEFAULT 6
  `).catch(() => { /* already FLOAT or alter failed — non-fatal */ });

  await p.query(`
    CREATE TABLE IF NOT EXISTS system_config (
      \`key\`     VARCHAR(64) PRIMARY KEY,
      value      JSON        NOT NULL,
      updated_at DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const strategySeed = [
    {
      id: 'rsi-oversold-v1', name: 'RSI 역추세',
      description: 'RSI(14) 과매도 반등 매수 / 과매수 청산',
      tags: JSON.stringify(['RSI · MA20', '30m', 'KRW-BTC']),
      enabled: 1, backtest_interval_h: 0.25,
      last_backtest_at: new Date(Date.now() - 6 * 3600000),
      next_backtest_at: new Date(Date.now() + 6 * 3600000),
      last_backtest_result: JSON.stringify({ sharpe: 1.24, mdd: -8.2, winRate: 61.3, period: '90일' }),
      stats_cache: JSON.stringify({ return7d: 8.3, winRate: 64, signalCount: 11 }),
    },
    {
      id: 'ma-cross-v1', name: 'MA 골든크로스',
      description: 'MA5 > MA20 돌파 시 매수, 데드크로스 청산',
      tags: JSON.stringify(['MA5 · MA20', '1h', 'KRW-BTC · KRW-ETH']),
      enabled: 1, backtest_interval_h: 0.5,
      last_backtest_at: null, next_backtest_at: null,
      last_backtest_result: JSON.stringify({ sharpe: 0.87, mdd: -11.5, winRate: 55.0, period: '90일' }),
      stats_cache: JSON.stringify({ return7d: 3.1, winRate: 58, signalCount: 4 }),
    },
    {
      id: 'bb-breakout-v1', name: '볼린저 돌파',
      description: '밴드 상단 돌파 시 추세 추종',
      tags: JSON.stringify(['BB(20,2)', '30m', 'KRW-ETH']),
      enabled: 0, backtest_interval_h: 0.25,
      last_backtest_at: new Date(Date.now() - 3 * 86400000), next_backtest_at: null,
      last_backtest_result: null,
      stats_cache: JSON.stringify({ return7d: 0, winRate: 0, signalCount: 0 }),
    },
    {
      id: 'rsi-macd-reversal-v1', name: 'RSI+MACD 반전',
      description: 'RSI 상승 전환 + MACD 히스토그램 반등 + 양봉 — 모멘텀 반전 (공격적투자 전용)',
      tags: JSON.stringify(['RSI · MACD', '30m', 'aggressive']),
      enabled: 0, backtest_interval_h: 0.25,
      last_backtest_at: null, next_backtest_at: null,
      last_backtest_result: null,
      stats_cache: JSON.stringify({ return7d: 0, winRate: 0, signalCount: 0 }),
    },
    {
      id: 'bb-squeeze-expansion-v1', name: '볼린저 Squeeze 확장',
      description: '5봉 squeeze(width ≤ ATR×1.5) 직후 상단/하단 돌파 + 거래량 — 저변동→고변동 전환',
      tags: JSON.stringify(['BB · ATR · Volume', '30m', 'breakout']),
      enabled: 0, backtest_interval_h: 0.25,
      last_backtest_at: null, next_backtest_at: null,
      last_backtest_result: null,
      stats_cache: JSON.stringify({ return7d: 0, winRate: 0, signalCount: 0 }),
    },
    {
      id: 'rsi-divergence-v1', name: 'RSI 다이버전스',
      description: '가격 신저가/신고가 ↔ RSI 미동행 + 반전 봉 — 추세 약화 조기 포착 (공격적투자 전용)',
      tags: JSON.stringify(['RSI Divergence', '30m', 'aggressive']),
      enabled: 0, backtest_interval_h: 0.25,
      last_backtest_at: null, next_backtest_at: null,
      last_backtest_result: null,
      stats_cache: JSON.stringify({ return7d: 0, winRate: 0, signalCount: 0 }),
    },
    {
      id: 'triple-confirmation-v1', name: '3중 확인',
      description: 'RSI<35 + MACD bullish cross + 거래량 ×1.5 + 양봉 — 강한 합의 진입 (공격적투자 전용)',
      tags: JSON.stringify(['RSI · MACD · Volume', '30m', 'aggressive']),
      enabled: 0, backtest_interval_h: 0.25,
      last_backtest_at: null, next_backtest_at: null,
      last_backtest_result: null,
      stats_cache: JSON.stringify({ return7d: 0, winRate: 0, signalCount: 0 }),
    },
  ];

  for (const s of strategySeed) {
    await p.query(
      `INSERT IGNORE INTO strategies
       (id, name, description, tags, enabled, backtest_interval_h,
        last_backtest_at, next_backtest_at, last_backtest_result, stats_cache)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [s.id, s.name, s.description, s.tags, s.enabled, s.backtest_interval_h,
       s.last_backtest_at, s.next_backtest_at, s.last_backtest_result, s.stats_cache],
    );
  }

  for (const [key, val] of [
    ['backtest_period_days',   '90'],
    ['backtest_fee_pct',       '0.05'],
    ['backtest_slip_pct',      '0.10'],
    ['backtest_incl_inactive', 'false'],
  ] as [string, string][]) {
    await p.query('INSERT IGNORE INTO system_config (`key`, value) VALUES (?,?)', [key, val]);
  }

  await p.query(`
    CREATE TABLE IF NOT EXISTS signals (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      strategy_id VARCHAR(64) NULL,
      symbol VARCHAR(32) NOT NULL,
      side ENUM('buy','sell') NOT NULL,
      order_type ENUM('limit','market') NOT NULL,
      price DECIMAL(36,8) NULL,
      quantity DECIMAL(36,18) NULL,
      amount_krw DECIMAL(18,2) NOT NULL,
      reasoning TEXT NULL,
      indicators JSON NULL,
      status ENUM('pending','approved','rejected','auto_submitted','expired','superseded') NOT NULL DEFAULT 'pending',
      expires_at DATETIME NULL,
      consumed_order_id BIGINT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_signals_status (status, created_at DESC),
      INDEX idx_signals_symbol (symbol, created_at DESC),
      INDEX idx_signals_consumed (consumed_order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // ai_skipped 상태 추가 (기존 DB에도 적용, 중복 실행 무해)
  try {
    await p.query(`
      ALTER TABLE signals MODIFY COLUMN status
        ENUM('pending','approved','rejected','auto_submitted','expired','superseded','ai_skipped')
        NOT NULL DEFAULT 'pending'
    `);
  } catch { /* 이미 존재하는 경우 무시 */ }

  await p.query(`
    CREATE TABLE IF NOT EXISTS symbol_universe (
      id           BIGINT PRIMARY KEY AUTO_INCREMENT,
      refreshed_at DATETIME NOT NULL,
      profile      VARCHAR(20) NOT NULL,
      symbol       VARCHAR(32) NOT NULL,
      rank_pos     INT NOT NULL,
      score        DECIMAL(10,6) NOT NULL,
      vol_rank     INT NOT NULL,
      atr_pct      DECIMAL(8,4) NULL,
      score_detail JSON NULL,
      INDEX idx_universe_refresh (refreshed_at DESC, profile)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Phase 1B: tier 컬럼 추가 (StockInvest 역포팅) — core(시총 1~50, BTC/ETH 강제) / satellite(51~200) / speculative(외)
  try {
    await p.query(`
      ALTER TABLE symbol_universe
        ADD COLUMN tier ENUM('core','satellite','speculative') NOT NULL DEFAULT 'speculative' AFTER atr_pct
    `);
  } catch { /* 이미 존재 */ }

  // 종목별 변동성 → 적응형 interval 추천
  // ATR(14) / 종가 × 100 → atr_pct (percent 단위로 저장)
  // suggested_interval: 변동성 bucket 기준 (>=3% → 30m, <3% → 1h)
  await p.query(`
    CREATE TABLE IF NOT EXISTS symbol_volatility (
      symbol             VARCHAR(32) PRIMARY KEY,
      atr_pct            DECIMAL(8,4) NOT NULL,
      suggested_interval VARCHAR(8)   NOT NULL,
      sample_count       INT          NOT NULL DEFAULT 0,
      refreshed_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS backtests (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      strategy_id VARCHAR(64) NOT NULL,
      symbol VARCHAR(32) NOT NULL,
      interval_str VARCHAR(8) NOT NULL DEFAULT '1h',
      period_days INT NOT NULL,
      fee_pct DECIMAL(5,4) NOT NULL DEFAULT 0.0500,
      slip_pct DECIMAL(5,4) NOT NULL DEFAULT 0.1000,
      initial_krw BIGINT NOT NULL DEFAULT 1000000,
      status ENUM('running','done','failed') NOT NULL DEFAULT 'running',
      result JSON NULL,
      error TEXT NULL,
      started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finished_at DATETIME NULL,
      INDEX idx_bt_strategy (strategy_id, started_at DESC)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS strategy_improve_log (
      id                BIGINT     PRIMARY KEY AUTO_INCREMENT,
      run_at            DATETIME   NOT NULL DEFAULT CURRENT_TIMESTAMP,
      lookback_hours    INT        NOT NULL DEFAULT 24,
      analysis_json     JSON       NOT NULL,
      improvements_json JSON       NOT NULL,
      applied           TINYINT(1) NOT NULL DEFAULT 0,
      INDEX idx_run_at (run_at DESC)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

export async function getAccountId(exchange: string, label = 'default'): Promise<number> {
  const p = getPool();
  const [rows] = await p.query<mysql.RowDataPacket[]>(
    'SELECT id FROM accounts WHERE exchange=? AND label=? LIMIT 1',
    [exchange, label],
  );
  const row = rows[0];
  if (!row) throw new Error(`account not found: ${exchange}/${label}`);
  return Number(row.id);
}
