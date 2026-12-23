import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { PortalShell } from "@/components/app/PortalShell";
import { ImpersonationBanner } from "@/components/admin/ImpersonationBanner";
import { SupportAssistantWidget } from "@/components/support-assistant/SupportAssistantWidget";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/authOptions";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { OrganizationTime } from "@/components/OrganizationTime";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Unestra Admin Portal",
  description: "Multi-tenant Unestra admin web portal",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Pages must be rendered per request: the content policy allows scripts by a
  // number that is different each time. See src/lib/security-headers.ts.
  await headers();
  const timeZone = await getOrganizationTimeZone((await getServerSession(authOptions))?.organizationId);
  return (
    <html lang="en">
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-emerald-700 focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
        >
          Skip to main content
        </a>
        <Providers>
          <ImpersonationBanner />
          <OrganizationTime timeZone={timeZone}>
            <PortalShell>{children}</PortalShell>
          </OrganizationTime>
          <SupportAssistantWidget />
        </Providers>
      </body>
    </html>
  );
}
