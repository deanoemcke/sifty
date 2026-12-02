import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Listing, ProviderCooldownStore } from '../../lib/recipes/base';
import { isRootMarketplaceSearchUrl } from '../../lib/recipes/trademeSearchUrl';
import { aiJSON } from '../ai';
import { closeAllPooledBrowsersAsync } from '../browserPool';
import { ROOT_SEARCH_COMBINED_RESULT_THRESHOLD, ROOT_SEARCH_RESULT_THRESHOLD } from '../constants';
import {
  type CategoryLegacyPathRow,
  type CategoryWithEmbeddingRow,
  getDb,
  stmtGetAllCategoriesWithEmbeddings,
  stmtGetCategoryLegacyPath,
} from '../db';
import { EMBEDDING_MODEL_TAG, embedTextAsync, floatsToBuffer } from '../embeddings';
import {
  buildListing,
  buildPhotosFromUrls,
  buildRootMarketplaceSearchUrl,
  buildTrademeUrl,
  extractImplicitFilters,
  fetchSearchPage1Async,
  fetchSingleListingDetailAsync,
  mapReserveState,
  PAGER_CLICK_TIMEOUT_MS,
  PAGER_NEXT_SELECTOR,
  PAGINATION_MAX_DURATION_MS,
  parseListingDetailResponse,
  parseSearchApiResponse,
  parseTradeMeDate,
  trademeRecipe,
} from './trademe';
import type { DiscoverEntry } from './trademeCategoryResolver';

// `applyAiJsonResult` is left as the real implementation (not mocked) so these tests
// exercise the actual orchestration logic — unwrapping an ok result, or marking the
// cooldown store and throwing for a rate-limited one — with only `aiJSON` faked.
vi.mock('../ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ai')>();
  return { ...actual, aiJSON: vi.fn() };
});
vi.mock('../db', () => ({
  getDb: vi.fn(),
  stmtGetAllCategoriesWithEmbeddings: vi.fn(),
  stmtGetCategoryLegacyPath: vi.fn(),
}));
// Only `embedTextAsync` is faked — `cosineSimilarity` stays real so the shortlist
// ranking exercised by these tests is the actual implementation.
vi.mock('../embeddings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../embeddings')>();
  return { ...actual, embedTextAsync: vi.fn() };
});

// ── Playwright mock for quickSearch integration tests ─────────────────────────

const {
  getNextPage,
  resetPageQueue,
  makeDetailPage,
  browserSessionTracker,
  PROBE_FETCH_FAILURE,
  clickThroughScript,
  CLICK_NO_RESPONSE,
  CLICK_THROWS,
  delayedClickResponse,
  getLastClickThroughPageListenerCount,
  getLastClickThroughPageClickCalls,
  redirectedToHomePage,
  loadedPageUrls,
} = vi.hoisted(() => {
  const queue: unknown[] = [];
  // Sentinel pushed into the page queue (via resetPageQueue) to simulate a network/timeout
  // failure on the next page.goto() call, rather than a successful-but-empty response.
  const PROBE_FETCH_FAILURE = Symbol('probe-fetch-failure');
  // click() resolves but never triggers a matching /v1/search response — models a real
  // click landing without the SPA firing its XHR, so waitForSearchApiResponseAsync's own
  // 12s timeout is what eventually resolves it empty.
  const CLICK_NO_RESPONSE = Symbol('click-no-response');
  // click() itself rejects — models a missing/unclickable pager link.
  const CLICK_THROWS = Symbol('click-throws');

  // click() resolves with a genuine matching response, but only after `delayMs`
  // of (fake-timer) wall-clock time — models a page that keeps working, just
  // slowly, so tests can drive the pagination-deadline check without also
  // tripping the unrelated "no response" stop condition.
  function delayedClickResponse(data: unknown, delayMs: number) {
    return { __delayedResponseData: data, __delayMs: delayMs };
  }

  // Wraps a sequence of per-call outcomes (page-1 goto() data, then one entry per
  // subsequent click()) so getNextPage() can build a single continuous page object
  // instead of the flat one-shot pages makePage() returns — matching runQuickSearchAsync's
  // post-fix shape of one tab reused across every page via clicking, not one tab per page.
  function clickThroughScript(...steps: unknown[]) {
    return { __clickThroughSteps: steps };
  }

  // Tracks the most recently constructed click-through page's live `response`
  // listener count, so tests can assert that a cancelled
  // waitForSearchApiResponseAsync() call actually unregisters its listener
  // (via page.off) immediately, rather than leaving it registered until its
  // internal 12s timeout eventually fires.
  let lastClickThroughPageHandlers: Array<(r: unknown) => void> | null = null;
  // Tracks every page.click(selector, options) call made against the most
  // recently constructed click-through page, so tests can assert the
  // pagination loop calls click() with the real PAGER_NEXT_SELECTOR /
  // PAGER_CLICK_TIMEOUT_MS values — a mock that swallowed its arguments
  // couldn't fail a test on a typo'd selector or dropped timeout.
  let lastClickThroughPageClickCalls: Array<{ selector: string; options?: unknown }> = [];

  const loadedUrls: string[] = [];

  // The live search API request carries the loaded page's own query string.
  function searchApiUrlFor(pageUrl: string) {
    return `https://api.trademe.co.nz/v1/search/general.json${new URL(pageUrl).search}`;
  }

  // Models TradeMe redirecting a search to the home page, whose API request
  // carries none of the original query.
  function redirectedToHomePage(data: unknown) {
    return { __redirectedData: data };
  }

  function makeClickThroughPage(steps: unknown[]) {
    let stepIndex = 0;
    let loadedPageUrl = '';
    const handlers: Array<(r: unknown) => void> = [];
    lastClickThroughPageHandlers = handlers;
    lastClickThroughPageClickCalls = [];
    const fireResponse = (data: unknown) => {
      const response = {
        url: () => searchApiUrlFor(loadedPageUrl),
        status: () => 200,
        json: async () => data,
      };
      for (const h of [...handlers]) h(response);
    };
    const consumeStep = async () => {
      const step = steps[stepIndex++];
      if (step === CLICK_THROWS) throw new Error('pager link not found');
      if (step === CLICK_NO_RESPONSE) return;
      if (step && typeof step === 'object' && '__delayMs' in step) {
        const { __delayedResponseData, __delayMs } = step as {
          __delayedResponseData: unknown;
          __delayMs: number;
        };
        await new Promise((resolve) => setTimeout(resolve, __delayMs));
        fireResponse(__delayedResponseData ?? {});
        return;
      }
      fireResponse(step ?? {});
    };
    return {
      on: (_: string, h: (r: unknown) => void) => {
        handlers.push(h);
      },
      off: (_: string, h: (r: unknown) => void) => {
        const index = handlers.indexOf(h);
        if (index !== -1) handlers.splice(index, 1);
      },
      goto: async (pageUrl: string) => {
        loadedUrls.push(pageUrl);
        loadedPageUrl = pageUrl;
        return consumeStep();
      },
      click: async (selector: string, options?: unknown) => {
        lastClickThroughPageClickCalls.push({ selector, options });
        return consumeStep();
      },
      close: async () => {},
    };
  }

  // Tracks how many browser contexts are live at once, so tests can assert
  // that concurrent quick searches do (or don't) stack overlapping sessions.
  // Counted at the context level rather than chromium.launch() — quick search
  // and deep search now share one pooled browser (see browserPool.ts), so a
  // fresh context per call is the real per-session resource, not a fresh browser.
  const browserSessionTracker = {
    activeCount: 0,
    maxActiveCount: 0,
    reset() {
      this.activeCount = 0;
      this.maxActiveCount = 0;
    },
  };

  function makePage(data: unknown, redirectApiUrl?: string) {
    const handlers: Array<(r: unknown) => void> = [];
    return {
      on: (_: string, h: (r: unknown) => void) => {
        handlers.push(h);
      },
      off: () => {},
      goto: async (pageUrl: string) => {
        loadedUrls.push(pageUrl);
        const response = {
          url: () => redirectApiUrl ?? searchApiUrlFor(pageUrl),
          status: () => 200,
          json: async () => data,
        };
        for (const h of [...handlers]) h(response);
      },
      close: async () => {},
    };
  }

  // Configurable detail-endpoint mock for fetchSingleListingDetailAsync tests —
  // unlike makePage (fixed to the search endpoint), url/status/respond are tunable
  // per test so the same factory covers the happy path, non-200, and no-response cases.
  function makeDetailPage(
    options: {
      data?: unknown;
      url?: string;
      status?: number;
      respond?: boolean;
      jsonError?: boolean;
    } = {}
  ) {
    const handlers: Array<(r: unknown) => void> = [];
    return {
      on: (_: string, h: (r: unknown) => void) => {
        handlers.push(h);
      },
      off: () => {},
      goto: async () => {
        if (options.respond === false) return;
        const response = {
          url: () => options.url ?? 'https://api.trademe.co.nz/v1/listings/12345.json',
          status: () => options.status ?? 200,
          json: async () => {
            if (options.jsonError) throw new SyntaxError('Unexpected end of JSON input');
            return options.data ?? {};
          },
        };
        for (const h of [...handlers]) h(response);
      },
    };
  }

  function makeFailingPage() {
    return {
      on: () => {},
      off: () => {},
      goto: async () => {
        throw new Error('net::ERR_CONNECTION_TIMED_OUT');
      },
      close: async () => {},
    };
  }

  return {
    getNextPage: () => {
      const next = queue.shift();
      if (next === PROBE_FETCH_FAILURE) return makeFailingPage();
      if (next && typeof next === 'object' && '__clickThroughSteps' in next) {
        return makeClickThroughPage(
          (next as { __clickThroughSteps: unknown[] }).__clickThroughSteps
        );
      }
      if (next && typeof next === 'object' && '__redirectedData' in next) {
        return makePage(next.__redirectedData, 'https://api.trademe.co.nz/v1/search/general.json');
      }
      return makePage(next ?? {});
    },
    resetPageQueue: (...items: unknown[]) => {
      queue.splice(0, queue.length, ...items);
    },
    makeDetailPage,
    browserSessionTracker,
    PROBE_FETCH_FAILURE,
    clickThroughScript,
    CLICK_NO_RESPONSE,
    CLICK_THROWS,
    delayedClickResponse,
    getLastClickThroughPageListenerCount: () => lastClickThroughPageHandlers?.length ?? 0,
    getLastClickThroughPageClickCalls: () => lastClickThroughPageClickCalls,
    redirectedToHomePage,
    loadedPageUrls: loadedUrls,
  };
});

