import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styles from './TableView.module.css';

/** Room a note of a few lines needs under its value. */
const NOTE_ROOM = 200;

/** Where the floating note sits: under its value, or over it near the foot of the window, always inside it. */
const place = (button: HTMLElement): { top?: number; bottom?: number; left: number; width: number } => {
  const r = button.getBoundingClientRect();
  const width = Math.min(420, window.innerWidth - 32);
  const left = Math.max(16, Math.min(r.right - width, window.innerWidth - width - 16));
  const below = window.innerHeight - r.bottom;
  return below < NOTE_ROOM && r.top > below ? { bottom: window.innerHeight - r.top + 4, left, width } : { top: r.bottom + 4, left, width };
};

/**
 * A value with something written about it: a button that shows the note, and hides it again. In a card the
 * note opens under the value; in a grid (`float`) it floats over the rows, so a narrow column never makes a
 * tall row.
 */
export function NoteValue({ value, note, row, float = false }: { value: string; note: string; row?: string; float?: boolean }) {
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<ReturnType<typeof place> | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();

  // A floating note closes on Escape, a press elsewhere, or anything moving under it.
  useEffect(() => {
    if (!open || !float) return;
    const close = () => setOpen(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    const press = (e: Event) => {
      if (!button.current?.contains(e.target as Node) && !panel.current?.contains(e.target as Node)) close();
    };
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', press);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', press);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open, float]);

  const toggle = () => {
    if (!open && float && button.current) setAt(place(button.current));
    setOpen((o) => !o);
  };

  return (
    <span>
      <button ref={button} type="button" className={styles.noteToggle} aria-expanded={open} aria-controls={open ? id : undefined} aria-label={row ? `${value}, note on ${row}` : undefined} onClick={toggle}>
        {value}
      </button>
      {open && !float && (
        <span id={id} className={styles.note}>
          {note}
        </span>
      )}
      {open &&
        float &&
        at &&
        createPortal(
          <div ref={panel} id={id} role="note" className={styles.notePanel} style={at}>
            {note}
          </div>,
          document.body,
        )}
    </span>
  );
}
