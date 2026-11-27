// Shared by the table view and the lazily loaded grid, so importing it never pulls AG Grid in.

/** What a row opens and what can be done with it, by the row's position (the `__row` field). */
export interface RowNav {
  links: (string | undefined)[];
  actions: ({ label: string; link: string }[] | undefined)[];
  onNavigate: (link: string) => void;
}

/** The row's position in the block, carried through sorting and filtering. */
export const ROW_INDEX = '__row';
