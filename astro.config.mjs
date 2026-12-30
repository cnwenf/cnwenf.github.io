import { defineConfig } from 'astro/config'
import sitemap from '@astrojs/sitemap'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  site:'https://cnwenf.github.io',
  integrations:[sitemap()],
  vite:{plugins:[tailwindcss()]},
  // 预生成两套语法颜色，读者切换外观时只需重新应用 CSS。
  markdown:{shikiConfig:{
    themes:{light:'github-light-default',dark:'github-dark-default'},
    defaultColor:false
  }}
})
