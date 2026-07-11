import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "AuDDiobooks",
  description: "Personal AuDDiobooks library — EPUB reader + Kokoro TTS",
  // Explicit icon config — only the favicon, no Apple Touch Icon.
  // Next.js auto-generates appropriate <link rel="icon"> tags from
  // app/icon.png (any size) at build time; we pin it here so no
  // platform-specific icon metadata gets emitted.
  icons: {
    icon: "/icon.png",
  },
};

// FOCT prevention: inline theme initialization before first paint. Reuses the
// same `mc-theme` localStorage key as Mission Control so the chosen theme
// carries over between the two apps.
const FOCT_SCRIPT = `
(function(){
  try {
    var t = localStorage.getItem('mc-theme') || 'system';
    var r = document.documentElement;
    if (t === 'system') {
      t = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    r.setAttribute('data-theme', t);
  } catch(e) {}
})();
`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: FOCT_SCRIPT }} />
      </head>
      <body className={`${inter.variable} font-sans antialiased`} suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
