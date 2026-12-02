# Session summary

## What the change is for

TradeMe root marketplace searches (`/a/marketplace/search`) with `price_max` in the link were
redirected to the marketplace home page in the user's Android phone browser (observed 2026-12-02).
A redirected load would be accepted as the search's own results: the discovery probe would get a
count of about 324,000, and a saved search could report unrelated listings.

## Decisions and why

- A root search with `search_string` whose API request has none is rejected as redirected. It is
  limited to root searches: the only kind where a redirect was seen, and where the live API request
  was confirmed to repeat `search_string`.
- New root links no longer carry `price_max`. The user asked for this. TradeMe ignores it on root
  searches anyway (identical `TotalCount` with and without it).
- The price ceiling moved to a `#maxPrice=N` fragment, because the client-side price filter reads
  the ceiling from the link, and cached results are keyed by the link alone. A fragment is never
  sent to TradeMe.
- Previously saved links keep `price_max` in storage. It is stripped just before loading. No
  database migration.
- Category-scoped searches are unchanged: TradeMe enforces `price_max` there.

## Verification

- Tests, Biome and `tsc` passed before each commit.
- One live root search through `quickSearchAsync` ($100 limit, Wellington pickup, used) completed
  over 2 pages with 46 listings, none above $100.

## Known limits and uncertainty

- The redirect was not reproduced with the webapp's headless desktop setup (18 of 18 loads stayed
  on the search page). The fix is defensive, and the rejection path is covered by simulated tests
  only. The shape of the home page's API request (no `search_string`) comes from the user's report.
- The app's screens were not checked, nor was opening a `#maxPrice` link by hand in a browser.

## Deliberately not done

- No attempt to reproduce the redirect with an Android user agent.
- Saved links in the database were not rewritten.
- The redirect check does not cover pages 2 onwards, which are reached by clicking on the same tab.
