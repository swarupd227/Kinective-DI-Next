import { useState } from 'react';
import styles from './TableView.module.css';

/** A value with something written about it: a button that shows the note under it, and hides it again. */
export function NoteValue({ value, note, row }: { value: string; note: string; row?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span>
      <button type="button" className={styles.noteToggle} aria-expanded={open} aria-label={row ? `${value}, note on ${row}` : undefined} onClick={() => setOpen((o) => !o)}>
        {value}
      </button>
      {open && <span className={styles.note}>{note}</span>}
    </span>
  );
}