vi.mock('playwright', () => ({
  chromium: {
    launch: async () => ({
      newContext: async () => {
        browserSessionTracker.activeCount++;
        browserSessionTracker.maxActiveCount = Math.max(
          browserSessionTracker.maxActiveCount,
          browserSessionTracker.activeCount
        );
        return {
          newPage: async () => getNextPage(),
          close: async () => {
            browserSessionTracker.activeCount--;
          },
        };
      },
      close: async () => {},
      isConnected: () => true,
    }),
  },
}));

// The real `enqueue` (per-domain `ConcurrencyQueue`, trademe.co.nz capped at 3 —
// see `src/lib/queue.ts`) is used as-is, wrapped only to record which URLs are
// routed through it. A plain passthrough mock would make a bypassed limiter
// indistinguishable from a working one, and pagination already nests enqueue
// calls inside the outer quick-search task, so a hand-rolled full-serialization
// mock (concurrency 1) would deadlock — the real bounded queue handles that
// nesting correctly because it isn't a hand-rolled chain of ordering.
const { enqueuedUrls } = vi.hoisted(() => ({ enqueuedUrls: [] as string[] }));

vi.mock('../../lib/queue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/queue')>();
  function trackingEnqueue<T>(url: string, asyncTask: () => Promise<T>): Promise<T> {
    enqueuedUrls.push(url);
    return actual.enqueue(url, asyncTask);
  }
  return { ...actual, enqueue: trackingEnqueue };
});

// browserPool.ts's `pools` map is module-level state shared by every test in
// this file (vitest isolates module state *between* files, not between `it()`
// blocks within one file) — `getSharedBrowserAsync` is always called with the
// fixed key 'trademe', so without this reset the first quickSearchAsync test
// to run would seed the pool and every later test in this file would silently
// reuse that cached browser and its accumulating use-count instead of getting
// a fresh one.
beforeEach(async () => {
  await closeAllPooledBrowsersAsync();
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function _makeListing(overrides: Partial<Listing> = {}): Listing {
  const { source = 'trademe', ...restOverrides } = overrides;
  return {
    source,
    title: 'MacBook Pro 14" 2021 M1 Pro 16GB',
    price: 1500,
    location: 'Auckland City, Auckland',
    url: 'https://www.trademe.co.nz/a/marketplace/computers/laptops/laptops/apple/listing/12345',
    isAuction: true,
    relevance: 0,
    ...restOverrides,
  };
}

// Keep the listing helper available for future use
_makeListing;

// ── computeAlertFingerprint ───────────────────────────────────────────────────

describe('trademeRecipe.computeAlertFingerprint', () => {
  it('is the same when only the price differs — auction bids changing must not re-trigger a "new listing" alert', () => {
    const a = _makeListing({ price: 50 });
    const b = _makeListing({ price: 75 });
    expect(trademeRecipe.computeAlertFingerprint(a)).toBe(trademeRecipe.computeAlertFingerprint(b));
  });

  it('differs when thumbnailUrl differs', () => {
    const a = _makeListing({ thumbnailUrl: 'https://trademe.tmcdn.co.nz/photoserver/full/1.jpg' });
    const b = _makeListing({ thumbnailUrl: 'https://trademe.tmcdn.co.nz/photoserver/full/2.jpg' });
    expect(trademeRecipe.computeAlertFingerprint(a)).not.toBe(
      trademeRecipe.computeAlertFingerprint(b)
    );
  });

  it('is the same for a listing relisted under a different URL id', () => {
    const original = _makeListing({ url: 'https://example.com/marketplace/listing/111' });
    const relisted = _makeListing({ url: 'https://example.com/marketplace/listing/999' });
    expect(trademeRecipe.computeAlertFingerprint(original)).toBe(
      trademeRecipe.computeAlertFingerprint(relisted)
    );
  });
});

// ── buildListing ──────────────────────────────────────────────────────────────

describe('buildListing', () => {
  const baseRaw = {
    title: 'MacBook Pro 14"',
    priceDisplay: '$1,500',
    suburb: 'Auckland City',
    region: 'Auckland',
    canonicalPath: '/marketplace/computers/laptops/laptops/apple/listing/99999',
    pictureHref: 'https://trademe.tmcdn.co.nz/photoserver/thumb/123.jpg',
    isBuyNowOnly: false,
    hasBuyNow: false,
  };

  it('builds a Listing from a valid RawApiItem', () => {
    const listing = buildListing(baseRaw);
    expect(listing).not.toBeNull();
    expect(listing?.title).toBe('MacBook Pro 14"');
    expect(listing?.price).toBe(1500);
    expect(listing?.location).toBe('Auckland City, Auckland');
    expect(listing?.url).toBe(
      'https://www.trademe.co.nz/a/marketplace/computers/laptops/laptops/apple/listing/99999'
    );
    expect(listing?.thumbnailUrl).toBe('https://trademe.tmcdn.co.nz/photoserver/full/123.jpg');
    expect(listing?.isAuction).toBe(true);
  });

  it('returns null when title is empty', () => {
    expect(buildListing({ ...baseRaw, title: '' })).toBeNull();
  });

  it('returns null when canonicalPath is empty', () => {
    expect(buildListing({ ...baseRaw, canonicalPath: '' })).toBeNull();
  });

  it('returns null price when priceDisplay is empty', () => {
    const listing = buildListing({ ...baseRaw, priceDisplay: '' });
    expect(listing?.price).toBeNull();
  });

  it('falls back to "Unknown" location when suburb and region are absent', () => {
    const listing = buildListing({ ...baseRaw, suburb: undefined, region: undefined });
    expect(listing?.location).toBe('Unknown');
  });

  it('uses region alone when suburb is absent', () => {
    const listing = buildListing({ ...baseRaw, suburb: undefined });
    expect(listing?.location).toBe('Auckland');
  });

  it('omits thumbnailUrl when pictureHref is absent', () => {
    const listing = buildListing({ ...baseRaw, pictureHref: undefined });
    expect(listing?.thumbnailUrl).toBeUndefined();
  });

  it('sets source to trademe', () => {
    const listing = buildListing(baseRaw);
    expect(listing?.source).toBe('trademe');
  });

  it('defaults relevance to 0 — unscored until the AI filter runs', () => {
    const listing = buildListing(baseRaw);
    expect(listing?.relevance).toBe(0);
  });

  it('sets isAuction false when isBuyNowOnly is true', () => {
    const listing = buildListing({ ...baseRaw, isBuyNowOnly: true, hasBuyNow: true });
    expect(listing?.isAuction).toBe(false);
  });

  it('sets isAuction true when isBuyNowOnly is false', () => {
    const listing = buildListing({ ...baseRaw, isBuyNowOnly: false, hasBuyNow: false });
    expect(listing?.isAuction).toBe(true);
  });

  it('sets buyNowPrice when hasBuyNow is true', () => {
    const listing = buildListing({ ...baseRaw, hasBuyNow: true, buyNowPrice: 2000 });
    expect(listing?.buyNowPrice).toBe(2000);
  });

  it('omits buyNowPrice when hasBuyNow is false', () => {
    const listing = buildListing({ ...baseRaw, hasBuyNow: false });
    expect(listing).not.toHaveProperty('buyNowPrice');
  });

  it('maps reserveState via mapReserveState', () => {
    const listing = buildListing({ ...baseRaw, reserveState: 1 });
    expect(listing?.reserveStatus).toBe('MET');
  });

  it('always sets reserveStatus even when reserveState is absent', () => {
    const listing = buildListing(baseRaw);
    expect(listing?.reserveStatus).toBe('NONE');
  });

  it('sets startDate/endDate when present on raw', () => {
    const listing = buildListing({
      ...baseRaw,
      startDate: '/Date(1782954111747)/',
      endDate: '/Date(1783954111747)/',
    });
    expect(listing?.startDate).toBe(new Date(1782954111747).toISOString());
    expect(listing?.endDate).toBe(new Date(1783954111747).toISOString());
  });

  it('omits startDate/endDate when absent on raw', () => {
    const listing = buildListing(baseRaw);
    expect(listing).not.toHaveProperty('startDate');
    expect(listing).not.toHaveProperty('endDate');
  });

  it('sets categoryPath when present', () => {
    const listing = buildListing({ ...baseRaw, categoryPath: 'Computers/Laptops' });
    expect(listing?.categoryPath).toBe('Computers/Laptops');
  });

  it('omits categoryPath when absent', () => {
    const listing = buildListing(baseRaw);
    expect(listing).not.toHaveProperty('categoryPath');
  });

  it('sets photos via buildPhotosFromUrls when photoUrls present', () => {
    const listing = buildListing({
      ...baseRaw,
      photoUrls: ['https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg'],
    });
    expect(listing?.photos).toEqual([
      {
        thumbnailUrl: 'https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg',
        fullSizeUrl: 'https://trademe.tmcdn.co.nz/photoserver/full/1.jpg',
      },
    ]);
  });

  it('omits photos when photoUrls absent', () => {
    const listing = buildListing(baseRaw);
    expect(listing).not.toHaveProperty('photos');
  });

  it('sets shippingCost when present', () => {
    const listing = buildListing({ ...baseRaw, shippingCost: 15 });
    expect(listing?.shippingCost).toBe(15);
  });

  it('omits shippingCost when absent', () => {
    const listing = buildListing(baseRaw);
    expect(listing).not.toHaveProperty('shippingCost');
  });

  it('sets seller when memberId present', () => {
    const listing = buildListing({ ...baseRaw, memberId: 42, isSuperSeller: true });
    expect(listing?.seller).toEqual({ memberId: 42, isTopSeller: true });
  });

  it('defaults isTopSeller to false when isSuperSeller absent', () => {
    const listing = buildListing({ ...baseRaw, memberId: 42 });
    expect(listing?.seller).toEqual({ memberId: 42, isTopSeller: false });
  });

  it('omits seller when memberId absent', () => {
    const listing = buildListing(baseRaw);
    expect(listing).not.toHaveProperty('seller');
  });
});

// ── parseSearchApiResponse ────────────────────────────────────────────────────

describe('parseSearchApiResponse', () => {
  const baseItem = {
    Title: 'MacBook Pro 14"',
    PriceDisplay: '$1,500',
    Region: 'Auckland',
    Suburb: 'Auckland City',
    CanonicalPath: '/marketplace/computers/laptops/laptops/apple/listing/99999',
    PictureHref: 'https://trademe.tmcdn.co.nz/photoserver/thumb/123.jpg',
  };

  it('maps fields correctly', () => {
    const { listings } = parseSearchApiResponse({ List: [baseItem], TotalCount: 1, PageSize: 56 });
    expect(listings).toHaveLength(1);
    expect(listings[0].title).toBe('MacBook Pro 14"');
    expect(listings[0].price).toBe(1500);
    expect(listings[0].location).toBe('Auckland City, Auckland');
    expect(listings[0].url).toBe(
      'https://www.trademe.co.nz/a/marketplace/computers/laptops/laptops/apple/listing/99999'
    );
    expect(listings[0].thumbnailUrl).toBe('https://trademe.tmcdn.co.nz/photoserver/full/123.jpg');
  });

  it('reads TotalCount and PageSize', () => {
    const result = parseSearchApiResponse({ List: [baseItem], TotalCount: 93, PageSize: 22 });
    expect(result.totalCount).toBe(93);
    expect(result.pageSize).toBe(22);
  });

  it('falls back to list length when PageSize is missing', () => {
    const items = [baseItem, { ...baseItem, Title: 'MacBook Air' }];
    const result = parseSearchApiResponse({ List: items, TotalCount: 2 });
    expect(result.pageSize).toBe(2);
  });

  it('filters out items missing title or URL', () => {
    const { listings } = parseSearchApiResponse({
      List: [baseItem, { ...baseItem, Title: '' }, { ...baseItem, CanonicalPath: '' }],
      TotalCount: 3,
      PageSize: 56,
    });
    expect(listings).toHaveLength(1);
  });

  it('handles empty list', () => {
    const result = parseSearchApiResponse({ List: [], TotalCount: 0, PageSize: 56 });
    expect(result.listings).toHaveLength(0);
    expect(result.totalCount).toBe(0);
  });

  it('handles missing List gracefully', () => {
    const result = parseSearchApiResponse({ TotalCount: 0 });
    expect(result.listings).toHaveLength(0);
  });

  it('joins Suburb and Region with comma', () => {
    const { listings } = parseSearchApiResponse({ List: [baseItem], TotalCount: 1, PageSize: 56 });
    expect(listings[0].location).toBe('Auckland City, Auckland');
  });

  it('falls back to Region alone when Suburb is missing', () => {
    const item = { ...baseItem, Suburb: undefined };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].location).toBe('Auckland');
  });

  it('maps IsBuyNowOnly to isAuction=false', () => {
    const item = { ...baseItem, IsBuyNowOnly: true, HasBuyNow: true };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].isAuction).toBe(false);
  });

  it('maps HasBuyNow + BuyNowPrice', () => {
    const item = { ...baseItem, HasBuyNow: true, BuyNowPrice: 2000 };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].buyNowPrice).toBe(2000);
  });

  it('maps ReserveState via mapReserveState', () => {
    const item = { ...baseItem, ReserveState: 2 };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].reserveStatus).toBe('NOT_MET');
  });

  it('maps StartDate/EndDate through parseTradeMeDate', () => {
    const item = {
      ...baseItem,
      StartDate: '/Date(1782954111747)/',
      EndDate: '/Date(1783954111747)/',
    };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].startDate).toBe(new Date(1782954111747).toISOString());
    expect(listings[0].endDate).toBe(new Date(1783954111747).toISOString());
  });

  it('maps CategoryPath', () => {
    const item = { ...baseItem, CategoryPath: 'Computers/Laptops' };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].categoryPath).toBe('Computers/Laptops');
  });

  it('maps PhotoUrls via buildPhotosFromUrls', () => {
    const item = {
      ...baseItem,
      PhotoUrls: ['https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg'],
    };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].photos).toEqual([
      {
        thumbnailUrl: 'https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg',
        fullSizeUrl: 'https://trademe.tmcdn.co.nz/photoserver/full/1.jpg',
      },
    ]);
  });

  it('maps MemberId/IsSuperSeller to seller', () => {
    const item = { ...baseItem, MemberId: 42, IsSuperSeller: true };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].seller).toEqual({ memberId: 42, isTopSeller: true });
  });

  it('maps ShippingDetails.SuggestedShipping.Price to shippingCost', () => {
    const item = {
      ...baseItem,
      ShippingDetails: { SuggestedShipping: { Price: 12.5 } },
    };
    const { listings } = parseSearchApiResponse({ List: [item], TotalCount: 1, PageSize: 56 });
    expect(listings[0].shippingCost).toBe(12.5);
  });

  it('omits shippingCost when ShippingDetails is absent', () => {
    const { listings } = parseSearchApiResponse({ List: [baseItem], TotalCount: 1, PageSize: 56 });
    expect(listings[0]).not.toHaveProperty('shippingCost');
  });
});

