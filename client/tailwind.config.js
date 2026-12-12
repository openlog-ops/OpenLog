/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        /**
         * 语义色板：dark-50 是可读文字色，dark-900 是页面背景。
         *
         * 值改由 CSS 变量提供（见 index.css），这样「浅色模式」只需切换
         * `data-theme`，**所有 text-dark-* / bg-dark-* 类名一个字都不用改**。
         * 之前是写死的十六进制，想加浅色模式就得把几百处类名重写一遍。
         */
        /**
         * ⚠️ 必须用 `rgb(var(--x-rgb) / <alpha-value>)` 形式，不能用 `var(--x)`。
         *
         * Tailwind 的透明度修饰符（`bg-dark-900/95`、`border-accent-500/20`）
         * 只对 **rgb() 三元组** 形式的变量生效。写成 `var(--c-dark-900)`（hex）时，
         * 生成的 CSS 是非法值，浏览器整条丢弃 —— 背景变透明、边框退回默认白色。
         *
         * 实测后果：顶栏 `bg-dark-900/95` 计算值是 rgba(0,0,0,0)，
         * 浅色模式下顶栏透明、弹窗边框发白。全站 559 处 `/opacity` 类都受影响，
         * 逐个改类名改不完，只能从配置层修。
         */
        dark: {
          50: 'rgb(var(--c-dark-50-rgb) / <alpha-value>)',
          100: 'rgb(var(--c-dark-100-rgb) / <alpha-value>)',
          200: 'rgb(var(--c-dark-200-rgb) / <alpha-value>)',
          300: 'rgb(var(--c-dark-300-rgb) / <alpha-value>)',
          400: 'rgb(var(--c-dark-400-rgb) / <alpha-value>)',
          500: 'rgb(var(--c-dark-500-rgb) / <alpha-value>)',
          600: 'rgb(var(--c-dark-600-rgb) / <alpha-value>)',
          700: 'rgb(var(--c-dark-700-rgb) / <alpha-value>)',
          800: 'rgb(var(--c-dark-800-rgb) / <alpha-value>)',
          900: 'rgb(var(--c-dark-900-rgb) / <alpha-value>)',
          950: 'rgb(var(--c-dark-950-rgb) / <alpha-value>)',
        },
        /**
         * accent 也走 CSS 变量：深色模式下 100 是近白（放在深底上），
         * 浅色模式下必须变成深蓝 —— 否则就是「近白字 + 白底」，完全看不见。
         */
        accent: {
          50: 'rgb(var(--c-accent-50-rgb) / <alpha-value>)',
          100: 'rgb(var(--c-accent-100-rgb) / <alpha-value>)',
          200: 'rgb(var(--c-accent-200-rgb) / <alpha-value>)',
          300: 'rgb(var(--c-accent-300-rgb) / <alpha-value>)',
          400: 'rgb(var(--c-accent-400-rgb) / <alpha-value>)',
          500: 'rgb(var(--c-accent-500-rgb) / <alpha-value>)',
          600: 'rgb(2 132 199 / <alpha-value>)',
          700: 'rgb(3 105 161 / <alpha-value>)',
          800: 'rgb(7 89 133 / <alpha-value>)',
          900: 'rgb(12 74 110 / <alpha-value>)',
        }
      },
      fontFamily: {
        mono: ['JetBrains Mono', 'Fira Code', 'monospace'],
        sans: ['Inter', 'system-ui', 'sans-serif'],
      },
      animation: {
        'pulse-slow': 'pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite',
        'glow': 'glow 2s ease-in-out infinite alternate',
      },
      keyframes: {
        glow: {
          '0%': { boxShadow: '0 0 5px rgba(14, 165, 233, 0.5)' },
          '100%': { boxShadow: '0 0 20px rgba(14, 165, 233, 0.8)' },
        }
      }
    },
  },
  plugins: [],
}
