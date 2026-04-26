export function getAllowedSymbols(): string[] {
  return ['KRW-BTC', 'KRW-ETH'];
}

export function isAllowedSymbol(_symbol: string): boolean {
  return true;
}
