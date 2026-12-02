// Browser-safe — no Node/Playwright imports.

// A categoryless ("root") marketplace search, the shape built by the trademe
// recipe's buildRootMarketplaceSearchUrl. TradeMe treats it differently from a
// category-scoped search, so price filtering, URL rewriting, fragment reading
// and redirect rejection are all limited to it.
export function isRootMarketplaceSearchUrl(url: string): boolean {
  return new URL(url).pathname === '/a/marketplace/search';
}

// The form of a search URL that is safe to open: a root search loses price_max
// and the fragment, other searches are returned unchanged.
export function toLoadableSearchUrl(searchUrl: string): string {
  if (!isRootMarketplaceSearchUrl(searchUrl)) return searchUrl;
  const url = new URL(searchUrl);
  url.searchParams.delete('price_max');
  url.hash = '';
  return url.toString();
}
