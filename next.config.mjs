/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: [
    "127.0.0.1",
    "*.ngrok-free.app",
    "*.ngrok.app",
    "*.loca.lt",
    "*.trycloudflare.com",
  ],
  // @napi-rs/canvas тянет платформенный .node-биндинг, а unpdf грузит воркер
  // pdfjs. Если их забандлить, рендер PDF-сканов падает с «Cannot find native
  // binding» — поэтому оба резолвятся Node напрямую, как в обычном процессе.
  // ТЗ-c18 v2 §7 #9 (аудит c19, P0): typescript (9 МБ компилятор — рантайм
  // js-node-extractor/loadTypescript) и better-sqlite3 (нативный .node) тоже
  // обязаны остаться внешними для webpack-сборки next build --webpack.
  serverExternalPackages: ["@napi-rs/canvas", "unpdf", "playwright-core", "typescript", "better-sqlite3"],
  images: {
    unoptimized: true,
  },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Strict-Transport-Security", value: "max-age=63072000" },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
    ] }]
  },
}

export default nextConfig
