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
        dark: {
          50: 'var(--c-dark-50)',
          100: 'var(--c-dark-100)',
          200: 'var(--c-dark-200)',
          300: 'var(--c-dark-300)',
          400: 'var(--c-dark-400)',
          500: 'var(--c-dark-500)',
          600: 'var(--c-dark-600)',
          700: 'var(--c-dark-700)',
          800: 'var(--c-dark-800)',
          900: 'var(--c-dark-900)',
          950: 'var(--c-dark-950)',
        },
        /**
         * accent 也走 CSS 变量：深色模式下 100 是近白（放在深底上），
         * 浅色模式下必须变成深蓝 —— 否则就是「近白字 + 白底」，完全看不见。
         */
        accent: {
          50: 'var(--c-accent-50)',
          100: 'var(--c-accent-100)',
          200: 'var(--c-accent-200)',
          300: 'var(--c-accent-300)',
          400: 'var(--c-accent-400)',
          500: 'var(--c-accent-500)',
          600: '#0284c7',
          700: '#0369a1',
          800: '#075985',
          900: '#0c4a6e',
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
