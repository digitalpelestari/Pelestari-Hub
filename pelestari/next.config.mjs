/** @type {import('next').NextConfig} */
const nextConfig = {
    serverExternalPackages: ["pdfjs-dist"],
    experimental: {
        serverActions: {
            bodySizeLimit: "15mb",
        },
        proxyClientMaxBodySize: "15mb",
    },
}

export default nextConfig