// ── mapReserveState ───────────────────────────────────────────────────────────

describe('mapReserveState', () => {
  it('maps undefined to NONE', () => {
    expect(mapReserveState(undefined)).toBe('NONE');
  });
  it('maps 1 to MET', () => {
    expect(mapReserveState(1)).toBe('MET');
  });
  it('maps 2 to NOT_MET', () => {
    expect(mapReserveState(2)).toBe('NOT_MET');
  });
  it('maps 3 (buy-now-only) to UNKNOWN', () => {
    expect(mapReserveState(3)).toBe('UNKNOWN');
  });
  it('maps an unrecognized number to UNKNOWN', () => {
    expect(mapReserveState(99)).toBe('UNKNOWN');
  });
});

// ── parseTradeMeDate ──────────────────────────────────────────────────────────

describe('parseTradeMeDate', () => {
  it('parses a valid wire string to a matching ISO string', () => {
    expect(parseTradeMeDate('/Date(1782954111747)/')).toBe(new Date(1782954111747).toISOString());
  });
  it('returns undefined for a malformed string', () => {
    expect(parseTradeMeDate('not a date')).toBeUndefined();
  });
  it('returns undefined for undefined input', () => {
    expect(parseTradeMeDate(undefined)).toBeUndefined();
  });
  it('returns undefined for an empty string', () => {
    expect(parseTradeMeDate('')).toBeUndefined();
  });
});

// ── buildPhotosFromUrls ───────────────────────────────────────────────────────

describe('buildPhotosFromUrls', () => {
  it('returns undefined for undefined input', () => {
    expect(buildPhotosFromUrls(undefined)).toBeUndefined();
  });
  it('returns undefined for an empty array', () => {
    expect(buildPhotosFromUrls([])).toBeUndefined();
  });
  it('maps a single URL to thumbnail/full-size pair', () => {
    const photos = buildPhotosFromUrls(['https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg']);
    expect(photos).toEqual([
      {
        thumbnailUrl: 'https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg',
        fullSizeUrl: 'https://trademe.tmcdn.co.nz/photoserver/full/1.jpg',
      },
    ]);
  });
  it('maps multiple URLs, preserving order', () => {
    const photos = buildPhotosFromUrls([
      'https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg',
      'https://trademe.tmcdn.co.nz/photoserver/thumb/2.jpg',
    ]);
    expect(photos?.map((p) => p.thumbnailUrl)).toEqual([
      'https://trademe.tmcdn.co.nz/photoserver/thumb/1.jpg',
      'https://trademe.tmcdn.co.nz/photoserver/thumb/2.jpg',
    ]);
    expect(photos?.map((p) => p.fullSizeUrl)).toEqual([
      'https://trademe.tmcdn.co.nz/photoserver/full/1.jpg',
      'https://trademe.tmcdn.co.nz/photoserver/full/2.jpg',
    ]);
  });
});

// ── parseListingDetailResponse ────────────────────────────────────────────────

