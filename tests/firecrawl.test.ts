import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { NextRequest } from 'next/server';
import { POST } from '../app/api/scrape/route';
import { createSmartSearchTool } from '../lib/agent-architecture/tools/smart-search-tool';
import { createWebsiteScraperTool } from '../lib/agent-architecture/tools/website-scraper-tool';
import { FirecrawlService } from '../lib/services/firecrawl';

const url = 'https://example.test/';
const document = { markdown: '# Acme', html: '<h1>Acme</h1>', metadata: { title: 'Acme', sourceURL: url } };
const requests: { path: string; method: string; key?: string; body: Record<string, unknown> }[] = [];
const replies: { status: number; body: unknown }[] = [];
const server = createServer(async (req, res) => {
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  requests.push({ path: req.url!, method: req.method!, key: req.headers.authorization, body: JSON.parse(Buffer.concat(parts).toString() || '{}') });
  const reply = replies.shift();
  res.writeHead(reply?.status ?? 500, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(reply?.body ?? { success: false, error: 'Unexpected fixture request' }));
});

before(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  process.env.FIRECRAWL_API_URL = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  // Fail closed if a regression sends an SDK request anywhere else.
  for (const variable of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) process.env[variable] = 'http://127.0.0.1:1';
  process.env.no_proxy = process.env.NO_PROXY = '127.0.0.1';
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

beforeEach(() => {
  process.env.FIRECRAWL_API_KEY = 'server-fixture';
  requests.length = replies.length = 0;
});
afterEach(() => assert.equal(replies.length, 0, 'all expected provider responses were consumed'));
after(() => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())));

function success(body: object) { replies.push({ status: 200, body: { success: true, ...body } }); }
function failure(status: number, error = 'Provider error') { replies.push({ status, body: { success: false, error } }); }
function post(body: object, key = 'header-fixture') {
  return POST(new NextRequest('http://localhost/api/scrape', {
    method: 'POST', headers: key ? { 'X-Firecrawl-API-Key': key } : {}, body: JSON.stringify(body),
  }));
}

test('single scrape preserves the public response and translates legacy options', async () => {
  success({ data: { ...document, json: { name: 'Acme' } } });
  const schema = { type: 'object' };
  const response = await post({
    url, formats: ['extract', 'screenshot@fullPage', 'changeTracking'],
    extract: { systemPrompt: 'Use evidence.', prompt: 'Find the name.', schema },
    changeTrackingOptions: { modes: ['git-diff'] }, geolocation: { country: 'US' }, parsePDF: false, timeout: 4000, __experimental_cache: true,
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.markdown, document.markdown);
  assert.equal(result.data, undefined);
  assert.deepEqual(result.extract, { name: 'Acme' });
  const [request] = requests;
  assert.equal(request.key, 'Bearer server-fixture');
  assert.equal(request.path, '/v2/scrape');
  assert.deepEqual(request.body.formats, [
    { type: 'json', prompt: 'Use evidence.\n\nFind the name.', schema },
    { type: 'screenshot', fullPage: true }, { type: 'changeTracking', modes: ['git-diff'] }, 'markdown',
  ]);
  assert.equal(request.body.timeout, 4000);
  assert.deepEqual(request.body.parsers, []);
  assert.equal(request.body.maxAge, 4 * 60 * 60 * 1000);
  assert.deepEqual(request.body.location, { country: 'US' });
  assert.equal(request.body.proxy, 'basic');
  for (const field of ['extract', 'changeTrackingOptions', 'geolocation', 'parsePDF', '__experimental_cache']) assert.ok(!(field in request.body));
});

test('batch scrape submits once, polls to completion and preserves documents and counts', async () => {
  delete process.env.FIRECRAWL_API_KEY;
  success({ id: 'job', url: 'fixture' });
  success({ status: 'scraping', data: [], total: 1, completed: 0 });
  success({ status: 'completed', data: [document], total: 1, completed: 1, creditsUsed: 1 });
  const response = await post({ urls: [url], formats: ['markdown'], timeout: 4000, ignoreInvalidURLs: true, __experimental_cache: true, maxAge: 500, proxy: 'auto' });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.success, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.completed, 1);
  assert.deepEqual(result.data, [document]);
  assert.equal(requests[0].body.timeout, 4000);
  assert.equal(requests[0].body.ignoreInvalidURLs, true);
  assert.equal(requests[0].body.maxAge, 500);
  assert.equal(requests[0].body.proxy, 'auto');
  assert.ok(requests.every(request => request.key === 'Bearer header-fixture'));
  assert.deepEqual(requests.map(r => [r.method, r.path]), [
    ['POST', '/v2/batch/scrape'], ['GET', '/v2/batch/scrape/job'], ['GET', '/v2/batch/scrape/job'],
  ]);
});

