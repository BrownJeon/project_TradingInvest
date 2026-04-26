import { getAllKrwTickers } from '@/lib/exchanges/coinone';

export const dynamic = 'force-dynamic';

/** 코인원 KRW 마켓 — 한국어 종목명 매핑(주요 코인). 누락 시 ticker 그대로 표시. */
const KO_NAME: Record<string, string> = {
  BTC: '비트코인',     ETH: '이더리움',     XRP: '리플',         SOL: '솔라나',
  ADA: '에이다',       AVAX: '아발란체',    DOT: '폴카닷',       LINK: '체인링크',
  MATIC: '폴리곤',     ATOM: '코스모스',    UNI: '유니스왑',     DOGE: '도지코인',
  LTC: '라이트코인',   BCH: '비트코인캐시', ETC: '이더리움클래식', NEAR: '니어프로토콜',
  APT: '앱토스',       ARB: '아비트럼',     OP: '옵티미즘',      TRX: '트론',
  XLM: '스텔라루멘',   VET: '비체인',       ALGO: '알고랜드',    SAND: '샌드박스',
  MANA: '디센트럴랜드', AXS: '엑시인피니티', THETA: '쎄타토큰',  FTM: '팬텀',
  HBAR: '헤데라',      ICP: '인터넷컴퓨터', SHIB: '시바이누',    AAVE: '에이브',
  MKR: '메이커',       SNX: '신세틱스',     CRV: '커브',         GRT: '더그래프',
  FIL: '파일코인',     EOS: '이오스',       ZIL: '질리카',       WAVES: '웨이브즈',
  BAT: '베이직어텐션', CHZ: '칠리즈',       ENJ: '엔진코인',     ONT: '온톨로지',
  KAVA: '카바',        XTZ: '테조스',       NEO: '네오',         DASH: '대시',
  ZEC: '지캐시',       QTUM: '퀀텀',        ICX: '아이콘',       OMG: '오미세고',
  SUI: '수이',         SEI: '세이',         TIA: '셀레스티아',   INJ: '인젝티브',
  RNDR: '렌더토큰',    PEPE: '페페',        BLUR: '블러',        FET: '페치',
};

export async function GET() {
  try {
    const tickers = await getAllKrwTickers();
    const symbols = tickers.map(t => t.symbol).sort();

    const meta: Record<string, string> = {};
    for (const sym of symbols) {
      const idx = sym.indexOf('-');
      const base = idx > 0 ? sym.slice(idx + 1) : sym;
      meta[sym] = KO_NAME[base] ?? base;
    }

    return Response.json({ ok: true, symbols, meta });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return Response.json({ ok: false, error }, { status: 500 });
  }
}
