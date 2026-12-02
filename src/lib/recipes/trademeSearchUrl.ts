export const ROOT_MARKETPLACE_SEARCH_PATH = '/a/marketplace/search';

export function isRootMarketplaceSearchUrl(url: string): boolean {
  return new URL(url).pathname === ROOT_MARKETPLACE_SEARCH_PATH;
}

export function toLoadableSearchUrl(searchUrl: string): string {
  if (!isRootMarketplaceSearchUrl(searchUrl)) return searchUrl;
  const url = new URL(searchUrl);
  url.searchParams.delete('price_max');
  url.hash = '';
  return url.toString();
}
