import type { MetadataRoute } from 'next';
import { PAGES, siteUrl } from '@/lib/site';

export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();
  return PAGES.map((page) => ({
    url: page.path === '/' ? `${base}/` : `${base}${page.path}`,
    changeFrequency: 'monthly',
    priority: page.path === '/' ? 1 : 0.7,
  }));
}
