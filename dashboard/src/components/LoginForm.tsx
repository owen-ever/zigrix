'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useLocale } from '@/i18n/LocaleProvider';
import { authFormErrorFromPayload, describeAuthError, type AuthFormError } from '@/lib/auth-errors';
import { LocaleSwitcher } from './LocaleSwitcher';
import styles from './AuthForm.module.css';

export function LoginForm() {
  const { t } = useLocale();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<AuthFormError | null>(null);
  const [showSetupLink, setShowSetupLink] = useState(false);

  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setShowSetupLink(false);
    setLoading(true);

    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        const formError = authFormErrorFromPayload(payload);
        if (formError.kind === 'code' && formError.code === 'setup_required') {
          setShowSetupLink(true);
        }
        setError(formError);
        return;
      }

      window.location.href = '/';
    } catch {
      setError({ kind: 'generic', code: null });
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className={styles.page}>
      <section className={styles.card}>
        <div className={styles.cardHeading}>
          <h1 className={styles.title}>{t('login.title')}</h1>
          <LocaleSwitcher />
        </div>
        <p className={styles.desc}>{t('login.description')}</p>

        <form className={styles.form} onSubmit={onSubmit}>
          <label>
            {t('auth.username')}
            <input value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} required />
          </label>

          <label>
            {t('auth.password')}
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>

          <button type="submit" className={styles.submit} disabled={loading}>
            {loading ? t('login.submitting') : t('login.submit')}
          </button>
        </form>

        {error ? (
          <p className={styles.error} role="alert">
            {describeAuthError(t, error, 'login.failed')}
            {error.kind === 'generic' && error.code ? <> <code>{error.code}</code></> : null}
          </p>
        ) : null}
        {showSetupLink ? (
          <Link href="/setup" className={styles.link}>
            {t('login.setupLink')}
          </Link>
        ) : null}
      </section>
    </main>
  );
}
