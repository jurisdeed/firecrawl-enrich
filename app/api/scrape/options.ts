import type { ChangeTrackingFormat, Document, FormatOption, JsonFormat, ScrapeOptions } from 'firecrawl';
import { legacyScrapeDefaults } from '@/lib/services/firecrawl-client';

type LegacyJsonOptions = Pick<JsonFormat, 'prompt' | 'schema'> & { systemPrompt?: string };
type RequestOptions = Omit<ScrapeOptions, 'formats'> & {
  formats?: (FormatOption | 'extract' | 'screenshot@fullPage')[];
  jsonOptions?: LegacyJsonOptions;
  extract?: LegacyJsonOptions;
  changeTrackingOptions?: Omit<ChangeTrackingFormat, 'type'>;
  parsePDF?: boolean;
  __experimental_cache?: boolean;
  geolocation?: ScrapeOptions['location'];
};

export function scrapeOptions(params: RequestOptions): ScrapeOptions {
  const { formats, jsonOptions, extract, changeTrackingOptions, parsePDF, geolocation, __experimental_cache, ...options } = params;
  const location = options.location ?? geolocation;
  if (location) options.location = location;
  if (__experimental_cache && options.maxAge === undefined) options.maxAge = 4 * 60 * 60 * 1000;
  if (parsePDF === false) options.parsers = [];
  if (!formats) return { ...legacyScrapeDefaults, ...options };

  const converted = formats.map((format): FormatOption => {
    if (format === 'extract' || format === 'json') {
      const { systemPrompt, prompt, schema } = (jsonOptions ?? extract) ?? {};
      const mergedPrompt = [systemPrompt, prompt].filter(Boolean).join('\n\n') || undefined;
      return { type: 'json', prompt: mergedPrompt, schema: schema ?? (mergedPrompt ? undefined : {}) };
    }
    if (format === 'screenshot@fullPage') return { type: 'screenshot', fullPage: true };
    if (format === 'changeTracking') return { type: 'changeTracking', ...changeTrackingOptions };
    return format;
  });
  if (formats.includes('changeTracking') && !converted.includes('markdown')) converted.push('markdown');
  return { ...legacyScrapeDefaults, ...options, formats: converted };
}

export function legacyDocument(document: Document, params: RequestOptions) {
  return params.formats?.includes('extract') ? { ...document, extract: document.json } : document;
}
