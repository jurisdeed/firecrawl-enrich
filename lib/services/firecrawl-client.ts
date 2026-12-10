import Firecrawl, { type Document, type SearchRequest, type SearchResultWeb } from 'firecrawl';
import type { SearchResult } from '../types';

// v1 used fresh content, a basic proxy and a 30-second per-page timeout.
export const legacyScrapeDefaults = { maxAge: 0, proxy: 'basic', timeout: 30000 };

export function createFirecrawlClient(apiKey: string) {
  // The enrichment service already retries transient failures.
  return new Firecrawl({ apiKey, maxRetries: 1 });
}

export async function searchWeb(client: Firecrawl, query: string, options: Omit<SearchRequest, 'query'>): Promise<SearchResult[]> {
  const { scrapeOptions } = options;
  const { web = [] } = await client.search(query, {
    ...options,
    ...(scrapeOptions && { scrapeOptions: { ...legacyScrapeDefaults, ...scrapeOptions } }),
  });
  return web.map((hit: Document & Partial<SearchResultWeb>) => ({
    url: hit.url || hit.metadata?.sourceURL || hit.metadata?.url || '',
    title: hit.title || hit.metadata?.title || '',
    description: hit.description || hit.metadata?.description || '',
    markdown: hit.markdown,
    html: hit.html,
    links: hit.links,
    metadata: hit.metadata,
  }));
}