describe('parseListingDetailResponse', () => {
  const startDateWire = '/Date(1782954111747)/';
  const endDateWire = '/Date(1783954111747)/';
  const askedAtWire = '/Date(1784000000000)/';
  const answeredAtWire = '/Date(1784010000000)/';
  const dateJoinedWire = '/Date(1600000000000)/';

  const fullListing = {
    Body: 'This laptop is working but has a bit of wear and tear.',
    Attributes: [
      { Name: 'Condition', Value: 'Used', DisplayValue: 'Used (good)' },
      { Name: 'Screen Size', Value: '15"' },
    ],
    Questions: {
      List: [
        {
          Comment: 'Is this available?',
          Answer: 'Yes it is',
          AskingMember: { Nickname: 'buyer1' },
          CommentDate: askedAtWire,
          AnswerDate: answeredAtWire,
        },
      ],
    },
    HasBuyNow: true,
    BuyNowPrice: 1500,
    ReserveState: 1,
    ShippingOptions: [{ Price: 10 }, { Price: 5 }],
    StartDate: startDateWire,
    EndDate: endDateWire,
    CategoryPath: 'Computers/Laptops',
    Photos: [
      {
        Value: {
          Thumbnail: 'https://example.com/thumb1.jpg',
          FullSize: 'https://example.com/full1.jpg',
        },
      },
    ],
    Member: {
      MemberId: 42,
      Nickname: 'seaf73',
      FeedbackCount: 27,
      IsTopSeller: true,
      DateJoined: dateJoinedWire,
    },
    AllowsPickups: 1,
    Suburb: 'Invercargill',
    Region: 'Southland',
  };

  it('maps every field correctly for a fully-populated real listing', () => {
    const detail = parseListingDetailResponse(fullListing);
    expect(detail.description).toBe('This laptop is working but has a bit of wear and tear.');
    expect(detail.extraAttributes).toEqual({ Condition: 'Used (good)', 'Screen Size': '15"' });
    expect(detail.questionsAndAnswers).toEqual([
      {
        question: 'Is this available?',
        answer: 'Yes it is',
        askedBy: 'buyer1',
        askedAt: new Date(1784000000000).toISOString(),
        answeredAt: new Date(1784010000000).toISOString(),
      },
    ]);
    expect(detail.buyNowPrice).toBe(1500);
    expect(detail.reserveStatus).toBe('MET');
    expect(detail.shippingAvailable).toBe(true);
    expect(detail.shippingCost).toBe(5);
    expect(detail.startDate).toBe(new Date(1782954111747).toISOString());
    expect(detail.endDate).toBe(new Date(1783954111747).toISOString());
    expect(detail.categoryPath).toBe('Computers/Laptops');
    expect(detail.photos).toEqual([
      {
        thumbnailUrl: 'https://example.com/thumb1.jpg',
        fullSizeUrl: 'https://example.com/full1.jpg',
      },
    ]);
    expect(detail.seller).toEqual({
      memberId: 42,
      nickname: 'seaf73',
      feedbackCount: 27,
      isTopSeller: true,
      dateJoined: new Date(1600000000000).toISOString(),
    });
    expect(detail.pickupAvailable).toBe(true);
    expect(detail.pickupLocation).toBe('Invercargill, Southland');
  });

  it('returns a well-formed detail object for a completely empty response', () => {
    const detail = parseListingDetailResponse({});
    expect(detail.description).toBe('');
    expect(detail.extraAttributes).toEqual({});
    expect(detail.questionsAndAnswers).toEqual([]);
    expect(detail.buyNowPrice).toBeNull();
    expect(detail.reserveStatus).toBe('NONE');
    expect(detail.shippingAvailable).toBe(false);
    expect(detail.shippingCost).toBeNull();
    expect(Object.hasOwn(detail, 'pickupAvailable')).toBe(false);
    expect(Object.hasOwn(detail, 'pickupLocation')).toBe(false);
    expect(Object.hasOwn(detail, 'startDate')).toBe(false);
    expect(Object.hasOwn(detail, 'endDate')).toBe(false);
    expect(Object.hasOwn(detail, 'categoryPath')).toBe(false);
    expect(Object.hasOwn(detail, 'photos')).toBe(false);
    expect(Object.hasOwn(detail, 'seller')).toBe(false);
  });

  describe('ReserveState mapping', () => {
    it('maps absent to NONE', () => {
      const { ReserveState: _drop, ...rest } = fullListing;
      expect(parseListingDetailResponse(rest).reserveStatus).toBe('NONE');
    });
    it('maps 1 to MET', () => {
      expect(parseListingDetailResponse({ ...fullListing, ReserveState: 1 }).reserveStatus).toBe(
        'MET'
      );
    });
    it('maps 2 to NOT_MET', () => {
      expect(parseListingDetailResponse({ ...fullListing, ReserveState: 2 }).reserveStatus).toBe(
        'NOT_MET'
      );
    });
    it('maps 3 to UNKNOWN (buy-now-only)', () => {
      expect(parseListingDetailResponse({ ...fullListing, ReserveState: 3 }).reserveStatus).toBe(
        'UNKNOWN'
      );
    });
  });

  it('handles a buy-now-only listing (HasBuyNow true, no reserve)', () => {
    const { ReserveState: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse({ ...rest, HasBuyNow: true, BuyNowPrice: 999 });
    expect(detail.buyNowPrice).toBe(999);
    expect(detail.reserveStatus).toBe('NONE');
  });

  it('sets buyNowPrice to null when HasBuyNow is false', () => {
    const detail = parseListingDetailResponse({ ...fullListing, HasBuyNow: false });
    expect(detail.buyNowPrice).toBeNull();
  });

  it('returns an empty (but present) questionsAndAnswers array when Questions is absent', () => {
    const { Questions: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(Object.hasOwn(detail, 'questionsAndAnswers')).toBe(true);
    expect(detail.questionsAndAnswers).toEqual([]);
  });

  it('returns an empty extraAttributes object when Attributes is absent', () => {
    const { Attributes: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(detail.extraAttributes).toEqual({});
  });

  it('returns an empty extraAttributes object when Attributes is an empty array', () => {
    const detail = parseListingDetailResponse({ ...fullListing, Attributes: [] });
    expect(detail.extraAttributes).toEqual({});
  });

  it('sets shippingAvailable=false and shippingCost=null when ShippingOptions is empty', () => {
    const detail = parseListingDetailResponse({ ...fullListing, ShippingOptions: [] });
    expect(detail.shippingAvailable).toBe(false);
    expect(detail.shippingCost).toBeNull();
  });

  it('sets shippingAvailable=false and shippingCost=null when ShippingOptions is absent', () => {
    const { ShippingOptions: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(detail.shippingAvailable).toBe(false);
    expect(detail.shippingCost).toBeNull();
  });

  it('sets shippingCost to the minimum Price across multiple shipping options', () => {
    const detail = parseListingDetailResponse({
      ...fullListing,
      ShippingOptions: [{ Price: 20 }, { Price: 5 }, { Price: 12 }],
    });
    expect(detail.shippingCost).toBe(5);
  });

  it('sets shippingAvailable=true and shippingCost=null when ShippingOptions all lack a Price', () => {
    const detail = parseListingDetailResponse({
      ...fullListing,
      ShippingOptions: [{}, {}],
    });
    expect(detail.shippingAvailable).toBe(true);
    expect(detail.shippingCost).toBeNull();
  });

  it('ignores shipping options without a numeric Price when computing the minimum', () => {
    const detail = parseListingDetailResponse({
      ...fullListing,
      ShippingOptions: [{ Price: 20 }, {}, { Price: 12 }],
    });
    expect(detail.shippingCost).toBe(12);
  });

  it('omits seller when Member is absent', () => {
    const { Member: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(Object.hasOwn(detail, 'seller')).toBe(false);
  });

  it('omits categoryPath when CategoryPath is absent', () => {
    const { CategoryPath: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(Object.hasOwn(detail, 'categoryPath')).toBe(false);
  });

  it('omits photos when Photos is absent', () => {
    const { Photos: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(Object.hasOwn(detail, 'photos')).toBe(false);
  });

  it('omits endDate when EndDate is absent', () => {
    const { EndDate: _drop, ...rest } = fullListing;
    const detail = parseListingDetailResponse(rest);
    expect(Object.hasOwn(detail, 'endDate')).toBe(false);
  });

  // AllowsPickups is a small enum, same style as ReserveState — verified empirically
  // against real listings: 1 → pickup offered (co-occurs with a Type:2 "I intend to
  // pick-up" ShippingOptions entry); 3 → not offered (no such entry). There is no
  // dedicated pickup-address field, so pickupLocation reuses the listing's own
  // Suburb/Region, the same source `location` is built from elsewhere.
  describe('AllowsPickups mapping', () => {
    it('maps 1 to pickupAvailable=true with pickupLocation from Suburb/Region', () => {
      const detail = parseListingDetailResponse({ ...fullListing, AllowsPickups: 1 });
      expect(detail.pickupAvailable).toBe(true);
      expect(detail.pickupLocation).toBe('Invercargill, Southland');
    });

    it('maps 3 to pickupAvailable=false with pickupLocation=null', () => {
      const detail = parseListingDetailResponse({ ...fullListing, AllowsPickups: 3 });
      expect(detail.pickupAvailable).toBe(false);
      expect(detail.pickupLocation).toBeNull();
    });

    it('omits pickupAvailable and pickupLocation when AllowsPickups is absent', () => {
      const { AllowsPickups: _drop, ...rest } = fullListing;
      const detail = parseListingDetailResponse(rest);
      expect(Object.hasOwn(detail, 'pickupAvailable')).toBe(false);
      expect(Object.hasOwn(detail, 'pickupLocation')).toBe(false);
    });

    it('omits pickupAvailable and pickupLocation when AllowsPickups is an unrecognized value', () => {
      const detail = parseListingDetailResponse({ ...fullListing, AllowsPickups: 2 });
      expect(Object.hasOwn(detail, 'pickupAvailable')).toBe(false);
      expect(Object.hasOwn(detail, 'pickupLocation')).toBe(false);
    });

    it('returns pickupLocation=null when pickup is available but Suburb/Region are absent', () => {
      const { Suburb: _s, Region: _r, ...rest } = fullListing;
      const detail = parseListingDetailResponse({ ...rest, AllowsPickups: 1 });
      expect(detail.pickupAvailable).toBe(true);
      expect(detail.pickupLocation).toBeNull();
    });
  });
});

// ── fetchSingleListingDetailAsync ─────────────────────────────────────────────

describe('fetchSingleListingDetailAsync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the parsed detail when the listing detail endpoint responds', async () => {
    const rawData = { Body: 'Great laptop', HasBuyNow: false };
    const page = makeDetailPage({ data: rawData }) as unknown as Parameters<
      typeof fetchSingleListingDetailAsync
    >[0];
    const detail = await fetchSingleListingDetailAsync(
      page,
      'https://www.trademe.co.nz/a/listing/12345'
    );
    expect(detail).toEqual(parseListingDetailResponse(rawData));
  });

  it('rejects instead of hanging when no matching response arrives before the timeout', async () => {
    const page = makeDetailPage({ respond: false }) as unknown as Parameters<
      typeof fetchSingleListingDetailAsync
    >[0];
    const detailPromise = fetchSingleListingDetailAsync(
      page,
      'https://www.trademe.co.nz/a/listing/12345'
    );
    const assertion = expect(detailPromise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(12000);
    await assertion;
  });

  it('rejects immediately on a non-200 response, without waiting for the timeout', async () => {
    const page = makeDetailPage({
      status: 404,
      data: { Body: 'ignored' },
    }) as unknown as Parameters<typeof fetchSingleListingDetailAsync>[0];
    await expect(
      fetchSingleListingDetailAsync(page, 'https://www.trademe.co.nz/a/listing/12345')
    ).rejects.toThrow();
  });

  it('rejects when the response body is not valid JSON', async () => {
    const page = makeDetailPage({ jsonError: true }) as unknown as Parameters<
      typeof fetchSingleListingDetailAsync
    >[0];
    await expect(
      fetchSingleListingDetailAsync(page, 'https://www.trademe.co.nz/a/listing/12345')
    ).rejects.toThrow();
  });
});

// ── extractImplicitFilters ────────────────────────────────────────────────────

describe('extractImplicitFilters', () => {
  it('shows only the last two breadcrumb sections of the category', () => {
    const url = 'https://www.trademe.co.nz/a/marketplace/computers/laptops/search';
    const filters = extractImplicitFilters(url);
    expect(filters).toContainEqual(['Category', 'Computers › Laptops']);
  });

  it('keeps a short category path intact', () => {
    const url = 'https://www.trademe.co.nz/a/marketplace/search';
    const filters = extractImplicitFilters(url);
    expect(filters).toContainEqual(['Category', 'Marketplace']);
  });

  it('extracts the search string without quote marks', () => {
    const url =
      'https://www.trademe.co.nz/a/marketplace/computers/laptops/search?search_string=macbook';
    const filters = extractImplicitFilters(url);
    expect(filters).toContainEqual(['Search', 'macbook']);
  });

  it('prefixes price criteria with a dollar symbol', () => {
    const url = 'https://www.trademe.co.nz/a/marketplace/search?price_min=50&price_max=250';
    const filters = extractImplicitFilters(url);
    expect(filters).toContainEqual(['Price Min', '$50']);
    expect(filters).toContainEqual(['Price Max', '$250']);
  });

  it('returns empty array for invalid URL', () => {
    expect(extractImplicitFilters('not a url')).toEqual([]);
  });

  it('shows the ceiling carried in a root search fragment as Price Max', () => {
    const filters = extractImplicitFilters(
      'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp#maxPrice=250'
    );
    expect(filters).toContainEqual(['Price Max', '$250']);
  });
});

// ── buildTrademeUrl ───────────────────────────────────────────────────────────

function entry(slug: string, searchString: string | null = null): DiscoverEntry {
  return { slug, searchString, soldSearchString: 'item' };
}

describe('buildTrademeUrl', () => {
  it('wraps a non-section slug in "marketplace/"', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'any', undefined, 'used');
    expect(url).toContain('/a/marketplace/computers/laptops/search');
  });

  it('does not prefix a section slug with "marketplace/"', () => {
    const url = buildTrademeUrl(entry('motors/cars'), 0, 'any', undefined, 'used');
    expect(url).toContain('/a/motors/cars/search');
    expect(url).not.toContain('marketplace');
  });

  it('appends search_string when set', () => {
    const url = buildTrademeUrl(entry('computers/laptops', 'macbook'), 0, 'any', undefined, 'used');
    expect(url).toContain('search_string=macbook');
  });

  it('appends price_max when maxPrice > 0', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 500, 'any', undefined, 'used');
    expect(url).toContain('price_max=500');
  });

  it('omits price_max when maxPrice is 0', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'any', undefined, 'used');
    expect(url).not.toContain('price_max');
  });

  it('adds pickup params when fulfillment is "pickup" and regionValue is set', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'pickup', '2', 'used');
    expect(url).toContain('user_region=2');
    expect(url).toContain('shipping_method=pickup');
  });

  it('does not add pickup params when fulfillment is "pickup" but regionValue is missing', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'pickup', undefined, 'used');
    expect(url).not.toContain('shipping_method');
  });

  it('sets condition=used when condition is "used"', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'any', undefined, 'used');
    expect(url).toContain('condition=used');
  });

  it('sets condition=new when condition is "new"', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'any', undefined, 'new');
    expect(url).toContain('condition=new');
  });

  it('produces a search URL with only the condition param when no other params apply', () => {
    const url = buildTrademeUrl(entry('computers/laptops'), 0, 'any', undefined, 'used');
    expect(url).toBe(
      'https://www.trademe.co.nz/a/marketplace/computers/laptops/search?condition=used'
    );
  });
});

