/** Tailwind CSS v3.4.17 — Whispmark design tokens.
 * Build: npx tailwindcss@3.4.17 -i src/tailwind.input.css -o tailwind.css --minify
 * (In this sandbox the committed tailwind.css was generated with the pinned
 *  Play engine v3.4.17; output is static and requires no runtime CDN.)
 */
module.exports = {
  content: ['./*.html', './app.js', './sealed.js', './wallet-evm.js'],
  theme: {
    extend: {
      colors: {
        ink: '#0b1320',
        inkdeep: '#070c14',
        panel: '#0f1c2b',
        panel2: '#132538',
        line: '#223548',
        line2: '#1a2a3a',
        mint: '#7ce0c3',
        mintbright: '#aef4de',
        mintdim: '#3f8f79',
        accent: '#8b7dff',
        accentbright: '#b3a8ff',
        fg: '#e8f1f2',
        muted: '#a3b5c1',
        faint: '#7d8f9d',
        warn: '#f1c785',
        danger: '#ff8f8a'
      },
      fontFamily: {
        sans: ['ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        display: ['ui-sans-serif', 'system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'Liberation Mono', 'monospace']
      },
      boxShadow: {
        glow: '0 0 0 1px rgba(124,224,195,.35), 0 20px 60px -20px rgba(124,224,195,.5)',
        glowSm: '0 0 24px -6px rgba(124,224,195,.45)',
        card: '0 24px 70px -30px rgba(0,0,0,.8)',
        panel: 'inset 0 1px 0 rgba(255,255,255,.03), 0 30px 80px -40px rgba(0,0,0,.9)'
      },
      backgroundImage: {
        grid: "linear-gradient(to right, rgba(124,224,195,.06) 1px, transparent 1px), linear-gradient(to bottom, rgba(124,224,195,.06) 1px, transparent 1px)",
        glow: "radial-gradient(60% 55% at 50% -10%, rgba(124,224,195,.16), transparent 70%), radial-gradient(50% 50% at 90% 10%, rgba(139,125,255,.14), transparent 70%)"
      },
      keyframes: {
        pulseDot: {
          '0%,100%': { opacity: '.45' },
          '50%': { opacity: '1' }
        },
        float: {
          '0%,100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-8px)' }
        }
      },
      animation: {
        pulseDot: 'pulseDot 1.6s ease-in-out infinite',
        float: 'float 7s ease-in-out infinite'
      }
    }
  },
  plugins: []
};
