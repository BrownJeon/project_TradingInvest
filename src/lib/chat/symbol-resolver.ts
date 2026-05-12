export interface ResolvedSymbol {
  symbol: string;
  name: string;
  matchedText: string;
}

const MAX_RESOLVED = 3;

/** 코인 심볼 정보 (코인원 주요 종목) */
const COIN_NAMES: Record<string, string> = {
  'KRW-BTC':  '비트코인',
  'KRW-ETH':  '이더리움',
  'KRW-SOL':  '솔라나',
  'KRW-XRP':  '리플',
  'KRW-DOGE': '도지코인',
  'KRW-ADA':  '에이다',
  'KRW-LINK': '체인링크',
  'KRW-ATOM': '코스모스',
  'KRW-DOT':  '폴카닷',
  'KRW-BCH':  '비트코인캐시',
  'KRW-AVAX': '아발란체',
  'KRW-HBAR': '헤데라',
  'KRW-ALGO': '알고랜드',
  'KRW-SAND': '샌드박스',
  'KRW-MANA': '디센트럴랜드',
  'KRW-ETC':  '이더리움클래식',
  'KRW-XLM':  '스텔라루멘',
  'KRW-TRX':  '트론',
  'KRW-NEAR': '니어프로토콜',
  'KRW-ARB':  '아비트럼',
  'KRW-OP':   '옵티미즘',
  'KRW-KAIA': '카이아',
  'KRW-NFT':  '에이피파이낸스',
  'KRW-VET':  '비체인',
  'KRW-ICP':  '인터넷컴퓨터',
  'KRW-AXS':  '엑시인피니티',
  'KRW-UNI':  '유니스왑',
  'KRW-APT':  '앱토스',
  'KRW-BABY': '바이낸스베이비도지',
};

/** 한국어 이름 → 심볼 역매핑 */
const NAME_TO_SYMBOL: Record<string, string> = Object.fromEntries(
  Object.entries(COIN_NAMES).map(([k, v]) => [v, k]),
);

/**
 * 사용자 텍스트에서 코인 심볼 자동 인식.
 *
 * 매칭 우선순위:
 *  1) KRW-XXX 형식 직접 언급
 *  2) 코인 영문 티커 (BTC, ETH, SOL …)
 *  3) 한국어 이름 (비트코인, 이더리움 …)
 */
export async function resolveSymbolsInText(text: string): Promise<ResolvedSymbol[]> {
  if (!text || text.trim().length === 0) return [];
  const result: ResolvedSymbol[] = [];
  const seen = new Set<string>();
  const push = (entry: ResolvedSymbol) => {
    if (seen.has(entry.symbol)) return;
    seen.add(entry.symbol);
    result.push(entry);
  };

  // 1) KRW-XXX 직접 언급
  const krwMatches = text.toUpperCase().match(/KRW-[A-Z]{1,10}/g) ?? [];
  for (const sym of krwMatches) {
    if (result.length >= MAX_RESOLVED) break;
    push({ symbol: sym, name: COIN_NAMES[sym] ?? sym.replace('KRW-', ''), matchedText: sym });
  }

  // 2) 영문 티커 (BTC, ETH … 단독)
  if (result.length < MAX_RESOLVED) {
    const tickerRe = /\b(BTC|ETH|SOL|XRP|DOGE|ADA|LINK|ATOM|DOT|BCH|AVAX|HBAR|ALGO|SAND|MANA|ETC|XLM|TRX|NEAR|ARB|OP|KAIA|VET|ICP|AXS|UNI|APT)\b/gi;
    const tickerMatches = text.match(tickerRe) ?? [];
    for (const t of tickerMatches) {
      if (result.length >= MAX_RESOLVED) break;
      const sym = `KRW-${t.toUpperCase()}`;
      if (COIN_NAMES[sym]) push({ symbol: sym, name: COIN_NAMES[sym], matchedText: t });
    }
  }

  // 3) 한국어 이름
  if (result.length < MAX_RESOLVED) {
    for (const [name, sym] of Object.entries(NAME_TO_SYMBOL)) {
      if (result.length >= MAX_RESOLVED) break;
      if (text.includes(name)) push({ symbol: sym, name, matchedText: name });
    }
  }

  return result;
}
