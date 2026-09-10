import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { translate } from '@/i18n/format';
import { LocaleProvider } from '@/i18n/LocaleProvider';
import { resolveRequestLocale } from '@/i18n/server';
import './globals.css';

export async function generateMetadata(): Promise<Metadata> {
  const { locale } = await resolveRequestLocale();
  return {
    title: translate(locale, 'app.title'),
    description: translate(locale, 'app.description'),
  };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const { locale } = await resolveRequestLocale();

  return (
    <html lang={locale}>
      <body>
        <LocaleProvider initialLocale={locale} serverNowMs={Date.now()}>
          {children}
        </LocaleProvider>
      </body>
    </html>
  );
}
