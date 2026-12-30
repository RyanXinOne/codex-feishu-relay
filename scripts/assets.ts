import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// The release contains browser assets. Source checkouts rebuild on start.
const force = process.argv.includes('--build')
const ready = ['app.js', 'app.css', 'THIRD_PARTY_NOTICES.txt'].every((file) =>
  existsSync(resolve('dist', file))
)
if (force || existsSync('node_modules/esbuild/package.json')) {
  const { build } = await import('esbuild')
  await build({
    entryPoints: ['web/main.tsx'],
    bundle: true,
    minify: true,
    outdir: 'dist',
    entryNames: 'app',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const notices = ['react', 'react-dom', 'scheduler', 'lucide-react'].map(
    (name) => name + '\n' + readFileSync(resolve('node_modules', name, 'LICENSE'), 'utf8')
  )
  mkdirSync('dist', { recursive: true })
  writeFileSync('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n'))
} else if (!ready) {
  console.error(
    '缺少管理页资源。请使用完整的发布包，或在源码目录运行 npm ci --include=dev 和 npm run build。'
  )
  process.exitCode = 1
}
