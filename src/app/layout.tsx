import type { Metadata } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ShortcutProvider } from '@/components/shortcuts';
import { SiteHeader } from '@/components/nav/site-header';
import { SiteFooter } from '@/components/nav/site-footer';
import { FleetProvider } from '@/lib/fleet/fleet-provider';
import { UpdateReadyNotice } from '@/components/nav/update-ready-notice';
import { NativeDialogNotice } from '@/lib/native-dialog/native-dialog-notice';
import { StorageHealthNotice } from '@/lib/storage-health/storage-health-notice';
import { MoveToApplicationsDialog } from '@/components/nav/move-to-applications-dialog';
import { HeldStateBridge } from '@/components/nav/held-state-bridge';
import { NoticeLaneProvider } from '@/components/ui/notice-lane';
import { RendererErrorReporter } from '@/components/diagnostics/renderer-error-reporter';
import { PermissionsProvider } from '@/components/permissions/permissions-provider';
import { AccountFirstRunCard } from '@/components/auth/account-first-run-card';
import { CommandNavigationProvider } from '@/components/nav/command-navigation-provider';
import { ProductFeedbackProvider } from '@/components/feedback/product-feedback-provider';
import { WorkspaceTenancyProvider } from '@/lib/tenancy/tenancy-provider';
import { AppearanceProvider } from '@/components/appearance/appearance-provider';
import { PresentationProvider } from '@/components/presentation/presentation-provider';
import { GoalVisualPreferenceProvider } from '@/components/goal-visuals/goal-visual-preference-provider';
import { APPEARANCE_BOOTSTRAP_SCRIPT } from '@/lib/appearance/bootstrap-script';
import { resolvedDistribution } from '@/lib/distribution/resolved';
import { resolveDistributionIdentity } from '@exawatt/core/distribution';
import { resolveDistributionWebIcon } from '@/lib/distribution/web-brand';

const exo2 = localFont({
  src: './fonts/Exo2-Variable-Latin.woff2',
  variable: '--font-exo2',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
});

const geistMono = localFont({
  src: './fonts/GeistMono-Variable-Latin.woff2',
  variable: '--font-geist-mono',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
});

// Clean technical grotesk for the HUD display + UI type — replaces the
// "space-font" Orbitron/Rajdhani for a professional, utilitarian read.
const geistSans = localFont({
  src: './fonts/Geist-Variable-Latin.woff2',
  variable: '--font-geist-sans',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
});

const hanken = localFont({
  src: './fonts/HankenGrotesk-Variable-Latin.woff2',
  variable: '--font-hanken',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
});

const distribution = resolvedDistribution();
const distributionIdentity = resolveDistributionIdentity(distribution);

export const metadata: Metadata = {
  // per-surface titles (ENG-016 D9): segment layouts set a plain title and
  // this template suffixes the app name, so the window switcher, ⌘Tab, and
  // history can tell surfaces apart
  title: {
    default: distributionIdentity.productName,
    template: `%s · ${distributionIdentity.productName}`,
  },
  description: 'Power your AI agents',
  icons: {
    icon: resolveDistributionWebIcon(distribution),
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${exo2.variable} ${geistMono.variable} ${geistSans.variable} ${hanken.variable}`}
      data-exa-theme="exawatt-classic-dark"
      data-exa-appearance="dark"
      data-exa-contrast="standard"
      data-exa-transparency="standard"
      data-exa-font="theme"
      data-exa-typography="classic"
      style={{
        background: 'var(--background)',
        color: 'var(--foreground)',
      }}
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{ __html: APPEARANCE_BOOTSTRAP_SCRIPT }}
        />
      </head>
      <body className="font-sans antialiased">
        {/* Outside every provider, so a provider that throws is still heard. */}
        <RendererErrorReporter />
        <AppearanceProvider>
          <PresentationProvider>
            <GoalVisualPreferenceProvider>
              <TooltipProvider>
                <CommandNavigationProvider>
                  {/* Workspace tenancy (ENG-027 W1) scopes everything below it —
                  the header switcher and every surface read the active tenant */}
                  <WorkspaceTenancyProvider>
                    <NoticeLaneProvider>
                      {/* Feedback sits above ShortcutProvider so the ⌘K palette can
                  read auth state for its quick-feedback verbs (ENG-025 F1) */}
                      <ProductFeedbackProvider>
                        <ShortcutProvider>
                          {/* Permissions (ENG-045): the first-party primer
                          before any system prompt, and the registry's status */}
                          <PermissionsProvider>
                            <FleetProvider>
                              <SiteHeader />
                              <UpdateReadyNotice />
                              {/* BUG-339: every folder request fails here */}
                              <NativeDialogNotice />
                              {/* BUG-359: a save that is failing, and the way
                          out of a damaged settings or Sessions file */}
                              <StorageHealthNotice />
                              {/* BUG-305: an official build outside Applications */}
                              <MoveToApplicationsDialog />
                              {/* BUG-260: where the operator stood survives a restart */}
                              <HeldStateBridge />
                              {/* one-time, dismissible, never a gate (ENG-030
                          OS0.1); it gates itself on signed-out app surfaces */}
                              <AccountFirstRunCard />
                              {children}
                            </FleetProvider>
                          </PermissionsProvider>
                        </ShortcutProvider>
                      </ProductFeedbackProvider>
                    </NoticeLaneProvider>
                  </WorkspaceTenancyProvider>
                </CommandNavigationProvider>
              </TooltipProvider>
              <SiteFooter />
            </GoalVisualPreferenceProvider>
          </PresentationProvider>
        </AppearanceProvider>
      </body>
    </html>
  );
}
