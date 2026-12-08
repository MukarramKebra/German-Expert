#!/usr/bin/env node
/*
 * generate-product-pages.js
 * ---------------------------------------------------------------------------
 * Static SEO page generator for Alamdar Auto (auto spare parts, Kuwait).
 *
 * WHY: the storefront (index.html) renders every product client-side from
 * Supabase, so no individual product has a crawlable URL and Google cannot
 * surface individual products. This script pre-renders one real, static HTML
 * page per product into /product/<slug>.html — each with its own <title>,
 * meta description, canonical, Open Graph / Twitter tags and JSON-LD Product
 * schema visible in the initial HTML (no JS required) — and rebuilds
 * sitemap.xml so Google can discover them all.
 *
 * It has NO external dependencies (built-in fetch + fs only) so it runs
 * anywhere Node 18+ is available (locally and in GitHub Actions).
 *
 * Data source: the live Supabase project. The URL + public anon key are read
 * straight out of code/js/01-config-data.js (the same values the site itself uses)
 * so there is no second copy of any secret to keep in sync.
 *
 * Local testing: set SEO_FIXTURE=/path/to/fixture.json to render from a local
 * JSON snapshot instead of hitting Supabase (used by the sandbox test — a
 * no-op in production where the env var is unset).
 * ---------------------------------------------------------------------------
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const buildLandingPages = require('./landing-pages');

// Clean URLs: /<category>/ (the shop opened on that category) and /<category>/<slug>.html (the
// product page). Products whose category is not one of the shop's eleven (admin-made categories)
// go under /parts/. MIRRORED by SEO_CAT_DIRS / seoCatDir() in code/js/02-catalog-render.js.
const CAT_DIRS = buildLandingPages.CATEGORIES.map((c) => c.slug);
const catDirOf = (category) => (CAT_DIRS.indexOf(category) !== -1 ? category : 'parts');
// Every directory this script owns and wipes on each run. Nothing else is ever deleted.
const GENERATED_DIRS = CAT_DIRS.concat(['parts', 'make', 'category', 'product']);

const ROOT = path.resolve(__dirname, '..');
// SEO_OUT redirects output to a scratch dir for local testing; unset in
// production, where pages are written into the repo for GitHub Pages to serve.
const OUT_BASE = process.env.SEO_OUT ? path.resolve(process.env.SEO_OUT) : ROOT;
const OUT_DIR = path.join(OUT_BASE, 'product');
const MANIFEST_PATH = path.join(OUT_BASE, 'sitemap-manifest.json');
const SITE_BASE = 'https://alamdar-auto.com/';
const TODAY = new Date().toISOString().slice(0, 10);
// Floor for the empty-data guard. If the generator ever ends up with fewer
// products than this (RLS flip, Supabase outage returning [], bad fixture),
// we hard-fail instead of overwriting the sitemap with next-to-nothing and
// quietly de-indexing the whole catalog. SEO_MIN_PRODUCTS=0 disables it for
// the rare case where you really do want to publish an empty-catalog site.
const MIN_PRODUCTS = Number.isFinite(parseInt(process.env.SEO_MIN_PRODUCTS, 10))
  ? parseInt(process.env.SEO_MIN_PRODUCTS, 10)
  : 0;   // Alamdar Auto starts with an empty catalog — raise this once it has real products

// ── Supabase config (read from the site's own file — no separate secret) ────
function readSupabaseConfig() {
  const src = fs.readFileSync(path.join(ROOT, 'code', 'js', '01-config-data.js'), 'utf8');
  const urlM = src.match(/const\s+GE_SB_URL\s*=\s*'([^']+)'/);
  const keyM = src.match(/const\s+GE_SB_KEY_B64\s*=\s*'([^']+)'/);
  if (!urlM || !keyM) throw new Error('Could not read GE_SB_URL / GE_SB_KEY_B64 from code/js/01-config-data.js');
  if (keyM[1].startsWith('REPLACE_')) return null;   // project not wired up yet
  const SB_URL = urlM[1];
  const SB_KEY = Buffer.from(keyM[1], 'base64').toString('utf8');
  return { SB_URL, SB_KEY };
}

async function sbGet(SB_URL, SB_KEY, query) {
  const res = await fetch(SB_URL + '/rest/v1/' + query, {
    headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }
  });
  if (!res.ok) throw new Error('Supabase ' + query + ' -> HTTP ' + res.status);
  return res.json();
}

// Soft wrapper: for tables whose absence shouldn't kill the whole regen
// (reviews, aux settings), log the error and fall back to an empty value.
// Hard-failing on these would mean one 5xx on a non-essential table silently
// prevents sitemap updates for a day.
async function sbGetSoft(SB_URL, SB_KEY, query, fallback) {
  try {
    return await sbGet(SB_URL, SB_KEY, query);
  } catch (e) {
    console.warn('WARN: non-critical Supabase query failed (' + query + '): ' + e.message + ' — using fallback');
    return fallback;
  }
}

// ── Load everything the pages need, from Supabase or a local fixture ────────
async function loadData() {
  if (process.env.SEO_FIXTURE) {
    const fx = JSON.parse(fs.readFileSync(process.env.SEO_FIXTURE, 'utf8'));
    return {
      products: fx.products || [],
      photos: fx.photos || [],
      hidden: fx.hidden || [],
      stock: fx.stock || [],
      reviews: fx.reviews || [],
      skuMap: fx.skuMap || {},
      brandMap: fx.brandMap || {},
      keywords: fx.keywords || {},
      hiddenPrices: fx.hiddenPrices || {},
      variantMap: fx.variantMap || {},
      fitmentMap: fx.fitmentMap || {}
    };
  }
  const cfg = readSupabaseConfig();
  if (!cfg) {
    console.log('Supabase key not configured yet (GE_SB_KEY_B64 placeholder) — generating an empty catalog.');
    return { products: [], photos: [], hidden: [], stock: [], reviews: [], skuMap: {}, brandMap: {}, keywords: {}, hiddenPrices: {}, variantMap: {}, fitmentMap: {} };
  }
  const { SB_URL, SB_KEY } = cfg;
  // Critical tables (products, photos, hidden, stock): if any of these fail
  // we hard-fail the run, because the sitemap/pages would be meaningfully
  // wrong without them. Aux tables (reviews, settings) use soft fallbacks:
  // missing reviews just drop the aggregateRating; missing settings just
  // drop brand/SKU/variant/keyword enrichment — none of that would wipe
  // the catalog, so one flaky aux query shouldn't block a whole day of
  // sitemap updates.
  const [products, photos, hidden, stock, reviews, settings] = await Promise.all([
    sbGet(SB_URL, SB_KEY, 'expert_products?select=id,name,category,price,img_url,hidden,description,created_at'),
    sbGet(SB_URL, SB_KEY, 'expert_photos?select=product_id,img_url'),
    sbGet(SB_URL, SB_KEY, 'expert_hidden?select=product_id'),
    sbGet(SB_URL, SB_KEY, 'expert_stock?select=product_id,qty'),
    sbGetSoft(SB_URL, SB_KEY, 'expert_reviews?select=product_id,rating', []),
    sbGetSoft(SB_URL, SB_KEY, 'expert_settings?key=in.(sku_map,brand_map,product_keywords,hidden_prices,product_variants,fitment_map)&select=key,value', [])
  ]);
  const settingVal = (k) => {
    const row = settings.find((s) => s.key === k);
    if (!row || !row.value) return {};
    try { return JSON.parse(row.value) || {}; } catch (_) { return {}; }
  };
  return {
    products, photos, hidden, stock, reviews,
    skuMap: settingVal('sku_map'),
    brandMap: settingVal('brand_map'),
    keywords: settingVal('product_keywords'),
    hiddenPrices: settingVal('hidden_prices'),
    variantMap: settingVal('product_variants'),
    fitmentMap: settingVal('fitment_map')
  };
}

// ── Manifest (prev hash + lastmod per product) ──────────────────────────────
// Keeps lastmod honest: a product's lastmod only bumps to TODAY when its
// generated content actually changed. Google ignores lastmod when it's
// "consistently inaccurate" — this prevents the daily workflow from
// rewriting every URL to today's date on every run.
function loadManifest() {
  try {
    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_) {
    return {};
  }
}
function hashProduct(p) {
  // Fields that materially affect the generated page or sitemap entry.
  // Order matters so the hash is stable across runs.
  const payload = JSON.stringify([
    p.name, p.brand, p.category, p.price, p.priceHidden,
    p.desc, p.image, p.sku, p.keywords, p.variants,
    p.availability, Math.round((p.reviewAvg || 0) * 10) / 10, p.reviewCount || 0
  ]);
  return crypto.createHash('sha1').update(payload).digest('hex');
}

// ── Helpers ─────────────────────────────────────────────────────────────────
// slugify + productSlug are mirrored verbatim in code/js/02-catalog-render.js so the
// storefront's card links point at exactly the files this script writes.
function slugify(s) {
  return String(s == null ? '' : s)
    .normalize('NFKD').replace(/[̀-ͯ]/g, '') // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 80)
    .replace(/-+$/, '');
}
// A trailing "-<id>" guarantees a unique, collision-free URL without needing a
// global dedupe pass, and lets the client compute the identical slug from just
// the product's name + id. Arabic / empty names fall back to "product-<id>".
function productSlug(p) {
  return (slugify(p.name) || 'product') + '-' + p.id;
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function isHttp(u) { return typeof u === 'string' && (u.startsWith('http://') || u.startsWith('https://')); }
function clip(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; }

function skuLabel(id, skuMap) {
  const val = skuMap[String(id)];
  if (val === undefined || val === null || val === '') return 'SKU-' + String(id).padStart(4, '0');
  return /^\d{1,4}$/.test(String(val)) ? 'SKU-' + String(val).padStart(4, '0') : String(val);
}

// Flags products whose generated <title> would be identical to another's, so
// renderPage() can disambiguate them with the SKU (duplicate titles compete
// with each other in search results).
function markDuplicateTitles(products) {
  const key = (p) => {
    const brandTxt = (p.brand && p.brand !== 'Generic') ? p.brand : '';
    return clip(brandTxt ? p.name + ' — ' + brandTxt : p.name, 65).toLowerCase();
  };
  const counts = {};
  for (const p of products) counts[key(p)] = (counts[key(p)] || 0) + 1;
  for (const p of products) p.dupTitle = counts[key(p)] > 1;
}

// ── Page template ───────────────────────────────────────────────────────────
function renderPage(p) {
  const url = SITE_BASE + p.catDir + '/' + p.slug + '.html';
  const brandTxt = (p.brand && p.brand !== 'Generic') ? p.brand : '';
  const catTxt = (p.category || '').replace(/-/g, ' ');
  const titleName = brandTxt ? p.name + ' — ' + brandTxt : p.name;
  // Products whose name/brand collapse to an identical title (size/pack variants
  // listed as separate products) get their SKU appended — see markDuplicateTitles().
  const title = p.dupTitle
    ? clip(titleName, 50) + ' (' + p.sku + ') | Alamdar Auto Kuwait'
    : clip(titleName, 65) + ' | Alamdar Auto Kuwait';
  const descBase = p.desc
    ? p.desc
    : [brandTxt, p.name, catTxt ? 'in ' + catTxt : '', 'Buy from Alamdar Auto Spare Parts Co., Shuwaikh Industrial Area, Kuwait.']
        .filter(Boolean).join(' ');
  const metaDesc = clip(descBase, 155);
  const priceShown = (p.price > 0 && !p.priceHidden);
  const inStock = p.availability !== 'out-of-stock';
  const ogImage = isHttp(p.image) ? p.image : SITE_BASE + 'og-image.jpg';

  // JSON-LD Product — same shape as _injectProductSchema() in the storefront
  const product = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.name,
    description: p.desc || undefined,
    sku: p.sku,
    brand: brandTxt ? { '@type': 'Brand', name: brandTxt } : undefined,
    category: p.category || undefined,
    keywords: p.keywords || undefined,
    image: isHttp(p.image) ? p.image : undefined,
    aggregateRating: (p.reviewCount > 0) ? {
      '@type': 'AggregateRating',
      ratingValue: Math.round(p.reviewAvg * 10) / 10,
      reviewCount: p.reviewCount
    } : undefined,
    offers: priceShown ? {
      '@type': 'Offer',
      priceCurrency: 'KWD',
      price: p.price,
      priceValidUntil: new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10),
      itemCondition: 'https://schema.org/NewCondition',
      availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      url: url
    } : undefined
  };
  const breadcrumb = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_BASE },
      { '@type': 'ListItem', position: 2, name: p.name, item: url }
    ]
  };
  const jsonld = (o) => JSON.stringify(o, (k, v) => v === undefined ? undefined : v);

  const priceHtml = priceShown
    ? `<p class="p-price">${p.price.toFixed(3)} <span>KD</span></p>`
    : '';
  const availHtml = priceShown
    ? `<p class="p-avail ${inStock ? 'in' : 'out'}">${inStock ? '✔ In stock' : '✖ Out of stock'}</p>`
    : '';
  const imgHtml = `<img class="p-img" src="${esc(ogImage)}" alt="${esc(p.name)}" width="480" height="480" />`;
  // Mirrors the storefront's variant price gating (code/js/02-catalog-render.js
  // cardVariantChange / the select options): only show a per-option price
  // when prices aren't hidden and the option's price actually differs.
  const variantsHtml = (p.variants && p.variants.length)
    ? `<div class="p-variants">
        <p class="p-variants-label">Available options:</p>
        <ul class="p-variants-list">
          ${p.variants.map((v) => `<li>${esc(v.label)}${(priceShown && v.price > 0 && v.price !== p.price) ? ' — ' + v.price.toFixed(3) + ' KD' : ''}</li>`).join('')}
        </ul>
      </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="color-scheme" content="light" />
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(metaDesc)}" />
  <link rel="canonical" href="${esc(url)}" />
  <meta name="robots" content="index, follow" />
  <meta property="og:type" content="product" />
  <meta property="og:site_name" content="Alamdar Auto" />
  <meta property="og:title" content="${esc(titleName)}" />
  <meta property="og:description" content="${esc(metaDesc)}" />
  <meta property="og:url" content="${esc(url)}" />
  <meta property="og:image" content="${esc(ogImage)}" />
  ${priceShown ? `<meta property="product:price:amount" content="${p.price}" />
  <meta property="product:price:currency" content="KWD" />` : ''}
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(titleName)}" />
  <meta name="twitter:description" content="${esc(metaDesc)}" />
  <meta name="twitter:image" content="${esc(ogImage)}" />
  <link rel="icon" href="../favicon.png" sizes="any" />
  <link rel="apple-touch-icon" href="../apple-touch-icon.png" />
  <link rel="stylesheet" href="../code/css/01-base.css" />
  <script type="application/ld+json">${jsonld(product)}</script>
  <script type="application/ld+json">${jsonld(breadcrumb)}</script>
  <style>
    body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1a1a1a;background:#f6f7f9}
    .p-header{display:flex;align-items:center;gap:10px;padding:14px 20px;background:#fff;border-bottom:1px solid #e5e7eb}
    .p-header img{height:34px;width:auto}
    .p-header a{display:flex;align-items:center;gap:10px;text-decoration:none;color:#c1121f;font-weight:800;font-size:18px}
    main{max-width:960px;margin:0 auto;padding:22px 20px 60px}
    .crumb{font-size:13px;color:#6b7280;margin:4px 0 18px}
    .crumb a{color:#6b7280;text-decoration:none}
    .p-wrap{display:flex;gap:32px;flex-wrap:wrap;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px}
    .p-img{width:min(420px,100%);height:auto;object-fit:contain;border-radius:10px;background:#fafafa;border:1px solid #eee}
    .p-info{flex:1;min-width:260px}
    .p-brand{font-size:12px;font-weight:700;letter-spacing:.5px;color:#c1121f;text-transform:uppercase;margin:0 0 6px}
    h1{font-size:26px;line-height:1.25;margin:0 0 8px}
    .p-sku{font-size:12px;color:#9ca3af;margin:0 0 14px}
    .p-price{font-size:28px;font-weight:800;margin:0 0 4px}
    .p-price span{font-size:15px;font-weight:600;color:#6b7280}
    .p-price.p-ask{font-size:18px;color:#6b7280}
    .p-avail{font-size:14px;font-weight:700;margin:0 0 16px}
    .p-avail.in{color:#16a34a}.p-avail.out{color:#dc2626}
    .p-variants{margin:0 0 16px}
    .p-variants-label{font-size:13px;font-weight:700;color:#374151;margin:0 0 6px}
    .p-variants-list{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
    .p-variants-list li{font-size:13px;color:#374151;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;padding:6px 12px}
    .p-desc{font-size:15px;line-height:1.7;color:#374151;margin:0 0 22px;white-space:pre-line}
    .p-btn{display:inline-block;background:#c1121f;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:10px;font-size:15px}
    .p-back{display:inline-block;margin-left:14px;color:#6b7280;text-decoration:none;font-size:14px}
    footer{max-width:960px;margin:0 auto;padding:24px 20px;color:#6b7280;font-size:13px;line-height:1.7}
    @media(max-width:640px){.p-wrap{padding:16px}h1{font-size:22px}}
  </style>
</head>
<body>
  <header class="p-header">
    <a href="../"><img src="../logo.jpg" alt="Alamdar Auto" style="height:44px;border-radius:50%" /></a>
  </header>
  <main>
    <nav class="crumb"><a href="../">Home</a> &rsaquo; <a href="../${esc(p.catDir)}/">${esc(catTxt || 'Products')}</a> &rsaquo; ${esc(clip(p.name, 40))}</nav>
    <div class="p-wrap">
      ${imgHtml}
      <div class="p-info">
        ${brandTxt ? `<p class="p-brand">${esc(brandTxt)}</p>` : ''}
        <h1>${esc(p.name)}</h1>
        ${priceHtml}
        ${availHtml}
        ${variantsHtml}
        ${p.desc ? `<div class="p-desc">${esc(p.desc)}</div>` : ''}
        <a class="p-btn" href="../?q=${encodeURIComponent(p.name)}">View in store &amp; order &rarr;</a>
        <a class="p-back" href="../">&larr; Back to all parts</a>
      </div>
    </div>
    <footer>
      <strong>Alamdar Auto</strong> — authorized auto spare parts distributor, Shuwaikh Industrial Area, Kuwait.
      Genuine and OEM-quality parts for Mercedes-Benz, BMW, Audi, Volkswagen, Porsche, Jaguar, Range Rover and Toyota.
      <br />This page is a catalog listing; browse the full store to order.
    </footer>
  </main>
</body>
</html>
`;
}

// ── Sitemap ──────────────────────────────────────────────────────────────────
// Each product's lastmod comes from the manifest-derived value on `p`, not
// from TODAY — so unchanged products keep their old date and Google can
// actually trust this field. Homepage stays "today" because it's dynamic.
// Hand-written pages that are never regenerated. They were missing from the
// sitemap entirely, so with an empty catalog the whole file advertised a
// single URL. Both are real, indexable pages (each carries its own
// canonical and neither is noindex), and a terms page is a trust signal for
// a shop. No lastmod: there's no honest change date for them, and Google
// ignores a lastmod it can't trust — better omitted than invented.
const STATIC_PAGES = ['terms.html', 'accessibility.html'];

function renderSitemap(products, landing) {
  const urls = [
    `  <url>\n    <loc>${SITE_BASE}</loc>\n    <lastmod>${TODAY}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>`
  ];
  for (const page of STATIC_PAGES) {
    urls.push(
      `  <url>\n    <loc>${SITE_BASE}${page}</loc>\n    <changefreq>yearly</changefreq>\n    <priority>0.3</priority>\n  </url>`
    );
  }
  // make / model / category landing pages (scripts/landing-pages.js). No
  // lastmod: they only change when the vehicle tree or catalog does.
  for (const pg of (landing || [])) {
    const loc = pg.loc === undefined ? pg.rel : pg.loc;   // make/ pages: the file path IS the URL
    if (!loc) continue;                                    // noindex pages (e.g. /parts/) stay out of the sitemap
    urls.push(
      `  <url>\n    <loc>${SITE_BASE}${loc}</loc>\n    <changefreq>${pg.changefreq}</changefreq>\n    <priority>${pg.priority}</priority>\n  </url>`
    );
  }
  for (const p of products) {
    urls.push(
      `  <url>\n    <loc>${SITE_BASE}${p.catDir}/${p.slug}.html</loc>\n    <lastmod>${p.lastmod || TODAY}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`
    );
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

// A page for an address that moved. A 0-second meta refresh plus a canonical to the new address is
// read by Google as a redirect (GitHub Pages cannot send a real 301), and people land on the new page at once.
function redirectStub(absUrl, relUrl) {
  return `<!DOCTYPE html>
<html lang="en"><head>
  <meta charset="UTF-8" />
  <title>Moved | Alamdar Auto Spare Parts</title>
  <link rel="canonical" href="${esc(absUrl)}" />
  <meta http-equiv="refresh" content="0; url=${esc(relUrl)}" />
  <meta name="robots" content="noindex, follow" />
  <script>location.replace(${JSON.stringify(relUrl)} + location.search + location.hash);</script>
</head><body><p>This page has moved to <a href="${esc(relUrl)}">${esc(absUrl)}</a>.</p></body></html>
`;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const data = await loadData();

  const hiddenSet = new Set((data.hidden || []).map((r) => r.product_id));
  const stockMap = {};
  (data.stock || []).forEach((r) => { stockMap[r.product_id] = r.qty; });
  const photoMap = {};
  (data.photos || []).forEach((r) => { if (isHttp(r.img_url)) photoMap[r.product_id] = r.img_url; });
  const reviewAgg = {};
  (data.reviews || []).forEach((r) => {
    const a = reviewAgg[r.product_id] || (reviewAgg[r.product_id] = { total: 0, count: 0 });
    a.total += r.rating; a.count++;
  });

  // Match the storefront's getAllProducts() visibility rules: not hidden.
  const built = [];
  const seenSlug = new Set();
  let skipped = 0;
  for (const row of (data.products || [])) {
    const id = row.id;
    const name = (row.name || '').trim();
    if (!name) { skipped++; continue; }
    if (row.hidden === true) { skipped++; continue; }
    if (hiddenSet.has(id)) { skipped++; continue; }

    const rawImg = photoMap[id] || row.img_url || row.image || row.img || '';
    const qty = (stockMap[id] !== undefined) ? stockMap[id] : null;
    const rv = reviewAgg[id];
    let slug = productSlug({ name, id });
    // Defensive: id suffix already makes this unique, but guard anyway.
    while (seenSlug.has(slug)) slug += '-x';
    seenSlug.add(slug);

    built.push({
      id, name, slug,
      catDir: catDirOf((row.category || '').toLowerCase().replace(/[\s_]+/g, '-')),
      createdAt: row.created_at || null,
      brand: data.brandMap[String(id)] || row.brand || '',
      category: (row.category || '').toLowerCase().replace(/[\s_]+/g, '-'),
      price: parseFloat(row.price) || 0,
      priceHidden: !!data.hiddenPrices[String(id)],
      desc: row.description || row.desc || '',
      image: rawImg,
      sku: skuLabel(id, data.skuMap),
      keywords: data.keywords[String(id)] || '',
      makes: Array.isArray(data.fitmentMap[String(id)]) ? data.fitmentMap[String(id)] : [],
      variants: Array.isArray(data.variantMap[String(id)]) ? data.variantMap[String(id)] : [],
      availability: (qty !== null && qty <= 0) ? 'out-of-stock' : 'in-stock',
      reviewAvg: rv ? rv.total / rv.count : 0,
      reviewCount: rv ? rv.count : 0
    });
  }

  built.sort((a, b) => a.id - b.id);

  // Empty-data guard. If loadData silently returned [] (RLS flip, outage
  // serving an empty 200, bad fixture), bail BEFORE rmSync so the previous
  // sitemap and product pages stay intact. Without this, one flaky run
  // would push an empty sitemap and Google would deindex the whole catalog.
  if (built.length < MIN_PRODUCTS) {
    console.error(
      `generate-product-pages: refusing to overwrite with only ${built.length} products ` +
      `(floor is ${MIN_PRODUCTS}; set SEO_MIN_PRODUCTS=0 to override). ` +
      `Keeping previous sitemap and /product/ in place.`
    );
    process.exit(1);
  }

  // Per-product lastmod: if the content hash matches what the manifest
  // recorded last time, reuse the previous lastmod. Otherwise bump to
  // TODAY. New products that aren't in the manifest fall back to the
  // product's own created_at (if the DB has one) or TODAY. This keeps
  // <lastmod> trustworthy — unchanged products don't flip to today's
  // date every daily run.
  const prevManifest = loadManifest();
  const nextManifest = {};
  for (const p of built) {
    const h = hashProduct(p);
    const prev = prevManifest[String(p.id)];
    let lastmod;
    if (prev && prev.hash === h && /^\d{4}-\d{2}-\d{2}$/.test(prev.lastmod || '')) {
      lastmod = prev.lastmod;              // unchanged: reuse
    } else if (!prev && p.createdAt) {
      lastmod = String(p.createdAt).slice(0, 10);  // first time we see it: use DB created_at
    } else {
      lastmod = TODAY;                     // content changed, or no better signal
    }
    p.lastmod = lastmod;
    nextManifest[String(p.id)] = { hash: h, lastmod };
  }

  // Clear stale pages so products deleted in Supabase don't leave orphan files.
  // Wrapped because some mounts (e.g. the Cowork sandbox) block unlink; there,
  // we just overwrite in place — CI runs on a normal FS where this succeeds.
  markDuplicateTitles(built);
  // Wipe ONLY the directories this script generates, then rewrite them.
  for (const d of GENERATED_DIRS) {
    try { fs.rmSync(path.join(OUT_BASE, d), { recursive: true, force: true }); } catch (_) {}
  }
  // Product pages at /<category>/<slug>.html; the old /product/<slug>.html address stays alive as a
  // redirect stub so links Google and customers already have keep working.
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const p of built) {
    fs.mkdirSync(path.join(OUT_BASE, p.catDir), { recursive: true });
    fs.writeFileSync(path.join(OUT_BASE, p.catDir, p.slug + '.html'), renderPage(p));
    fs.writeFileSync(path.join(OUT_DIR, p.slug + '.html'), redirectStub(SITE_BASE + p.catDir + '/' + p.slug + '.html', '../' + p.catDir + '/' + p.slug + '.html'));
  }
  // Landing pages: /<category>/ shells (the storefront opened on that category), /make/ pages, and
  // the old /category/<slug>.html stubs.
  const cfgSrc = fs.readFileSync(path.join(ROOT, 'code', 'js', '01-config-data.js'), 'utf8');
  const waM = cfgSrc.match(/const\s+SHOP_WA\s*=\s*'(\d+)'/);
  if (!waM) throw new Error('Could not read SHOP_WA from code/js/01-config-data.js');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const landing = buildLandingPages({ SITE_BASE, products: built, wa: waM[1], esc, clip, slugify, indexHtml });
  fs.mkdirSync(path.join(OUT_BASE, 'make'), { recursive: true });
  fs.mkdirSync(path.join(OUT_BASE, 'category'), { recursive: true });
  for (const pg of landing) {
    fs.mkdirSync(path.dirname(path.join(OUT_BASE, pg.rel)), { recursive: true });
    fs.writeFileSync(path.join(OUT_BASE, pg.rel), pg.html);
  }
  for (const c of buildLandingPages.CATEGORIES) {
    fs.writeFileSync(path.join(OUT_BASE, 'category', c.slug + '.html'), redirectStub(SITE_BASE + c.slug + '/', '../' + c.slug + '/'));
  }
  fs.writeFileSync(path.join(OUT_BASE, 'sitemap.xml'), renderSitemap(built, landing));
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(nextManifest, null, 2) + '\n');

  const bumped = built.filter((p) => p.lastmod === TODAY).length;
  console.log(`Generated ${built.length} product pages into /<category>/ (+ /product/ redirect stubs; skipped ${skipped}).`);
  console.log(`Generated ${landing.length} landing pages into /make and /category.`);
  console.log(`Wrote sitemap.xml with ${built.length + landing.length + STATIC_PAGES.length + 1} URLs.`);
  console.log(`lastmod: ${bumped} bumped to ${TODAY}, ${built.length - bumped} reused from manifest.`);
}

main().catch((e) => { console.error('generate-product-pages failed:', e.message); process.exit(1); });