// ── fetchSearchPage1Async ──────────────────────────────────────────────────────

describe('fetchSearchPage1Async', () => {
  it('returns totalCount, pageSize, and listings from one mocked response', async () => {
    resetPageQueue({
      List: [
        { Title: 'Item', PriceDisplay: '$1', Region: 'Auckland', CanonicalPath: '/listing/1' },
      ],
      TotalCount: 3,
      PageSize: 25,
    });

    const result = await fetchSearchPage1Async(
      'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp'
    );

    expect(result.totalCount).toBe(3);
    expect(result.pageSize).toBe(25);
    expect(result.listings).toHaveLength(1);
  });

  it('rejects when TradeMe redirects a root search away from its search_string', async () => {
    resetPageQueue(redirectedToHomePage({ TotalCount: 324000, PageSize: 22, List: [] }));

    await expect(
      fetchSearchPage1Async('https://www.trademe.co.nz/a/marketplace/search?search_string=lamp')
    ).rejects.toThrow('redirected');
  });

  it('accepts a category search whose API request has no search_string', async () => {
    resetPageQueue(redirectedToHomePage({ TotalCount: 7, PageSize: 22, List: [] }));

    const result = await fetchSearchPage1Async(
      'https://www.trademe.co.nz/a/marketplace/computers/search?search_string=lamp'
    );

    expect(result.totalCount).toBe(7);
  });

  it('accepts a root search that never had a search_string', async () => {
    resetPageQueue(redirectedToHomePage({ TotalCount: 7, PageSize: 22, List: [] }));

    const result = await fetchSearchPage1Async(
      'https://www.trademe.co.nz/a/marketplace/search?condition=used'
    );

    expect(result.totalCount).toBe(7);
  });
});

describe('loading a root search that has a price ceiling', () => {
  beforeEach(() => {
    loadedPageUrls.length = 0;
    resetPageQueue();
  });

  const expectedLoadedUrl =
    'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp&condition=used';

  it.each([
    ['a fragment', `${expectedLoadedUrl}#maxPrice=100`],
    [
      'a previously saved price_max',
      'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp&price_max=100&condition=used',
    ],
  ])('keeps the ceiling in %s out of the page the probe loads', async (_, searchUrl) => {
    await fetchSearchPage1Async(searchUrl);

    expect(loadedPageUrls).toEqual([expectedLoadedUrl]);
  });

  it('keeps price_max out of the page a saved search loads', async () => {
    await trademeRecipe.quickSearchAsync(
      'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp&price_max=100&condition=used',
      () => {}
    );

    expect(loadedPageUrls).toEqual([expectedLoadedUrl]);
  });

  it('leaves price_max on a category-scoped search', async () => {
    const searchUrl = 'https://www.trademe.co.nz/a/marketplace/computers/search?price_max=100';

    await fetchSearchPage1Async(searchUrl);

    expect(loadedPageUrls).toEqual([searchUrl]);
  });
});

// ── buildRootMarketplaceSearchUrl ───────────────────────────────────────────────

describe('buildRootMarketplaceSearchUrl', () => {
  it('builds a categoryless marketplace search URL with search_string and condition', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'any', undefined, 'used');
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/a/marketplace/search');
    expect(parsed.searchParams.get('search_string')).toBe('lamp');
    expect(parsed.searchParams.get('condition')).toBe('used');
  });

  it('never includes a category segment', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'any', undefined, 'used');
    expect(new URL(url).pathname).toBe('/a/marketplace/search');
  });

  it('preserves the search string unmodified, including internal spaces', () => {
    const url = buildRootMarketplaceSearchUrl(
      'fisher price music box',
      0,
      'any',
      undefined,
      'used'
    );
    expect(new URL(url).searchParams.get('search_string')).toBe('fisher price music box');
  });

  it('carries maxPrice in the fragment rather than as price_max', () => {
    const url = new URL(buildRootMarketplaceSearchUrl('lamp', 500, 'any', undefined, 'used'));
    expect(url.searchParams.has('price_max')).toBe(false);
    expect(url.hash).toBe('#maxPrice=500');
  });

  it('has no fragment when maxPrice is 0', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'any', undefined, 'used');
    expect(new URL(url).hash).toBe('');
  });

  it('adds pickup params when fulfillment is "pickup" and regionValue is set', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'pickup', '2', 'used');
    expect(url).toContain('user_region=2');
    expect(url).toContain('shipping_method=pickup');
  });

  it('does not add pickup params when fulfillment is "pickup" but regionValue is missing', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'pickup', undefined, 'used');
    expect(url).not.toContain('shipping_method');
  });

  it('sets condition=new when condition is "new"', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'any', undefined, 'new');
    expect(url).toContain('condition=new');
  });

  it('omits the condition param entirely when condition is null', () => {
    const url = buildRootMarketplaceSearchUrl('lamp', 0, 'any', undefined, null);
    expect(new URL(url).searchParams.has('condition')).toBe(false);
  });
});

describe('isRootMarketplaceSearchUrl', () => {
  it('returns true for a categoryless marketplace search URL', () => {
    expect(
      isRootMarketplaceSearchUrl('https://www.trademe.co.nz/a/marketplace/search?price_max=200')
    ).toBe(true);
  });

  it('returns false for a category-scoped marketplace search URL', () => {
    expect(
      isRootMarketplaceSearchUrl(
        'https://www.trademe.co.nz/a/marketplace/home-living/beds/king-single/search?price_max=200'
      )
    ).toBe(false);
  });

  it('returns false for a non-marketplace section search URL', () => {
    expect(isRootMarketplaceSearchUrl('https://www.trademe.co.nz/a/motors/search')).toBe(false);
  });
});

// ── buildDiscoverUrlsAsync ────────────────────────────────────────────────────