test('public route rejects invalid input, propagates provider status and fails closed on a stopped batch', async () => {
  assert.equal((await post({})).status, 400);
  delete process.env.FIRECRAWL_API_KEY;
  assert.equal((await post({ url }, '')).status, 500);
  assert.equal(requests.length, 0);
  failure(410, 'private upstream detail');
  const gone = await post({ url });
  assert.equal(gone.status, 410);
  assert.equal((await gone.json()).error.includes('private upstream detail'), false);
  for (const status of ['failed', 'cancelled']) {
    success({ id: 'job' });
    success({ status, data: [] });
    const response = await post({ urls: [url] });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).success, false);
  }
});

test('service search preserves default and explicit limits, scraped metadata and deduplication', async () => {
  const service = new FirecrawlService('service-fixture');
  success({ data: { web: [document], news: [{ url: 'https://elsewhere.test/' }] } });
  const [found] = await service.search('acme');
  assert.equal(found.url, url);
  assert.equal(found.title, 'Acme');
  assert.equal(found.markdown, document.markdown);
  assert.equal(requests[0].path, '/v2/search');
  assert.equal(requests[0].body.limit, 5);
  assert.deepEqual(requests[0].body.scrapeOptions, { formats: ['markdown', 'links', 'html'], maxAge: 0, timeout: 30000, proxy: 'basic' });
  for (let i = 0; i < 2; i++) success({ data: { web: [{ url, title: 'Hit', description: 'Summary' }] } });
  const hits = await service.searchWithMultipleQueries(['one', 'two'], { limit: 2, scrapeContent: false });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].description, 'Summary');
  for (const request of requests.slice(1)) {
    assert.equal(request.body.limit, 2);
    assert.equal(request.body.scrapeOptions, undefined);
  }
});

test('service retries transient search once and degrades gracefully on HTTP 410', async () => {
  const service = new FirecrawlService('service-fixture');
  failure(429);
  success({ data: { web: [{ url }] } });
  assert.equal((await service.search('retry')).length, 1);
  failure(410);
  assert.deepEqual(await service.search('gone'), []);
  assert.equal(requests.length, 3);
  for (let i = 0; i < 3; i++) failure(502);
  assert.deepEqual(await service.search('unavailable'), []);
  assert.equal(requests.length, 6);
});

test('service scrape keeps its data envelope, TLS fallback, retry budget and terminal errors', async () => {
  const service = new FirecrawlService('service-fixture');
  failure(500, 'certificate failed');
  failure(503);
  success({ data: document });
  const result = await service.scrapeUrl('example.test/');
  assert.equal(result.data.markdown, document.markdown);
  assert.deepEqual(result.data.metadata, document.metadata);
  assert.deepEqual(requests.map(r => r.body.skipTlsVerification), [undefined, true, undefined]);
  assert.ok(requests.every(r => r.body.url === url && r.body.timeout === 30000 && r.path === '/v2/scrape'));
  failure(410);
  await assert.rejects(service.scrapeUrl(url), { status: 410 });
  assert.equal(requests.length, 4);
});

test('agent tools rank web documents and extract company fields from the v2 scrape', async () => {
  success({ data: { web: [document, document] } });
  const ranked = await createSmartSearchTool('agent-fixture', 'discovery').execute({ queries: ['Acme'], targetField: 'name' });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].content, document.markdown);
  assert.equal(requests[0].body.limit, 3);
  assert.deepEqual(requests[0].body.scrapeOptions, { formats: ['markdown'], onlyMainContent: true, maxAge: 0, timeout: 30000, proxy: 'basic' });
  success({ data: document });
  const scraped = await createWebsiteScraperTool('agent-fixture').execute({ url, targetFields: ['Company Name'] });
  assert.equal(scraped.extractedData.companyName, 'Acme');
  assert.equal(scraped.rawContent, document.markdown);
  assert.equal(requests[1].body.waitFor, 2000);
  assert.equal(requests[1].body.maxAge, 0);
  assert.equal(requests[1].body.timeout, 30000);
});
