import { defineConfig } from 'vite'
import { x15 } from '@project-x15/vite'

export default defineConfig({
  plugins: [
    x15({
      css: {
        web: './src/web.css',
        tv: './src/tv.css',
      },
    }),
  ],
})