describe('buildDiscoverUrlsAsync', () => {
  const MOCK_CATEGORIES: CategoryWithEmbeddingRow[] = [
    {
      slug: 'electronics/laptops',
      display: 'Laptops',
      embedding: floatsToBuffer([1, 0]),
      embedding_model: EMBEDDING_MODEL_TAG,
    },
  ];
  const STUB_COOLDOWN_STORE: ProviderCooldownStore = {
    markExhausted: () => {},
    getCooldownUntil: () => undefined,
  };
  const MOCK_AI = {
    url: 'http://example.com',
    model: 'llama',
    apiKey: 'key',
    providerKey: 'mock',
    cooldownStore: STUB_COOLDOWN_STORE,
  };

  function fakeCategoriesWithEmbeddingsStatement(rows: CategoryWithEmbeddingRow[]) {
    return {
      all: () => rows,
    } as unknown as ReturnType<typeof stmtGetAllCategoriesWithEmbeddings>;
  }

  // aiJSON is mocked wholesale in this file, so its calls must resolve with the
  // `AiJsonResult` shape (`{ kind: "ok", value }`) that the real function now
  // returns — see src/server/ai.ts. `applyAiJsonResult` itself is NOT mocked
  // (see the `vi.mock("../ai", ...)` above), so these tests exercise the real
  // unwrap/mark/throw orchestration logic against a faked aiJSON.
  function aiJsonOk(value: unknown) {
    return { kind: 'ok' as const, value };
  }

  beforeEach(() => {
    vi.mocked(getDb).mockReturnValue({} as unknown as Database.Database);
    vi.mocked(stmtGetAllCategoriesWithEmbeddings).mockReturnValue(
      fakeCategoriesWithEmbeddingsStatement(MOCK_CATEGORIES)
    );
    vi.mocked(embedTextAsync).mockResolvedValue([1, 0]);
    // buildDiscoverUrlsAsync now fires a root-search probe before AI category
    // selection. Default it to a large TotalCount (well above
    // ROOT_SEARCH_RESULT_THRESHOLD) so tests unrelated to the probe keep
    // exercising the AI-fallback path unchanged; only the 'root search probe'
    // tests below override this with their own resetPageQueue call.
    resetPageQueue({ TotalCount: 5000, PageSize: 100, List: [] });
  });

  // resetAllMocks (not clearAllMocks): strips mock implementations between tests so any test
  // that omits a per-test mockReturnValue gets an explicit undefined rather than a stale return value.
  afterEach(() => vi.resetAllMocks());

  it('returns Trade Me search URLs for AI-selected categories', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(
      aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
    );

    const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
      maxPrice: 0,
      fulfillment: 'any',
      includeSoldItems: false,
      includeNewItems: false,
      getAiConfig: () => MOCK_AI,
    });
    expect(result.urls.length).toBeGreaterThan(0);
    expect(result.urls.every((u) => u.includes('trademe.co.nz'))).toBe(true);
    expect(result.urls[0]).toContain('electronics/laptops');
  });

  it('applies maxPrice to the generated URL', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(
      aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
    );

    const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
      maxPrice: 800,
      fulfillment: 'any',
      includeSoldItems: false,
      includeNewItems: false,
      getAiConfig: () => MOCK_AI,
    });
    expect(result.urls[0]).toContain('price_max=800');
  });

  it('returns an empty warnings array on full success', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(
      aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
    );

    const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
      maxPrice: 0,
      fulfillment: 'any',
      includeSoldItems: false,
      includeNewItems: false,
      getAiConfig: () => MOCK_AI,
    });
    expect(result.warnings).toEqual([]);
  });

  it('throws when the AI response is null', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(aiJsonOk(null));

    await expect(
      trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      })
    ).rejects.toThrow('discover: expected object response with categories array');
  });

  it('throws when the AI response is malformed (missing categories array)', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(aiJsonOk({ notCategories: [] }));

    await expect(
      trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      })
    ).rejects.toThrow('discover: expected object response with categories array');
  });

  it('filters out unrecognised slugs, adds a warning, and continues with valid ones', async () => {
    const TWO_CATEGORIES: CategoryWithEmbeddingRow[] = [
      {
        slug: 'electronics/laptops',
        display: 'Laptops',
        embedding: floatsToBuffer([1, 0]),
        embedding_model: EMBEDDING_MODEL_TAG,
      },
      {
        slug: 'computers/laptops',
        display: 'Computer laptops',
        embedding: floatsToBuffer([0.9, 0.1]),
        embedding_model: EMBEDDING_MODEL_TAG,
      },
    ];
    vi.mocked(stmtGetAllCategoriesWithEmbeddings).mockReturnValue(
      fakeCategoriesWithEmbeddingsStatement(TWO_CATEGORIES)
    );
    // AI returns one valid category and one hallucinated one that doesn't exist in the shortlist
    vi.mocked(aiJSON).mockResolvedValueOnce(
      aiJsonOk({
        categories: [
          { slug: 'electronics/laptops', searchString: null },
          { slug: 'hallucinated-slug', searchString: null },
        ],
      })
    );

    const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
      maxPrice: 0,
      fulfillment: 'any',
      includeSoldItems: false,
      includeNewItems: false,
      getAiConfig: () => MOCK_AI,
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('hallucinated-slug');
    expect(result.urls).toHaveLength(1);
    expect(result.urls[0]).toContain('electronics/laptops');
  });

  it('throws when all AI-selected categories are unrecognised (zero valid slugs)', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(
      aiJsonOk({
        categories: [
          { slug: 'hallucinated-a', searchString: null },
          { slug: 'hallucinated-b', searchString: null },
        ],
      })
    );

    await expect(
      trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      })
    ).rejects.toThrow('AI returned no valid categories');
  });

  it('resolves getAiConfig() exactly once for the single AI call', async () => {
    vi.mocked(aiJSON).mockResolvedValueOnce(
      aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
    );
    const getAiConfig = vi.fn().mockReturnValue(MOCK_AI);

    await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
      maxPrice: 0,
      fulfillment: 'any',
      includeSoldItems: false,
      includeNewItems: false,
      getAiConfig,
    });

    expect(getAiConfig).toHaveBeenCalledTimes(1);
  });

  it("marks the resolved config's cooldown store exhausted and propagates the error when the AI call is rate-limited", async () => {
    const markExhausted = vi.fn();
    const rateLimitedAiConfig = {
      ...MOCK_AI,
      cooldownStore: { markExhausted, getCooldownUntil: () => undefined },
    };
    const cooldownUntilMs = Date.now() + 60_000;
    vi.mocked(aiJSON).mockResolvedValueOnce({
      kind: 'rate-limited',
      providerKey: 'mock',
      cooldownUntilMs,
      message: 'AI rate limited (discover-categories): provider asks to retry',
    });

    await expect(
      trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => rateLimitedAiConfig,
      })
    ).rejects.toThrow('AI rate limited (discover-categories)');

    expect(markExhausted).toHaveBeenCalledWith('mock', cooldownUntilMs);
  });

  describe('root search probe', () => {
    it('starts AI category resolution synchronously alongside the probe, not after it settles', async () => {
      resetPageQueue({ TotalCount: 6, PageSize: 25, List: [] });
      const enqueuedUrlCountBefore = enqueuedUrls.length;

      // Deliberately not awaited yet: buildDiscoverUrlsAsync runs synchronously up to
      // its first await, so if the probe and AI resolution are kicked off together
      // (rather than the AI call waiting on the probe's result), both of their
      // synchronous prefixes — the probe's enqueue() call and AI resolution's
      // embedTextAsync() call — must already have fired by the time this line returns.
      const resultPromise = trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(enqueuedUrls.length).toBeGreaterThan(enqueuedUrlCountBefore);
      expect(embedTextAsync).toHaveBeenCalledTimes(1);

      // The probe still wins: its narrow root URL is returned, and AI resolution's
      // (in-flight or since-completed) result is discarded rather than surfacing.
      const result = await resultPromise;
      expect(result.urls).toHaveLength(1);
      const url = new URL(result.urls[0]);
      expect(url.pathname).toBe('/a/marketplace/search');
      expect(url.searchParams.get('search_string')).toBe('fisher price music box');
    });

    it('returns the root URL only and skips using AI category selection when totalCount is small', async () => {
      resetPageQueue({ TotalCount: 6, PageSize: 25, List: [] });

      const result = await trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(1);
      const url = new URL(result.urls[0]);
      expect(url.pathname).toBe('/a/marketplace/search');
      expect(url.searchParams.get('search_string')).toBe('fisher price music box');
      // AI category resolution now runs concurrently with the probe rather than being
      // skipped outright — it still fires, its result is just discarded once the probe hits.
      expect(embedTextAsync).toHaveBeenCalled();
    });

    it('falls through to the AI category path when totalCount is zero', async () => {
      resetPageQueue({ TotalCount: 0, PageSize: 25, List: [] });
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
      );

      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls[0]).toContain('electronics/laptops');
    });

    it('uses the root URL at the threshold boundary (totalCount === 50)', async () => {
      resetPageQueue({ TotalCount: ROOT_SEARCH_RESULT_THRESHOLD, PageSize: 25, List: [] });

      const result = await trademeRecipe.buildDiscoverUrlsAsync('lamp', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(1);
      expect(new URL(result.urls[0]).pathname).toBe('/a/marketplace/search');
    });

    it('falls through to the AI category path just above the threshold (totalCount === 51)', async () => {
      resetPageQueue({ TotalCount: ROOT_SEARCH_RESULT_THRESHOLD + 1, PageSize: 25, List: [] });
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
      );

      const result = await trademeRecipe.buildDiscoverUrlsAsync('lamp', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls[0]).toContain('electronics/laptops');
    });

    it('falls back to the AI category path when the probe fetch fails, without throwing', async () => {
      resetPageQueue(PROBE_FETCH_FAILURE);
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
      );

      const result = await trademeRecipe.buildDiscoverUrlsAsync('lamp', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls[0]).toContain('electronics/laptops');
      expect(result.warnings.some((w) => w.includes('root search probe failed'))).toBe(true);
    });

    it('builds both used and new root URLs when includeNewItems is true and the root path wins', async () => {
      resetPageQueue({ TotalCount: 6, PageSize: 25, List: [] });

      const result = await trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: true,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(2);
      expect(result.urls.some((u) => u.includes('condition=used'))).toBe(true);
      expect(result.urls.some((u) => u.includes('condition=new'))).toBe(true);
    });

    it('probes a single condition-less (combined new+used) URL when includeNewItems is true', async () => {
      resetPageQueue({ TotalCount: 80, PageSize: 25, List: [] });
      const enqueuedUrlCountBefore = enqueuedUrls.length;

      await trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: true,
        getAiConfig: () => MOCK_AI,
      });

      const newlyEnqueued = enqueuedUrls.slice(enqueuedUrlCountBefore);
      expect(newlyEnqueued).toHaveLength(1);
      expect(new URL(newlyEnqueued[0]).searchParams.has('condition')).toBe(false);
    });

    it('uses the root path at the combined threshold boundary (totalCount === 100) when includeNewItems is true', async () => {
      resetPageQueue({ TotalCount: ROOT_SEARCH_COMBINED_RESULT_THRESHOLD, PageSize: 25, List: [] });

      const result = await trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: true,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(2);
      expect(result.urls.some((u) => u.includes('condition=used'))).toBe(true);
      expect(result.urls.some((u) => u.includes('condition=new'))).toBe(true);
    });

    it('falls through to the AI category path just above the combined threshold (totalCount === 101) when includeNewItems is true', async () => {
      resetPageQueue({
        TotalCount: ROOT_SEARCH_COMBINED_RESULT_THRESHOLD + 1,
        PageSize: 25,
        List: [],
      });
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
      );

      const result = await trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: true,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls.some((u) => u.includes('electronics/laptops'))).toBe(true);
    });

    it('builds a root (categoryless) legacy sold-item URL when includeSoldItems is true and the root path wins', async () => {
      resetPageQueue({ TotalCount: 6, PageSize: 25, List: [] });

      const result = await trademeRecipe.buildDiscoverUrlsAsync('fisher price music box', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: true,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(2);
      const legacyUrl = result.urls.find((u) => u.includes('Browse/SearchResults.aspx'));
      expect(legacyUrl).toBeDefined();
      const parsed = new URL(legacyUrl as string);
      expect(parsed.searchParams.get('cid')).toBe('0');
      expect(parsed.searchParams.get('rptpath')).toBe('all');
      expect(parsed.searchParams.get('searchstring')).toBe('fisher price music box');
      expect(vi.mocked(stmtGetCategoryLegacyPath)).not.toHaveBeenCalled();
      expect(result.warnings).toEqual([]);
    });
  });

  describe('includeSoldItems', () => {
    beforeEach(() => {
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: 'macbook pro' }] })
      );
    });

    it('does not build legacy sold-item URLs when false', async () => {
      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });
      expect(result.urls).toHaveLength(1);
      expect(vi.mocked(stmtGetCategoryLegacyPath)).not.toHaveBeenCalled();
    });

    it('also builds a legacy sold-item URL per resolved category when true', async () => {
      vi.mocked(stmtGetCategoryLegacyPath).mockReturnValue({
        get: () => ({ legacy_path: '0002-0356-' }) as CategoryLegacyPathRow,
      } as unknown as ReturnType<typeof stmtGetCategoryLegacyPath>);

      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: true,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(2);
      const modernUrl = result.urls.find((u) => u.includes('trademe.co.nz/a/'));
      const legacyUrl = result.urls.find((u) => u.includes('Browse/SearchResults.aspx'));
      expect(modernUrl).toContain('electronics/laptops');
      expect(legacyUrl).toContain('cid=356');
      expect(legacyUrl).toContain('rptpath=2-356-');
    });

    it('warns instead of throwing when a resolved category has no legacy mapping', async () => {
      vi.mocked(stmtGetCategoryLegacyPath).mockReturnValue({
        get: () => undefined,
      } as unknown as ReturnType<typeof stmtGetCategoryLegacyPath>);

      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: true,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(1); // modern URL only
      expect(result.warnings.some((w) => w.includes('no legacy category mapping'))).toBe(true);
    });

    it('gives the sold URL a searchstring derived from the category display name while leaving the active URL keyword-free, when the AI leaves searchString null', async () => {
      vi.mocked(aiJSON).mockReset();
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: null }] })
      );
      vi.mocked(stmtGetCategoryLegacyPath).mockReturnValue({
        get: () => ({ legacy_path: '0002-0356-' }) as CategoryLegacyPathRow,
      } as unknown as ReturnType<typeof stmtGetCategoryLegacyPath>);

      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: true,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });

      const modernUrl = result.urls.find((u) => u.includes('trademe.co.nz/a/'));
      const legacyUrl = result.urls.find((u) => u.includes('Browse/SearchResults.aspx'));
      expect(modernUrl).not.toContain('search_string');
      expect(legacyUrl).toContain('searchstring=Laptops');
    });
  });

  describe('includeNewItems', () => {
    beforeEach(() => {
      vi.mocked(aiJSON).mockResolvedValueOnce(
        aiJsonOk({ categories: [{ slug: 'electronics/laptops', searchString: 'macbook pro' }] })
      );
    });

    it('builds a single condition=used URL per resolved category when false', async () => {
      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: false,
        getAiConfig: () => MOCK_AI,
      });
      expect(result.urls).toHaveLength(1);
      expect(result.urls[0]).toContain('condition=used');
    });

    it('also builds a condition=new URL per resolved category when true', async () => {
      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: false,
        includeNewItems: true,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(2);
      const usedUrl = result.urls.find((u) => u.includes('condition=used'));
      const newUrl = result.urls.find((u) => u.includes('condition=new'));
      expect(usedUrl).toContain('electronics/laptops');
      expect(newUrl).toContain('electronics/laptops');
    });

    it('combines with includeSoldItems: builds used, new, and legacy sold URLs when both true', async () => {
      vi.mocked(stmtGetCategoryLegacyPath).mockReturnValue({
        get: () => ({ legacy_path: '0002-0356-' }) as CategoryLegacyPathRow,
      } as unknown as ReturnType<typeof stmtGetCategoryLegacyPath>);

      const result = await trademeRecipe.buildDiscoverUrlsAsync('laptop', {
        maxPrice: 0,
        fulfillment: 'any',
        includeSoldItems: true,
        includeNewItems: true,
        getAiConfig: () => MOCK_AI,
      });

      expect(result.urls).toHaveLength(3);
      expect(result.urls.some((u) => u.includes('condition=used'))).toBe(true);
      expect(result.urls.some((u) => u.includes('condition=new'))).toBe(true);
      expect(result.urls.some((u) => u.includes('Browse/SearchResults.aspx'))).toBe(true);
    });
  });
});

