import { defineConfig } from 'vite'
import path from 'path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'


function figmaAssetResolver() {
  return {
    name: 'figma-asset-resolver',
    resolveId(id) {
      if (id.startsWith('figma:asset/')) {
        const filename = id.replace('figma:asset/', '')
        return path.resolve(__dirname, 'src/assets', filename)
      }
    },
  }
}

export default defineConfig({
  plugins: [
    figmaAssetResolver(),
    // The React and Tailwind plugins are both required for Make, even if
    // Tailwind is not being actively used – do not remove them
    react(),
    tailwindcss(),
    // Inline every JS/CSS asset into a single index.html. The Rust plugin
    // embeds that one file with `include_str!` and serves it to the webview,
    // so the whole UI ships inside the plugin binary — no dev server, no
    // external asset files at runtime.
    viteSingleFile(),
  ],
  resolve: {
    alias: {
      // Alias @ to the src directory
      '@': path.resolve(__dirname, './src'),
    },
  },

  // Relative asset URLs so the single file works when loaded as an embedded
  // string (there is no server origin inside the webview).
  base: './',
  build: {
    // WKWebView / WebView2 are evergreen, so we can target modern JS.
    target: 'esnext',
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
  },

  // File types to support raw imports. Never add .css, .tsx, or .ts files to this.
  assetsInclude: ['**/*.svg', '**/*.csv'],
})
