import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';

// The guide's sidebar, one JSON file per group in sidebar/ (read in file-name order): the theme's
// <DocsOverview> and scripts/llms.js read the same files, and tests/package/docs-map.test.js holds
// every page of docs/guide to one entry of them.
const sidebarDir = fileURLToPath(new URL('./sidebar/', import.meta.url));
const guideSidebar = readdirSync(sidebarDir)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => JSON.parse(readFileSync(sidebarDir + name, 'utf8')));

const ogTitle = 'syncom — distributed data sync engine for Node.js and the browser';
const ogDescription =
  'Fast, zero-dependency distributed data sync engine: replicate records between servers, browsers ' +
  'and peers as ops that converge without a coordinator, with resumable feeds, snapshots, scopes, ' +
  'schema validation, Mango queries and a verifiable log. One API across Node.js and the Web.';
const repo = 'https://github.com/Alexis-Technologies/syncom';
const base = '/';
const hostname = 'https://syncomjs.vercel.app/';
const ogImage = `${hostname}logo-mark.svg`;

// Mirrors package.json "keywords" — kept as a one-term-per-line list so the
// two stay easy to diff. tests/package/consistency.test.js fails if they drift.
const keywords = [
  'syncom',
  'distributed',
  'data',
  'sync',
  'engine',
  'real-time',
  'collaboration',
  'p2p',
  'peer-to-peer',
  'replication',
  'wrpc',
  'websocket',
  'webrtc',
  'conflict-resolution',
  'CRDT',
  'event-sourcing',
  'blockchain',
  'smart-contracts',
  'local-first',
  'offline-first',
  'storage',
  'database',
  'query',
  'full-text-search',
  'collaborative-text',
  'rich-text',
  'quill',
  'fractional-index',
  'undo',
  'branches',
  'schema',
  'migrations',
  'standard-schema',
  'zero-dependency',
  'javascript',
  'nodejs',
  'browser',
  'indexeddb',
  'sqlite',
  'mongodb',
  's3',
  'aws',
  'opentelemetry',
  'observability',
  'connector',
  'mcp',
  'locks',
  'mongodb-syntax',
  'multi-writer',
].join(', ');

// schema.org structured data — helps search and AI engines understand the
// package as a software entity, not just text on a page.
const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: '@alexify/syncom',
  alternateName: 'syncom',
  description: ogDescription,
  applicationCategory: 'DeveloperApplication',
  operatingSystem: 'Node.js >= 22, modern browsers',
  url: hostname,
  image: ogImage,
  downloadUrl: 'https://www.npmjs.com/package/@alexify/syncom',
  codeRepository: repo,
  license: 'https://opensource.org/licenses/MIT',
  keywords,
  author: { '@type': 'Organization', name: 'Alexis Technologies' },
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
};

// The live demos run real syncom in the page: `virtual:syncom-demo` is demo/entry.mjs bundled from
// src/ for the browser on demand, every source file it reached watched, so a demo always runs what
// this checkout does. Nothing is generated into the repository.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const syncomDemo = (): Plugin => ({
  name: 'syncom-demo',
  resolveId: (id) => (id === 'virtual:syncom-demo' ? '\0syncom-demo' : null),
  async load(id) {
    if (id !== '\0syncom-demo') return null;
    const result = await esbuild({
      entryPoints: [fileURLToPath(new URL('./demo/entry.mjs', import.meta.url))],
      absWorkingDir: repoRoot,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      metafile: true,
      logLevel: 'silent',
    });
    for (const input of Object.keys(result.metafile.inputs)) this.addWatchFile(path.join(repoRoot, input));
    return result.outputFiles[0].text;
  },
});