// ── quickSearch multi-page accumulation ───────────────────────────────────────

describe('quickSearch', () => {
  const makeItem = (i: number) => ({
    Title: `Item ${i}`,
    PriceDisplay: '$1',
    Region: 'Auckland',
    CanonicalPath: `/listing/${i}`,
  });

  beforeEach(() => {
    enqueuedUrls.length = 0;
  });

  it('emits listings from all pages when results span multiple pages', async () => {
    const searchUrl = 'https://www.trademe.co.nz/a/marketplace/computers/search';
    resetPageQueue(
      clickThroughScript(
        {
          List: Array.from({ length: 22 }, (_, i) => makeItem(i + 1)),
          TotalCount: 27,
          PageSize: 22,
        },
        {
          List: Array.from({ length: 5 }, (_, i) => makeItem(i + 23)),
          TotalCount: 27,
          PageSize: 22,
        }
      )
    );

    const collected: unknown[] = [];
    await trademeRecipe.quickSearchAsync(searchUrl, (ev) => {
      if (ev.type === 'listing') collected.push(ev.data);
    });

    expect(collected).toHaveLength(27);
    // Pages 2+ are now reached by clicking within the one tab that was already
    // queued for — no per-page URL should ever hit the domain limiter.
    expect(enqueuedUrls.filter((u) => u.includes('page='))).toHaveLength(0);
    expect(enqueuedUrls.filter((u) => u === searchUrl)).toHaveLength(1);
    // Asserts the pager click uses the real selector/timeout, not just that
    // *some* click happened — a typo'd PAGER_NEXT_SELECTOR or a dropped
    // timeout option would otherwise still pass every test in this file.
    expect(getLastClickThroughPageClickCalls()).toEqual([
      { selector: PAGER_NEXT_SELECTOR, options: { timeout: PAGER_CLICK_TIMEOUT_MS } },
    ]);
  });

  it('caps emitted listings at MAX_RESULTS_PER_URL when totalCount exceeds it', async () => {
    const pageSize = 40;
    // TotalCount=200 at pageSize=40 implies 5 pages of raw results, but
    // MAX_RESULTS_PER_URL=100 caps totalPages at ceil(100/40)=3 — only 3 script
    // steps (1 goto + 2 clicks) are ever consumed.
    resetPageQueue(
      clickThroughScript(
        ...Array.from({ length: 3 }, (_, pageIndex) => ({
          List: Array.from({ length: pageSize }, (_, i) => makeItem(pageIndex * pageSize + i + 1)),
          TotalCount: 200,
          PageSize: pageSize,
        }))
      )
    );

    const collected: unknown[] = [];
    await trademeRecipe.quickSearchAsync(
      'https://www.trademe.co.nz/a/marketplace/computers/search',
      (ev) => {
        if (ev.type === 'listing') collected.push(ev.data);
      }
    );

    expect(collected).toHaveLength(100);
  });

  // Fake timers here guard against the exact regression this fix addresses:
  // waitForSearchApiResponseAsync registers a page.on('response', ...) listener
  // and a real 12s setTimeout *before* the click is awaited. Before the fix, a
  // thrown click left both dangling until that internal timeout eventually
  // fired — which, without fake timers, meant this test scheduled a genuine
  // un-mocked 12s timer on every run. cancel() (called from the catch branch)
  // now clears both immediately, so this test asserts that cleanup happens
  // synchronously rather than relying on the timer ever firing.
  describe('when the pager link is missing/unclickable', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops pagination and still completes', async () => {
      resetPageQueue(
        clickThroughScript(
          {
            List: Array.from({ length: 22 }, (_, i) => makeItem(i + 1)),
            TotalCount: 61,
            PageSize: 22,
          },
          {
            List: Array.from({ length: 22 }, (_, i) => makeItem(i + 23)),
            TotalCount: 61,
            PageSize: 22,
          },
          CLICK_THROWS
        )
      );

      const events: string[] = [];
      const collected: unknown[] = [];
      await trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/computers/search',
        (ev) => {
          events.push(ev.type);
          if (ev.type === 'listing') collected.push(ev.data);
        }
      );

      expect(events).toContain('complete');
      expect(events).not.toContain('error');
      expect(collected).toHaveLength(44); // page 1 + page 2 only — page 3's click never landed
    });

    it('cancels the pending response listener/timer immediately instead of leaving it until the 12s timeout', async () => {
      resetPageQueue(
        clickThroughScript(
          {
            List: Array.from({ length: 22 }, (_, i) => makeItem(i + 1)),
            TotalCount: 61,
            PageSize: 22,
          },
          CLICK_THROWS
        )
      );

      const events: string[] = [];
      await trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/computers/search',
        (ev) => {
          events.push(ev.type);
        }
      );

      // The response listener registered just before the failed click must
      // already be gone — proving cancel() ran synchronously in the catch
      // branch, not merely that the (still-pending) internal timeout would
      // eventually have removed it.
      expect(getLastClickThroughPageListenerCount()).toBe(0);

      // Advancing all the way past the internal 12s fallback must be a no-op:
      // no further events, because there's nothing left listening or scheduled.
      const eventCountBeforeAdvance = events.length;
      await vi.advanceTimersByTimeAsync(12000);
      expect(events).toHaveLength(eventCountBeforeAdvance);
    });
  });

  it('stops pagination via isCancelled before fetching a further page', async () => {
    resetPageQueue(
      clickThroughScript(
        {
          List: Array.from({ length: 22 }, (_, i) => makeItem(i + 1)),
          TotalCount: 61,
          PageSize: 22,
        },
        {
          List: Array.from({ length: 22 }, (_, i) => makeItem(i + 23)),
          TotalCount: 61,
          PageSize: 22,
        },
        {
          List: Array.from({ length: 5 }, (_, i) => makeItem(i + 999)),
          TotalCount: 61,
          PageSize: 22,
        }
      )
    );

    const collected: unknown[] = [];
    await trademeRecipe.quickSearchAsync(
      'https://www.trademe.co.nz/a/marketplace/computers/search',
      (ev) => {
        if (ev.type === 'listing') collected.push(ev.data);
      },
      () => collected.length >= 44 // flips true right after page 1 + page 2 are in
    );

    expect(collected).toHaveLength(44);
    expect(collected.some((l) => (l as { title: string }).title.includes('999'))).toBe(false);
  });

  describe('when a click never triggers the search XHR', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops pagination and still completes, without discarding pages already gathered', async () => {
      resetPageQueue(
        clickThroughScript(
          {
            List: Array.from({ length: 22 }, (_, i) => makeItem(i + 1)),
            TotalCount: 61,
            PageSize: 22,
          },
          {
            List: Array.from({ length: 22 }, (_, i) => makeItem(i + 23)),
            TotalCount: 61,
            PageSize: 22,
          },
          CLICK_NO_RESPONSE
        )
      );

      const events: string[] = [];
      const collected: unknown[] = [];
      const promise = trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/computers/search',
        (ev) => {
          events.push(ev.type);
          if (ev.type === 'listing') collected.push(ev.data);
        }
      );

      await vi.advanceTimersByTimeAsync(12000);
      await promise;

      expect(events).toContain('complete');
      expect(events).not.toContain('error');
      expect(collected).toHaveLength(44); // page 1 + page 2 only — no page 3 exists
    });
  });

  // Guards the wall-clock cap on pages 2+ (PR #42 review, Backend finding #2):
  // without it, a search where every page click keeps succeeding — just slowly
  // — can walk all MAX_PAGES_PER_SEARCH pages sequentially, holding one of only
  // 3 trademe.co.nz concurrency-limiter slots for however long that takes.
  describe('when pagination runs past PAGINATION_MAX_DURATION_MS', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops pagination once the wall-clock deadline is hit, and still completes with a partial page count', async () => {
      // pageSize=10, TotalCount=80 => totalPages=8. Each of pages 2-7 responds
      // genuinely (not CLICK_NO_RESPONSE/CLICK_THROWS) but only after a delay
      // kept below waitForSearchApiResponseAsync's own 12_000ms internal
      // fallback (so that unrelated "no response arrived" path never fires).
      // Six of them together (6 * 10_000ms = 60_000ms) exactly consume
      // PAGINATION_MAX_DURATION_MS — the loop's next deadline check (before a
      // would-be page 8 click) must then trip, short of totalPages.
      const perPageDelayMs = 10000;
      const pageCountBeforeDeadline = PAGINATION_MAX_DURATION_MS / perPageDelayMs; // 6
      const makePageData = (pageIndex: number) => ({
        List: Array.from({ length: 10 }, (_, i) => makeItem(pageIndex * 10 + i + 1)),
        TotalCount: 80,
        PageSize: 10,
      });

      resetPageQueue(
        clickThroughScript(
          makePageData(0),
          ...Array.from({ length: pageCountBeforeDeadline }, (_, i) =>
            delayedClickResponse(makePageData(i + 1), perPageDelayMs)
          )
        )
      );

      const events: string[] = [];
      const collected: unknown[] = [];
      const promise = trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/computers/search',
        (ev) => {
          events.push(ev.type);
          if (ev.type === 'listing') collected.push(ev.data);
        }
      );

      for (let i = 0; i < pageCountBeforeDeadline; i++) {
        await vi.advanceTimersByTimeAsync(perPageDelayMs);
      }
      await promise;

      expect(events).toContain('complete');
      expect(events).not.toContain('error');
      // Page 1 + pages 2-7 collected (70 listings); page 8 never reached even
      // though totalPages=8 — the loop was cut off by the deadline, not by
      // running out of pages.
      expect(collected).toHaveLength(70);
    });
  });

  // TradeMe's categoryless "general" search API silently ignores price_max
  // (live-verified against production: a $200 max returned listings up to
  // $3,000), while its category-scoped search enforces it correctly. So this
  // guard is deliberately confined to the root marketplace URL shape rather
  // than applied everywhere — see isRootMarketplaceSearchUrl.
  describe('price ceiling on the root marketplace search URL', () => {
    const makeItemWithPrice = (i: number, priceDisplay: string) => ({
      Title: `Item ${i}`,
      PriceDisplay: priceDisplay,
      Region: 'Auckland',
      CanonicalPath: `/listing/${i}`,
    });

    it('drops listings priced above price_max on a root marketplace URL', async () => {
      resetPageQueue(
        clickThroughScript({
          List: [
            makeItemWithPrice(1, '$150.00'),
            makeItemWithPrice(2, '$200.00'),
            makeItemWithPrice(3, '$250.00'),
            makeItemWithPrice(4, '$3,000'),
          ],
          TotalCount: 4,
          PageSize: 22,
        })
      );

      const collected: Array<{ title: string }> = [];
      await trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/search?price_max=200',
        (ev) => {
          if (ev.type === 'listing') collected.push(ev.data as { title: string });
        }
      );

      expect(collected.map((l) => l.title)).toEqual(['Item 1', 'Item 2']);
    });

    it('drops listings priced above the ceiling carried in the fragment', async () => {
      resetPageQueue(
        clickThroughScript({
          List: [makeItemWithPrice(1, '$150.00'), makeItemWithPrice(2, '$250.00')],
          TotalCount: 2,
          PageSize: 22,
        })
      );

      const collected: Array<{ title: string }> = [];
      await trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp#maxPrice=200',
        (ev) => {
          if (ev.type === 'listing') collected.push(ev.data as { title: string });
        }
      );

      expect(collected.map((l) => l.title)).toEqual(['Item 1']);
    });

    it('does not filter listings on a category-scoped URL, even with price_max set', async () => {
      resetPageQueue(
        clickThroughScript({
          List: [makeItemWithPrice(1, '$150.00'), makeItemWithPrice(2, '$3,000')],
          TotalCount: 2,
          PageSize: 22,
        })
      );

      const collected: Array<{ title: string }> = [];
      await trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/home-living/beds/king-single/search?price_max=200',
        (ev) => {
          if (ev.type === 'listing') collected.push(ev.data as { title: string });
        }
      );

      expect(collected.map((l) => l.title)).toEqual(['Item 1', 'Item 2']);
    });

    it('applies the price ceiling across pages 2+ on a root marketplace URL', async () => {
      resetPageQueue(
        clickThroughScript(
          {
            List: [makeItemWithPrice(1, '$150.00'), makeItemWithPrice(2, '$250.00')],
            TotalCount: 4,
            PageSize: 2,
          },
          {
            List: [makeItemWithPrice(3, '$200.00'), makeItemWithPrice(4, '$3,000')],
            TotalCount: 4,
            PageSize: 2,
          }
        )
      );

      const collected: Array<{ title: string }> = [];
      await trademeRecipe.quickSearchAsync(
        'https://www.trademe.co.nz/a/marketplace/search?price_max=200',
        (ev) => {
          if (ev.type === 'listing') collected.push(ev.data as { title: string });
        }
      );

      expect(collected.map((l) => l.title)).toEqual(['Item 1', 'Item 3']);
    });
  });
});

