import type { MetadataRoute } from 'next';

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: 'https://hashmal.skyhook.io/' },
    { url: 'https://hashmal.skyhook.io/en' },
  ];
}
