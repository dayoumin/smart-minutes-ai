import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const srcPath = fileURLToPath(new URL('./src', import.meta.url))

// configs/brand.json is the only place the product name is written (see src/brand.ts).
// The file is edited by hand; drop a BOM that some Windows editors save.
const { brandName } = JSON.parse(readFileSync(new URL('../configs/brand.json', import.meta.url), 'utf8').replace(/^﻿/, ''))
const escapeHtml = value => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

// Fills index.html's %BRAND_NAME% before Vite's own %ENV% replacement sees it.
const brandNameHtml = () => ({
  name: 'brand-name-html',
  transformIndexHtml: {
    order: 'pre',
    handler: html => html.replaceAll('%BRAND_NAME%', escapeHtml(brandName)),
  },
})

// The deployed Worker answers this from the same file, so the development page offers the same installer.
const engineRelease = () => ({
  name: 'engine-release',
  apply: 'serve',
  configureServer(server) {
    server.middlewares.use('/downloads', (request, response, next) => {
      const release = JSON.parse(readFileSync(new URL('../deploy/cloudflare/release.json', import.meta.url), 'utf8'))
      if (request.url === '/engine-beta.json') {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ ...release, origin: `http://${request.headers.host}` }))
      } else if (`/downloads${request.url}` === release.downloadPath) {
        response.writeHead(302, { Location: release.origin + release.downloadPath }).end()
      } else next()
    })
  },
})

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    brandNameHtml(),
    engineRelease(),
  ],
  server: {
    // Build output is not page source. Watching its 25,000 files stalls a new server for a minute on a hard disk,
    // and a Storybook build replacing its folder used to stop the running server.
    watch: { ignored: ['**/src-tauri/**', '**/storybook-static/**', '**/dist/**', '**/.tmp/**'] },
  },
  resolve: {
    alias: {
      "@": srcPath,
    },
  },
})