// https://vitepress.dev/reference/site-config
export default withMermaid({
  ...defineConfig({
    title: '@alexify/syncom',
    titleTemplate: ':title — syncom',
    description: ogDescription,
    lang: 'en-US',
    base,
    cleanUrls: true,
    lastUpdated: true,
    sitemap: { hostname },
    // docs/CLAUDE.md holds the rules for agents who edit these pages; it is not a page of the site.
    srcExclude: ['**/CLAUDE.md', 'examples/**'],

    head: [
      ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo-mark.svg` }],
      ['meta', { name: 'theme-color', content: '#3f7fd0' }],
      ['meta', { name: 'author', content: 'Alexis Technologies' }],
      ['meta', { name: 'keywords', content: keywords }],
      ['meta', { name: 'robots', content: 'index, follow' }],
      ['meta', { property: 'og:type', content: 'website' }],
      ['meta', { property: 'og:site_name', content: '@alexify/syncom' }],
      ['meta', { property: 'og:title', content: ogTitle }],
      ['meta', { property: 'og:description', content: ogDescription }],
      ['meta', { property: 'og:image', content: ogImage }],
      ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
      ['meta', { name: 'twitter:title', content: ogTitle }],
      ['meta', { name: 'twitter:description', content: ogDescription }],
      ['meta', { name: 'twitter:image', content: ogImage }],
      ['script', { type: 'application/ld+json' }, JSON.stringify(jsonLd)],
    ],

    // Mermaid pulls in a few CJS-only transitive deps (dayjs among them). Vite's
    // dev server hands them to the browser unbundled, where `import dayjs from` has
    // no default export and the whole app fails to boot. Pre-bundling them fixes dev;
    // noExternal keeps mermaid inlined for the SSR build.
    // The examples are .mjs files (docs/examples/): highlighted as JavaScript.
    markdown: { languageAlias: { mjs: 'js' } },

    vite: {
      plugins: [syncomDemo()],
      optimizeDeps: { include: ['mermaid', 'dayjs'] },
      ssr: { noExternal: ['mermaid'] },
    },

    // Per-page canonical + og:url for clean SEO indexing.
    transformPageData(pageData) {
      const path = pageData.relativePath.replace(/index\.md$/, '').replace(/\.md$/, '');
      const canonical = `${hostname}${path}`;
      pageData.frontmatter.head ??= [];
      pageData.frontmatter.head.push(
        ['link', { rel: 'canonical', href: canonical }],
        ['meta', { property: 'og:url', content: canonical }],
      );
    },

    themeConfig: {
      logo: '/logo-mark.svg',

      // ─── Top navigation ──────────────────────────────────────────────
      nav: [
        { text: 'Guide', link: '/guide/quickstart', activeMatch: '/guide/' },
        { text: 'Reference', link: '/reference/api', activeMatch: '/reference/' },
        {
          // Hand-synced with package.json "version" — part of the release
          // checklist, and asserted by tests/package/consistency.test.js.
          text: 'v0.0.1',
          items: [
            { text: 'Changelog', link: `${repo}/blob/main/CHANGELOG.md` },
            { text: 'npm', link: 'https://www.npmjs.com/package/@alexify/syncom' },
            { text: 'Releases', link: `${repo}/releases` },
          ],
        },
      ],

      // ─── Sidebar ─────────────────────────────────────────────────────
      sidebar: {
        '/guide/': guideSidebar,
        '/reference/': [
          {
            text: 'Reference',
            items: [
              { text: 'API', link: '/reference/api' },
              { text: 'Events and hooks', link: '/reference/events' },
              { text: 'Engines and backends', link: '/reference/engines' },
              { text: 'Connectors', link: '/reference/connectors' },
              { text: 'Entry points', link: '/reference/entry-points' },
              { text: 'Lists, text and trees', link: '/reference/text' },
              { text: 'Versions and tags', link: '/reference/versions' },
              { text: 'MongoDB syntax', link: '/reference/mql' },
              { text: 'Telemetry', link: '/reference/telemetry' },
              { text: 'Wire format', link: '/reference/wire' },
            ],
          },
        ],
      },

      // ─── Local, zero-config full-text search ─────────────────────────
      search: { provider: 'local' },

      socialLinks: [{ icon: 'github', link: repo }],

      editLink: {
        pattern: `${repo}/edit/main/docs/:path`,
        text: 'Edit this page on GitHub',
      },

      footer: {
        message: 'Released under the MIT License.',
        copyright: 'Copyright © 2026 Alexis Technologies',
      },

      docFooter: {
        prev: 'Previous page',
        next: 'Next page',
      },
    },
  }),

  // ─── Mermaid ───────────────────────────────────────────────────────────
  // Deliberately no `theme` here: vitepress-plugin-mermaid picks 'default' or
  // 'dark' from VitePress' own isDark and re-renders on toggle, and anything we
  // set would win over that and freeze the diagrams in one theme.
  mermaid: {
    fontFamily: 'var(--vp-font-family-base)',
    flowchart: { useMaxWidth: true, htmlLabels: true, padding: 12 },
    sequence: { useMaxWidth: true, actorMargin: 40, wrap: true },
  },

  mermaidPlugin: {
    // `vp-raw` keeps VitePress' own markdown styling off the rendered SVG.
    class: 'mermaid vp-raw',
  },
});
