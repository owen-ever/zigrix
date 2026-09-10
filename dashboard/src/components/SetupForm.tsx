'use client';

import { useState } from 'react';
import { useLocale } from '@/i18n/LocaleProvider';
import { authFormErrorFromPayload, describeAuthError, type AuthFormError } from '@/lib/auth-errors';
import { LocaleSwitcher } from './LocaleSwitcher';
import styles from './AuthForm.module.css';

type SetupError =
  | { stage: 'mismatch' }
  | { stage: 'setup'; error: AuthFormError }
  | { stage: 'login'; error: AuthFormError };

export function SetupForm() {
  const { t } = useLocale();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<SetupError | null>(null);

  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);

    if (password !== passwordConfirm) {
      setError({ stage: 'mismatch' });
      return;
    }

    setLoading(true);
    try {
      const setupResponse = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

      const setupPayload: unknown = await setupResponse.json().catch(() => ({}));
      if (!setupResponse.ok) {
        setError({ stage: 'setup', error: authFormErrorFromPayload(setupPayload) });
        return;
      }

      const loginResponse = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

      const loginPayload: unknown = await loginResponse.json().catch(() => ({}));
      if (!loginResponse.ok) {
        setError({ stage: 'login', error: authFormErrorFromPayload(loginPayload) });
        return;
      }

      window.location.href = '/';
    } catch {
      setError({ stage: 'setup', error: { kind: 'generic', code: null } });
    } finally {
      setLoading(false);
    }
  };

  const errorText = error === null
    ? null
    : error.stage === 'mismatch'
      ? t('setup.passwordMismatch')
      : describeAuthError(t, error.error, error.stage === 'login' ? 'setup.autoLoginFailed' : 'setup.failed');
  const errorCode = error !== null && error.stage !== 'mismatch' && error.error.kind === 'generic'
    ? error.error.code
    : null;

  return (
    <main className={styles.page}>
      <section className={styles.card}>
        <div className={styles.cardHeading}>
          <h1 className={styles.title}>{t('setup.title')}</h1>
          <LocaleSwitcher />
        </div>
        <p className={styles.desc}>{t('setup.description')}</p>

        <form className={styles.form} onSubmit={onSubmit}>
          <label>
            {t('auth.username')}
            <input value={username} autoComplete="username" onChange={(e) => setUsername(e.target.value)} required />
          </label>

          <label>
            {t('setup.passwordMin')}
            <input type="password" autoComplete="new-password" minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>

          <label>
            {t('setup.passwordConfirm')}
            <input type="password" autoComplete="new-password" minLength={8} value={passwordConfirm} onChange={(e) => setPasswordConfirm(e.target.value)} required />
          </label>

          <button type="submit" className={styles.submit} disabled={loading}>
            {loading ? t('setup.submitting') : t('setup.submit')}
          </button>
        </form>

        {errorText ? (
          <p className={styles.error} role="alert">
            {errorText}
            {errorCode ? <> <code>{errorCode}</code></> : null}
          </p>
        ) : null}
      </section>
    </main>
  );
}
