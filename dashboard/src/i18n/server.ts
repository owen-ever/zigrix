import { cookies, headers } from 'next/headers';

import { LOCALE_COOKIE_NAME, resolveLocale, type LocaleResolution } from './locales';

/** Resolves the request locale for server components: cookie > browser KO/EN > Korean. */
export async function resolveRequestLocale(): Promise<LocaleResolution> {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  return resolveLocale({
    cookie: cookieStore.get(LOCALE_COOKIE_NAME)?.value ?? null,
    acceptLanguage: headerStore.get('accept-language'),
  });
}
