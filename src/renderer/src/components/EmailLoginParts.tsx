/**
 * Shared pieces of the email + code login (261206) that every sign-in surface
 * renders the same way: the new-account step's birthday + Terms fields, and
 * the resend button's label. Layout and class names stay with each surface
 * (AuthChoiceScreen, and onboard/LoginCard, which onboarding and SignInModal
 * share since 261207); the copy and the
 * COPPA birthday semantics live here once.
 */
import React from 'react';
import { sei } from '../lib/ipcClient';
import { uiLocale, useT } from '../lib/i18n';
import type { EmailLoginState } from '../lib/useEmailLogin';

type T = ReturnType<typeof useT>;

/** "Send a new code", or the countdown while the resend cooldown runs. */
export function resendLabel(login: EmailLoginState, t: T, ellipsis: '…' | '...' = '…'): string {
  if (login.resending) return ellipsis === '…' ? t('Sending…') : t('Sending...');
  if (login.cooldownLeft > 0) return t('Send a new code in {n}s', { n: login.cooldownLeft });
  return t('Send a new code');
}

export interface ProfileFieldClasses {
  group?: string;
  label?: string;
  dobRow: string;
  dobSelect: string;
  tosRow: string;
  link?: string;
}

/**
 * Date of birth (F-10 COPPA gate: main computes the age and never stores the
 * date) and the Terms checkbox, for an address that has no Sei account yet.
 */
export function BirthdayAndTerms({
  login,
  classes,
}: {
  login: EmailLoginState;
  classes: ProfileFieldClasses;
}): React.ReactElement {
  const t = useT();
  const currentYear = new Date().getFullYear();
  const link = (href: string, label: string, key: number): React.ReactElement => (
    <a
      key={key}
      className={classes.link}
      href="#"
      onClick={(e) => {
        e.preventDefault();
        void sei.openExternal(href);
      }}
    >
      {label}
    </a>
  );
  return (
    <>
      <div className={classes.group}>
        <label className={classes.label}>{t('Date of birth')}</label>
        <div className={classes.dobRow}>
          <select
            className={classes.dobSelect}
            value={login.dobMonth}
            onChange={(e) => login.setDob('month', Number(e.target.value))}
            aria-label={t('Month of birth')}
          >
            <option value={0}>{t('Month')}</option>
            {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
              <option key={m} value={m}>
                {new Date(2000, m - 1, 1).toLocaleString(uiLocale(), { month: 'short' })}
              </option>
            ))}
          </select>
          <select
            className={classes.dobSelect}
            value={login.dobDay}
            onChange={(e) => login.setDob('day', Number(e.target.value))}
            aria-label={t('Day of birth')}
          >
            <option value={0}>{t('Day')}</option>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          <select
            className={classes.dobSelect}
            value={login.dobYear}
            onChange={(e) => login.setDob('year', Number(e.target.value))}
            aria-label={t('Year of birth')}
          >
            <option value={0}>{t('Year')}</option>
            {Array.from({ length: 100 }, (_, i) => currentYear - i).map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>
      </div>
      <label className={classes.tosRow}>
        <input
          type="checkbox"
          checked={login.tosChecked}
          onChange={(e) => login.setTosChecked(e.target.checked)}
          aria-label={t('I agree to the Terms of Service and Privacy Policy')}
        />
        <span>
          {/* Translated with {tos}/{privacy} intact, links re-inserted. */}
          {t('I agree to the {tos} and {privacy}')
            .split(/(\{tos\}|\{privacy\})/g)
            .map((part, i) =>
              part === '{tos}'
                ? link('https://sei.gg/terms.html', t('Terms of Service'), i)
                : part === '{privacy}'
                  ? link('https://sei.gg/privacy.html', t('Privacy Policy'), i)
                  : part,
            )}
        </span>
      </label>
    </>
  );
}