describe('trademeRecipe.quickSearchAsync — redirected root search', () => {
  it('reports an error and no listings instead of the home page results', async () => {
    resetPageQueue(
      redirectedToHomePage({
        List: [{ Title: 'Unrelated', PriceDisplay: '$1', CanonicalPath: '/listing/9' }],
        TotalCount: 324000,
        PageSize: 22,
      })
    );

    const events: string[] = [];
    await trademeRecipe.quickSearchAsync(
      'https://www.trademe.co.nz/a/marketplace/search?search_string=lamp',
      (event) => events.push(event.type)
    );

    expect(events).toContain('error');
    expect(events).not.toContain('listing');
    expect(events).not.toContain('complete');
  });
});

// ── quickSearchAsync (domain concurrency limiting) ────────────────────────────
//
// A discover request can fan out several concurrent TradeMe search URLs per
// category (used/new/sold), and adding "include new items" pushes the
// worst-case concurrent-launch count higher still — so the initial browser
// launch must be routed through the per-domain limiter, exactly like
// Facebook's quickSearchAsync. Pagination (pages 2+) reuses that same
// already-open tab/slot rather than taking limiter slots of its own.

describe('trademeRecipe.quickSearchAsync — domain concurrency limiting', () => {
  beforeEach(() => {
    resetPageQueue();
    browserSessionTracker.reset();
    enqueuedUrls.length = 0;
  });

  it('routes the browser launch through the domain limiter, keyed by the search URL', async () => {
    const searchUrl = 'https://www.trademe.co.nz/a/marketplace/computers/search?search_string=lamp';

    await trademeRecipe.quickSearchAsync(searchUrl, () => {});

    expect(enqueuedUrls).toContain(searchUrl);
  });

  it('never exceeds the trademe.co.nz domain concurrency limit across concurrent searches', async () => {
    // trademe.co.nz's domain limit is 3 (src/lib/queue.ts). Fire 5 concurrent
    // single-page searches — comfortably more than the limit — and verify the
    // limiter, not just pagination, is what gates the launches. Before the
    // fix, chromium.launch() ran outside enqueue entirely, so all 5 would
    // launch at once (maxActiveCount === 5).
    //
    // Asserted as an upper bound, not an exact value: browserPool now
    // serializes getSharedBrowserAsync's checkout per key (to close the
    // duplicate-launch race at the recycle boundary), so the 3 domain-limited
    // callers' acquisitions are themselves queued behind one another. Under
    // these fully-synchronous mocks that shows up as fewer than 3 contexts
    // ever being open at once — a mock-timing artifact, not a real
    // production concern, since actual page/network I/O dwarfs the
    // negligible in-process queuing delay. What must still hold is that the
    // domain limiter, not pagination, is what bounds concurrency.
    const searchUrls = Array.from(
      { length: 5 },
      (_, i) => `https://www.trademe.co.nz/a/marketplace/computers/search?search_string=item${i}`
    );

    await Promise.all(searchUrls.map((url) => trademeRecipe.quickSearchAsync(url, () => {})));

    expect(browserSessionTracker.maxActiveCount).toBeLessThanOrEqual(3);
    expect(browserSessionTracker.maxActiveCount).toBeGreaterThan(0);
  });
});
