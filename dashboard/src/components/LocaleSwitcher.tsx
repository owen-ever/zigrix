'use client';

import { useLocale } from '@/i18n/LocaleProvider';
import { LOCALE_ENDONYMS, SUPPORTED_LOCALES } from '@/i18n/locales';
import styles from './LocaleSwitcher.module.css';

export function LocaleSwitcher() {
  const { locale, setLocale, t } = useLocale();

  return (
    <div className={styles.switcher} role="group" aria-label={t('locale.switcherLabel')}>
      {SUPPORTED_LOCALES.map((candidate) => (
        <button
          key={candidate}
          type="button"
          lang={candidate}
          className={candidate === locale ? styles.optionActive : styles.option}
          aria-pressed={candidate === locale}
          data-locale-option={candidate}
          onClick={() => setLocale(candidate)}
        >
          {LOCALE_ENDONYMS[candidate]}
        </button>
      ))}
    </div>
  );
}
