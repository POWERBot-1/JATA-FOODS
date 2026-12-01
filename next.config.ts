import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // The editorial sources are 3000px wide. Never request larger optimizer derivatives.
  images: { deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2560, 3000] },
  reactStrictMode: true,
};

export default nextConfig;
