/** Addresses in a sitemap or sitemap index (sitemaps.org). Only `<loc>` is read; nothing is resolved or expanded. */
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };

export function parseSitemap(xml: string, max: number): { index: boolean; urls: string[] } {
  const urls: string[] = [];
  for (let at = xml.indexOf("<loc>"); at >= 0 && urls.length < max; at = xml.indexOf("<loc>", at)) {
    const start = at + 5;
    const end = xml.indexOf("</loc>", start);
    if (end < 0) break;
    if (end - start <= 4000) {
      const value = xml.slice(start, end).trim().replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
      if (value && !value.includes("<")) urls.push(value.replace(/&(?:amp|lt|gt|quot|apos);/g, (e) => ENTITIES[e]!));
    }
    at = end;
  }
  return { index: xml.slice(0, 4000).includes("<sitemapindex"), urls };
}
