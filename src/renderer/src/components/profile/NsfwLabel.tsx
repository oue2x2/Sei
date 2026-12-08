/**
 * NsfwLabel (261207, product call msgs 3848/3850): the small orange
 * "⚠️ NSFW" next to a character's name in the profile header, for every
 * viewer, when its persona is flagged. A flagged character stays public in
 * World; the label is all that changes for viewers (using it on Sei cloud
 * still raises the existing persona popup).
 *
 * The verdict comes from main (`persona:label-state`): the cloud row's
 * `soft_flagged` status, so every viewer sees the same thing, plus, for the
 * owner, this device's verdict for the text as saved here. Clicking the label
 * opens a small popover with the reason; the owner also gets "I believe
 * there's a mistake", which files an appeal (`persona:appeal`) and then reads
 * "Appeal sent". Editing the persona re-checks it on save, so a clean edit
 * clears the label (the page re-reads the state on every refresh).
 *
 * "NSFW" is never translated. No border lines (house button style).
 */
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PERSONA_REASON_TEXT, type PersonaLabelState, type PersonaReasonCode } from '@shared/personaModeration';
import { sei } from '../../lib/ipcClient';
import { useT } from '../../lib/i18n';
import styles from './NsfwLabel.module.css';

type T = ReturnType<typeof useT>;

export type AppealPhase = 'idle' | 'sending' | 'sent' | 'error';

/** The popover's one line: the reason, in the reader's language. */
export function nsfwReasonLine(t: T, reason_code: PersonaReasonCode | null): string {
  return reason_code
    ? t('Our system flagged this character as NSFW ({reason}).', { reason: t(PERSONA_REASON_TEXT[reason_code]) })
    : t('Our system flagged this character as NSFW.');
}

export interface NsfwPopoverBodyProps {
  reason_code: PersonaReasonCode | null;
  isOwner: boolean;
  /** 'sent' also when an earlier appeal for this text was sent. */
  phase: AppealPhase;
  /** The appeal was sent in this popover: show the thank-you line. */
  justSent: boolean;
  onAppeal: () => void;
}

/** What the popover holds (pure, so it can be rendered on its own). */
export function NsfwPopoverBody(p: NsfwPopoverBodyProps): React.ReactElement {
  const t = useT();
  const sent = p.phase === 'sent';
  return (
    <>
      <p className={styles.reason} data-nsfw="reason">
        {nsfwReasonLine(t, p.reason_code)}
      </p>
      {p.isOwner ? (
        <div className={styles.appeal}>
          <button
            type="button"
            className={styles.appealBtn}
            onClick={p.onAppeal}
            disabled={sent || p.phase === 'sending'}
            data-nsfw="appeal"
          >
            {sent ? t('Appeal sent') : t("I believe there's a mistake")}
          </button>
          {p.justSent ? (
            <p className={styles.note} data-nsfw="thanks">
              {t("Thanks. We'll take another look.")}
            </p>
          ) : null}
          {p.phase === 'error' ? (
            <p className={styles.note} data-nsfw="error">
              {t("Couldn't send. Try again later.")}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function track(event: string, props: Record<string, string | number | boolean>): void {
  try {
    sei.track(event, props);
  } catch {
    /* analytics never breaks the page */
  }
}

const POP_GAP = 6;
const POP_MARGIN = 8;

export interface NsfwLabelProps {
  characterId: string;
  /** Re-read the state when this changes (the page bumps it after a save). */
  refreshKey?: unknown;
  /** Dev screenshots only: open the popover on mount. */
  initialOpen?: boolean;
}

export function NsfwLabel({ characterId, refreshKey, initialOpen }: NsfwLabelProps): React.ReactElement | null {
  const popId = useId();
  const [state, setState] = useState<{ id: string; s: PersonaLabelState } | null>(null);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<AppealPhase>('idle');
  const [justSent, setJustSent] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    setOpen(false);
    setJustSent(false);
    void sei
      .personaLabelState?.(characterId)
      .then((s) => {
        if (!live || !s) return;
        setState({ id: characterId, s });
        setPhase(s.appeal === 'sent' ? 'sent' : 'idle');
        if (s.flagged) track('character_moderation_label_shown', { is_owner: s.is_owner });
        if (s.flagged && initialOpen) setOpen(true);
      })
      .catch(() => {
        /* no label */
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characterId, refreshKey]);

  // Under the label, inside the window. Follows the label each frame while
  // open (the page header slides in, and the page scrolls).
  useLayoutEffect(() => {
    if (!open) return;
    let raf = 0;
    const place = (): void => {
      const btn = btnRef.current;
      const el = popRef.current;
      if (btn && el) {
        const r = btn.getBoundingClientRect();
        const w = el.offsetWidth;
        const left = Math.max(POP_MARGIN, Math.min(r.left, window.innerWidth - w - POP_MARGIN));
        el.style.left = `${Math.round(left)}px`;
        el.style.top = `${Math.round(r.bottom + POP_GAP)}px`;
        el.style.visibility = 'visible';
      }
      raf = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(raf);
  }, [open]);

  // Closes on a click outside, Escape or a resize.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    const onResize = (): void => setOpen(false);
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const s = state && state.id === characterId ? state.s : null;
  if (!s?.flagged) return null;

  const appeal = async (): Promise<void> => {
    if (phase === 'sending' || phase === 'sent') return;
    setPhase('sending');
    try {
      const r = await sei.personaAppeal?.(characterId);
      if (r?.ok) {
        if (r.state === 'not_flagged') {
          // Cleared meanwhile: re-read (the label goes away).
          const next = await sei.personaLabelState?.(characterId);
          if (next) setState({ id: characterId, s: next });
          setPhase('idle');
          return;
        }
        setPhase('sent');
        setJustSent(true);
        return;
      }
      setPhase('error');
    } catch {
      setPhase('error');
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={styles.label}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-haspopup="dialog"
        data-nsfw="label"
      >
        <span aria-hidden="true">⚠️</span> NSFW
      </button>
      {open
        ? createPortal(
            <div ref={popRef} id={popId} role="dialog" aria-label="NSFW" tabIndex={-1} className={styles.pop} data-nsfw="pop">
              <NsfwPopoverBody
                reason_code={s.reason_code}
                isOwner={s.is_owner}
                phase={phase}
                justSent={justSent}
                onAppeal={() => void appeal()}
              />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
