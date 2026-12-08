import { useEffect, useState } from 'react';
import { api, ApiError } from './api';
import { useI18n } from './i18n';
import type { BootPayload, User } from './types';
import { Icon, Spinner, useToast } from './ui';

interface Props {
  user: User;
  boot: BootPayload;
  onUserUpdated: (user: User) => void;
  onLocale: (locale: 'en' | 'ar') => void;
  onTheme: (theme: 'dark' | 'light') => void;
  onSignOut: () => void;
}

const providerLabels: Record<string, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
  apple: 'Apple',
  github: 'GitHub',
};

export function SettingsPanel({ user, boot, onUserUpdated, onLocale, onTheme, onSignOut }: Props) {
  const { t, locale } = useI18n();
  const toast = useToast();

  const [username, setUsername] = useState(user.username);
  const [avatarUrl, setAvatarUrl] = useState(user.avatar_url ?? '');
  const [email, setEmail] = useState(user.email);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingEmail, setSavingEmail] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    setUsername(user.username);
    setAvatarUrl(user.avatar_url ?? '');
    setEmail(user.email);
  }, [user]);

  const saveProfile = async () => {
    setSavingProfile(true);
    try {
      const data = await api.patch<{ user: User }>('/auth/profile', {
        username: username.trim(),
        avatarUrl: avatarUrl.trim(),
      });
      onUserUpdated(data.user);
      toast.push(t('settings.saved'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSavingProfile(false);
    }
  };

  const saveEmail = async () => {
    setSavingEmail(true);
    try {
      const data = await api.patch<{ user: User }>('/auth/email', { email: email.trim() });
      onUserUpdated(data.user);
      toast.push(t('settings.saved'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSavingEmail(false);
    }
  };

  const savePassword = async () => {
    if (newPassword.length < 8) {
      toast.push(t('auth.passwordHint'), 'error');
      return;
    }
    setSavingPassword(true);
    try {
      await api.post('/auth/password', {
        currentPassword: currentPassword || undefined,
        newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      toast.push(t('settings.passwordUpdated'), 'success');
    } catch (err) {
      toast.push(err instanceof ApiError ? err.message : t('common.error'), 'error');
    } finally {
      setSavingPassword(false);
    }
  };

  const changeLanguage = async (next: 'en' | 'ar') => {
    onLocale(next);
    try {
      const data = await api.patch<{ user: User }>('/auth/profile', { locale: next });
      onUserUpdated(data.user);
    } catch {
      /* language still applies locally */
    }
  };

  const changeTheme = async (next: 'dark' | 'light') => {
    onTheme(next);
    try {
      const data = await api.patch<{ user: User }>('/auth/profile', { theme: next });
      onUserUpdated(data.user);
    } catch {
      /* theme still applies locally */
    }
  };

  return (
    <div className="panel-scroll">
      <div className="panel-header">
        <div>
          <h2>{t('settings.title')}</h2>
          <p className="muted">{t('settings.subtitle')}</p>
        </div>
      </div>

      <div className="settings-grid">
        <section className="card">
          <header className="card-head">
            <Icon name="users" size={16} />
            <h3>{t('settings.profile')}</h3>
          </header>
          <div className="profile-row">
            <span className="avatar avatar-lg">
              {avatarUrl ? <img src={avatarUrl} alt="" /> : user.username.slice(0, 1).toUpperCase()}
            </span>
            <div className="profile-meta">
              <strong>{user.username}</strong>
              <span className="badge badge-accent">{t(`common.${user.role}`)}</span>
              <small className="muted">
                {t('settings.memberSince')} {new Date(user.created_at).toLocaleDateString(locale === 'ar' ? 'ar' : 'en')}
              </small>
            </div>
          </div>
          <label className="field">
            <span>{t('common.username')}</span>
            <input value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={32} />
          </label>
          <label className="field">
            <span>{t('settings.avatarUrl')}</span>
            <input value={avatarUrl} onChange={(event) => setAvatarUrl(event.target.value)} placeholder="https://…" />
          </label>
          <div className="card-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void saveProfile()} disabled={savingProfile}>
              {savingProfile ? <Spinner size={13} /> : <Icon name="check" size={14} />}
              {t('common.save')}
            </button>
          </div>
        </section>

        <section className="card">
          <header className="card-head">
            <Icon name="mail" size={16} />
            <h3>{t('settings.emailAddress')}</h3>
          </header>
          <label className="field">
            <span>{t('common.email')}</span>
            <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <div className="card-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void saveEmail()} disabled={savingEmail}>
              {savingEmail ? <Spinner size={13} /> : null}
              {t('settings.updateEmail')}
            </button>
          </div>
        </section>

        <section className="card">
          <header className="card-head">
            <Icon name="lock" size={16} />
            <h3>{t('settings.security')}</h3>
          </header>
          {boot.hasPassword === false ? <p className="muted small">{t('settings.noPassword')}</p> : null}
          <label className="field">
            <span>{t('common.currentPassword')}</span>
            <input
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              autoComplete="current-password"
            />
          </label>
          <label className="field">
            <span>{t('common.newPassword')}</span>
            <input
              type="password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              autoComplete="new-password"
              minLength={8}
            />
            <small className="muted">{t('auth.passwordHint')}</small>
          </label>
          <div className="card-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void savePassword()} disabled={savingPassword}>
              {savingPassword ? <Spinner size={13} /> : <Icon name="lock" size={14} />}
              {t('settings.updatePassword')}
            </button>
          </div>
        </section>

        <section className="card">
          <header className="card-head">
            <Icon name="globe" size={16} />
            <h3>{t('settings.appearance')}</h3>
          </header>
          <div className="field">
            <span>{t('common.language')}</span>
            <div className="segmented">
              <button type="button" className={locale === 'en' ? 'active' : ''} onClick={() => void changeLanguage('en')}>
                {t('common.english')}
              </button>
              <button type="button" className={locale === 'ar' ? 'active' : ''} onClick={() => void changeLanguage('ar')}>
                {t('common.arabic')}
              </button>
            </div>
          </div>
          <div className="field">
            <span>{t('common.theme')}</span>
            <div className="segmented">
              <button type="button" className={user.theme === 'dark' ? 'active' : ''} onClick={() => void changeTheme('dark')}>
                {t('common.dark')}
              </button>
              <button type="button" className={user.theme === 'light' ? 'active' : ''} onClick={() => void changeTheme('light')}>
                {t('common.light')}
              </button>
            </div>
          </div>
        </section>

        <section className="card">
          <header className="card-head">
            <Icon name="key" size={16} />
            <h3>{t('settings.connectedAccounts')}</h3>
          </header>
          <ul className="connection-list">
            {Object.keys(providerLabels).map((provider) => {
              const connection = boot.connections?.find((item) => item.provider === provider);
              const configured = Boolean(boot.providers[provider]?.configured);
              return (
                <li key={provider}>
                  <span className="connection-name">
                    <Icon name={provider === 'github' ? 'github' : 'globe'} size={15} />
                    {providerLabels[provider]}
                  </span>
                  {connection ? (
                    <span className="badge badge-ok">{t('common.yes')}</span>
                  ) : configured ? (
                    <a className="btn btn-ghost btn-sm" href={`/api/${provider}/start`}>
                      {t('common.open')}
                    </a>
                  ) : (
                    <span className="badge">{t('auth.oauthNotConfigured')}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>

        <section className="card">
          <header className="card-head">
            <Icon name="logout" size={16} />
            <h3>{t('settings.account')}</h3>
          </header>
          <p className="muted small">
            {t('settings.memberSince')}: {new Date(user.created_at).toLocaleDateString(locale === 'ar' ? 'ar' : 'en')}
          </p>
          <div className="card-actions">
            <button type="button" className="btn btn-danger btn-sm" onClick={onSignOut}>
              <Icon name="logout" size={14} /> {t('common.signOut')}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
