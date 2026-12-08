import { useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { useI18n } from './i18n';
import type { BootPayload, User } from './types';
import { Icon, Spinner, useToast } from './ui';

interface Props {
  boot: BootPayload;
  onAuthed: () => void;
}

const providers: Array<{ id: string; icon: string }> = [
  { id: 'google', icon: 'globe' },
  { id: 'microsoft', icon: 'server' },
  { id: 'apple', icon: 'sparkles' },
  { id: 'github', icon: 'github' },
];

export function AuthScreen({ boot, onAuthed }: Props) {
  const { t, locale, setLocale } = useI18n();
  const toast = useToast();
  const [mode, setMode] = useState<'login' | 'register'>(boot.userCount === 0 ? 'register' : 'login');
  const [identifier, setIdentifier] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const registrationOpen = boot.settings.registrationEnabled;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      if (mode === 'login') {
        await api.post<{ user: User }>('/auth/login', { identifier: identifier.trim(), password });
      } else {
        await api.post<{ user: User }>('/auth/register', {
          email: email.trim(),
          username: username.trim(),
          password,
          locale,
        });
      }
      toast.push(mode === 'login' ? t('auth.welcome') : t('projects.title'), 'success');
      onAuthed();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : t('common.error');
      setError(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page">
      <section className="auth-hero">
        <div className="brand brand-lg">
          {boot.settings.logoUrl ? (
            <img src={boot.settings.logoUrl} alt="" className="brand-logo" />
          ) : (
            <span className="brand-mark">
              <Icon name="sparkles" size={20} />
            </span>
          )}
          <span className="brand-name">{boot.settings.platformName}</span>
        </div>
        <h1>{t('auth.heroTitle')}</h1>
        <p className="auth-hero-text">{t('auth.heroText')}</p>
        <ul className="auth-points">
          {(['auth.point1', 'auth.point2', 'auth.point3', 'auth.point4'] as const).map((key) => (
            <li key={key}>
              <Icon name="check" size={15} />
              <span>{t(key)}</span>
            </li>
          ))}
        </ul>
        <div className="auth-hero-foot">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setLocale(locale === 'en' ? 'ar' : 'en')}
          >
            <Icon name="globe" size={15} /> {locale === 'en' ? 'العربية' : 'English'}
          </button>
        </div>
      </section>

      <section className="auth-panel">
        <div className="auth-card">
          {/* Below 1024px the hero is hidden, so the language switch must live in the card. */}
          <div className="auth-card-top">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setLocale(locale === 'en' ? 'ar' : 'en')}
            >
              <Icon name="globe" size={15} /> {locale === 'en' ? 'العربية' : 'English'}
            </button>
          </div>
          <div className="auth-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={mode === 'login' ? 'active' : ''}
              onClick={() => {
                setMode('login');
                setError(null);
              }}
            >
              {t('common.signIn')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'register'}
              className={mode === 'register' ? 'active' : ''}
              onClick={() => {
                setMode('register');
                setError(null);
              }}
            >
              {t('common.signUp')}
            </button>
          </div>

          <h2>{mode === 'login' ? t('auth.welcome') : t('common.signUp')}</h2>
          <p className="muted">{mode === 'login' ? t('auth.signInSubtitle') : t('auth.registerSubtitle')}</p>

          {mode === 'register' && boot.userCount === 0 ? <div className="notice notice-accent">{t('auth.ownerNotice')}</div> : null}
          {mode === 'register' && !registrationOpen ? <div className="notice notice-warn">{t('auth.registrationClosed')}</div> : null}

          <form onSubmit={submit} className="auth-form">
            {mode === 'login' ? (
              <label className="field">
                <span>{t('common.identifier')}</span>
                <input
                  type="text"
                  autoComplete="username"
                  value={identifier}
                  onChange={(event) => setIdentifier(event.target.value)}
                  required
                  minLength={3}
                  placeholder="you@example.com"
                />
              </label>
            ) : (
              <>
                <label className="field">
                  <span>{t('common.email')}</span>
                  <input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                    placeholder="you@example.com"
                  />
                </label>
                <label className="field">
                  <span>{t('common.username')}</span>
                  <input
                    type="text"
                    autoComplete="username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    required
                    minLength={3}
                    maxLength={32}
                    pattern="[a-zA-Z0-9_.\-]+"
                    placeholder="nova-builder"
                  />
                </label>
              </>
            )}
            <label className="field">
              <span>{t('common.password')}</span>
              <input
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                minLength={8}
                placeholder="••••••••"
              />
              {mode === 'register' ? <small className="muted">{t('auth.passwordHint')}</small> : null}
            </label>

            {error ? <div className="notice notice-error">{error}</div> : null}

            <button
              type="submit"
              className="btn btn-primary btn-block"
              disabled={busy || (mode === 'register' && !registrationOpen)}
            >
              {busy ? <Spinner size={15} /> : <Icon name="arrowLeft" size={16} className="flip-rtl" />}
              {mode === 'login' ? t('common.signIn') : t('common.create')}
            </button>
          </form>

          <div className="auth-divider">
            <span>{t('auth.orDivider')}</span>
          </div>

          <div className="oauth-row">
            {providers.map((provider) => {
              const info = boot.providers[provider.id];
              const enabled = Boolean(info?.configured);
              return enabled ? (
                <a key={provider.id} className="btn btn-ghost oauth-btn" href={`/api/${provider.id}/start`}>
                  <Icon name={provider.icon} size={16} />
                  {info?.label ?? provider.id}
                </a>
              ) : (
                <span key={provider.id} className="btn btn-ghost oauth-btn disabled" aria-disabled="true" title={t('auth.oauthNotConfigured')}>
                  <Icon name={provider.icon} size={16} />
                  {info?.label ?? provider.id}
                </span>
              );
            })}
          </div>
          <p className="auth-switch muted">
            {mode === 'login' ? t('auth.noAccount') : t('auth.haveAccount')}{' '}
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setMode(mode === 'login' ? 'register' : 'login');
                setError(null);
              }}
            >
              {mode === 'login' ? t('common.signUp') : t('common.signIn')}
            </button>
          </p>
        </div>
      </section>
    </div>
  );
}
