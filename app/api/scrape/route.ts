import { NextRequest, NextResponse } from 'next/server';
import type { BatchScrapeOptions } from 'firecrawl';
import { createFirecrawlClient } from '@/lib/services/firecrawl-client';
import { legacyDocument, scrapeOptions } from './options';
import { isRateLimited } from '@/lib/rate-limit';

type ScrapeRequestBody = Parameters<typeof scrapeOptions>[0] & Pick<BatchScrapeOptions, 'webhook' | 'ignoreInvalidURLs' | 'maxConcurrency' | 'appendToId' | 'zeroDataRetention'> & {
  url?: string;
  urls?: string[];
};

interface ApiError extends Error {
  status?: number;
}

export async function POST(request: NextRequest) {
  const rateLimit = await isRateLimited(request, 'scrape');
  
  if (!rateLimit.success) {
    return NextResponse.json({ 
      success: false,
      error: 'Rate limit exceeded. Please try again later.' 
    }, { 
      status: 429,
      headers: {
        'X-RateLimit-Limit': rateLimit.limit.toString(),
        'X-RateLimit-Remaining': rateLimit.remaining.toString(),
      }
    });
  }

  let apiKey = process.env.FIRECRAWL_API_KEY;
  
  if (!apiKey) {
    const headerApiKey = request.headers.get('X-Firecrawl-API-Key');
    
    if (!headerApiKey) {
      return NextResponse.json({ 
        success: false, 
        error: 'API configuration error. Please try again later or contact support.' 
      }, { status: 500 });
    }
    
    apiKey = headerApiKey;
  }

  try {
    const app = createFirecrawlClient(apiKey);
    const body = await request.json() as ScrapeRequestBody;
    const { url, urls, webhook, ignoreInvalidURLs, maxConcurrency, appendToId, zeroDataRetention, ...params } = body;

    if (typeof url === 'string' && url) {
      const document = await app.scrape(url, { ...scrapeOptions(params), autoResume: false });
      return NextResponse.json({ success: true, ...legacyDocument(document, params) });
    }
    if (Array.isArray(urls) && urls.length) {
      const { id } = await app.startBatchScrape(urls, {
        options: scrapeOptions(params), webhook, ignoreInvalidURLs, maxConcurrency, appendToId, zeroDataRetention,
      });
      // A status-read error must reach the caller without submitting the batch a second time.
      let job = await app.getBatchScrapeStatus(id);
      while (job.status === 'scraping') {
        await new Promise(resolve => setTimeout(resolve, 2000));
        job = await app.getBatchScrapeStatus(id);
      }
      if (job.status !== 'completed') throw new Error('Batch scrape did not complete');
      return NextResponse.json({ success: true, ...job, data: job.data.map(doc => legacyDocument(doc, params)) });
    }
    return NextResponse.json({ success: false, error: 'Invalid request format. Please check your input and try again.' }, { status: 400 });
  } catch (error: unknown) {
    const err = error as ApiError;
    const errorStatus = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
    console.error('Error in /api/scrape endpoint (SDK):', errorStatus);
    return NextResponse.json({ success: false, error: 'An error occurred while processing your request. Please try again later.' }, { status: errorStatus });
  }
} 