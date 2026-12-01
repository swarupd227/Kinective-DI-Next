// Which net worth question was asked: the patterns the Net Worth agent reads, and the stress a
// question describes. Kept apart from the answers so each can be read on its own.

export const NW = String.raw`(?:net[ -]worth(?: ratio)?|\bnwr\b)`;
const re = (...parts: string[]) => new RegExp(parts.join('|'), 'i');

export const DONE = re(String.raw`\bwhat (?:have we done|is being done|did we do|are we doing)\b[^.?!]*${NW}`, String.raw`${NW} actions?\b[^.?!]*\b(?:so far|status|taken|open)\b`);
// A row's button says “Put “repay borrowings from cash” on the ALCO agenda”; the longer wording works too.
export const SEND = /\b(?:add the net worth option to |put [“"](?=lower [a-z ]+ rates|repay borrowings|cut loan losses|trim operating expense|slow asset growth))([a-z0-9 %.-]{4,80}?)[”"]? (?:to|on) the alco agenda\b/i;
export const NOTE = re(String.raw`\b(?:draft|write|prepare|brief)\b[^.?!]*\b(?:board|supervisory committee)\b[^.?!]*${NW}`, String.raw`\b(?:draft|write|prepare)\b[^.?!]*${NW}[^.?!]*\b(?:board|supervisory committee)\b`);
/** The whole question at once: the split, the earnings, the trend, the outlook and what to do. */
export const BRIEF = re(String.raw`^(?=[\s\S]*${NW})(?=[\s\S]*(?:\brecommend|\bline[- ]by[- ]line\b))`, String.raw`\bbrief me\b[^.?!]*${NW}`, String.raw`${NW} (?:briefing|review)\b`);
export const OPTIONS = re(String.raw`\b(?:how (?:can|do|could|should|would) (?:we|i)(?! (?:compare|stack|measure)\b)|what (?:can|should) (?:we|i) do|options|levers|actions)\b[^.?!]*${NW}`, String.raw`\b(?:improve|raise|lift|protect|increase|defend|strengthen) (?:our |the )?${NW}`);
const STRESSED = [String.raw`\bstress\w*\b[\s\S]*${NW}`, String.raw`${NW}[\s\S]*\bstress`, String.raw`\bif\b[^.?!]*\b(?:losses|charge[- ]offs|provisions?|rates)\b[^.?!]*${NW}`, String.raw`${NW}[^.?!]*\bif\b[^.?!]*\b(?:losses|charge[- ]offs|provisions?|rates)\b`];
export const STRESS_ASK = re(...STRESSED);
export const OUTLOOK = re(String.raw`${NW}[^.?!]*\b(?:if|heading|outlook|projected|projection|next year|next (?:four|eight|4|8) quarters)\b`, String.raw`\bproject(?: (?:our|the))? ${NW}`, String.raw`\bif\b[^.?!]*\b(?:shares?|deposits?|assets?|earnings|net income|roa|return on assets)\b[^.?!]*${NW}`, String.raw`\bwhen (?:would|could|will|does) [^.?!]*${NW}[^.?!]*\b(?:below|under|cross)`, ...STRESSED);
/** The history on one chart. */
export const TREND = re(String.raw`${NW}[^.?!]*\b(?:last|past|previous) (?:\d{1,2}|two|three|four|five|eight|twelve) (?:quarters|years)\b`, String.raw`\b(?:trend|history|chart|graph|plot)\b[^.?!]*\b(?:last|past|previous) (?:\d{1,2}|two|three|eight|twelve) (?:quarters|years)\b[^.?!]*${NW}`, String.raw`${NW}[^.?!]*\bon (?:a|one) chart\b`, String.raw`\b(?:trend|history) (?:of|in) (?:our |the )?${NW}`, String.raw`${NW} (?:trend|history)\b`);
const MARKS = String.raw`(?:well[- ]capitali[sz]ed|\bcculr\b|board(?:['’]s)? floor|thresholds?|risk[- ]based)`;
export const TARGET = re(String.raw`${NW}[^.?!]*\b(?:target|plan|peers?|budget|benchmark)\b`, String.raw`\b(?:target|plan|peers?)\b[^.?!]*${NW}`, String.raw`${NW}[^?!]*?${MARKS}`, String.raw`\b(?:how (?:far|close)|distance|gap|cushion|headroom)\b[^?!]*?${NW}`);
export const EARNED = /\bwhat earned (?:our )?net worth\b/i;
/** Where deposit growth came from, which what grew the assets answers as far as the figures go. */
export const SOURCES = /\bwhere did (?:our |the )?(?:deposit|share) growth come from\b/i;
export const GREW = re(String.raw`\bwhat (?:grew|drove|changed) (?:our )?(?:total )?assets?(?: growth)?\b`, String.raw`\btotal assets? growth\b`, SOURCES.source);
export const MOVED = re(String.raw`\b(?:what|why)\b[^.?!]*${NW}[^.?!]*\b(?:mov|chang|fall|fell|drop|declin|trend|rose|ris|go(?:ing|ne)? (?:up|down)|went|lower|higher|slip)\w*`, String.raw`\bwhat(?: has)? (?:moved|drove|changed|lowered|raised) (?:our |the )?${NW}`, String.raw`\bwhat(?:['’]s| is| has been)? (?:driving|moving|behind) (?:our |the )?${NW}`, String.raw`${NW} (?:drivers?|bridge)\b`, String.raw`\bnet worth and total assets\b`, String.raw`\bhow much\b[^?!]*${NW}[^?!]*\b(?:growth|earnings)\b`);

/**
 * What a credit union's CEO may ask next that DI can't work out yet. Each gets a plain answer saying
 * so, with what DI can show, rather than an answer to a different question.
 */
export const LIMITS = {
  loan_sale: re(String.raw`\bsell(?:ing)?\b[^.?!]{0,50}\bloans?\b[^.?!]*${NW}`, String.raw`${NW}[^.?!]*\bsell(?:ing)?\b[^.?!]{0,50}\bloans?\b`, String.raw`\bshould we (?:consider )?sell(?:ing)?\b[^.?!]{0,40}\bloans\b`),
  below_7: re(String.raw`\b(?:have to do|need to do|would we do|steps|required|must)\b[^?!]*\b(?:below|under) (?:7(?:\.0+)? ?%|well[- ]capitali[sz]ed)`, String.raw`\bnet worth restoration\b`, String.raw`\bprompt corrective action\b[^?!]*${NW}`),
  sub_debt: re(String.raw`\bsubordinated debt\b`, String.raw`\bsub[- ]debt\b`),
  deposit_stay: re(String.raw`\bwill (?:the |this |these |that |our )?(?:new |recent )?(?:deposits?|money|shares?) (?:stay|stick)\b`, String.raw`\bseasonal (?:deposits?|money|shares)\b`, String.raw`\b(?:deposits?|money)\b[^.?!]*\bseasonal\b`),
  depositors: re(String.raw`\bhow concentrated\b[^.?!]*\b(?:deposits?|shares)\b`, String.raw`\b(?:deposit|share) concentration\b`),
  one_time: re(String.raw`\bone[- ]time (?:items?|gains?|loss(?:es)?|costs?|charges?|expenses?)\b`, String.raw`\bnon-?recurring (?:items?|income|expenses?|costs?)\b`),
  discretionary: re(String.raw`\bdiscretionary (?:spending|spend|expenses?|costs?)\b`),
  underwriting: re(String.raw`\btighten(?:ing)?\b[^.?!]{0,30}\bunderwriting\b`),
};
export type Limit = keyof typeof LIMITS;
export const limitIn = (text: string): Limit | null => (Object.keys(LIMITS) as Limit[]).find((k) => LIMITS[k].test(text)) ?? null;

/** Odds belong to the simulation, which draws thousands of paths. */
const NOT_ODDS = String.raw`^(?![^]*\b(?:how likely|chance|odds|probability)\b)`;
const ANY = [DONE, SEND, NOTE, BRIEF, OPTIONS, OUTLOOK, TREND, TARGET, EARNED, GREW, MOVED, ...Object.values(LIMITS)];
const among = (all: RegExp[]) => new RegExp(String.raw`${NOT_ODDS}[^]*?(?:${all.map((r) => r.source.replace(/^\^/, '(?<![^])')).join('|')})`, 'i');
export const NET_WORTH_REQUEST = among(ANY);
/** Read word for word, with no model between: the briefing, a stress case and what DI can't answer. */
export const NET_WORTH_EXACT = among([BRIEF, STRESS_ASK, ...Object.values(LIMITS)]);

/** The stress a question describes over the recent pace, or null when it describes none. */
export function stressIn(text: string, usual: { lossesUpPct: number; ratesBp: number }) {
  const named = /\bstress/i.test(text);
  const LOSS = String.raw`(?:loan |credit )?(?:losses|charge[- ]offs|provisions?)`;
  const amount = new RegExp(String.raw`\b${LOSS}\b(?:(?!\brates?\b)[^.?!]){0,30}?\b(double[sd]?|triple[sd]?|(?:up|rise[sn]?|rose|increase[sd]?|higher|grow[sn]?|jump\w*)\b(?:\s*(?:by\s*)?(\d{1,4})\s*%)?)`, 'i').exec(text);
  const dearer = new RegExp(String.raw`\b(higher|doubled?|tripled?|more|rising) ${LOSS}\b`, 'i').exec(text);
  const word = (amount?.[1] ?? dearer?.[1] ?? '').toLowerCase();
  const lossesUpPct = amount?.[2] ? Number(amount[2]) : word.startsWith('trip') ? 200 : word ? usual.lossesUpPct : null;
  const moved = /\brates?\b(?:(?!\b(?:losses|charge)\b)[^.?!]){0,30}?\b(up|rise[sn]?|rose|rising|increase[sd]?|higher|down|fall\w*|fell|drop\w*|cut)\b(?:[^.?!]{0,15}?(\d{3})\s*(?:bp|basis))?/i.exec(text) ?? /\b(rise|increase|jump|fall|drop|cut) in rates\b/i.exec(text);
  const signed = /([+−-])\s*(\d{3})\s*(?:bp|basis)/i.exec(text);
  const down = moved ? /down|fall|fell|drop|cut/i.test(moved[1]!) : signed ? signed[1] !== '+' : false;
  const size = Number(moved?.[2] ?? signed?.[2] ?? (moved || /\brate (?:shock|move)\b/i.test(text) ? usual.ratesBp : 0));
  const ratesBp = moved || signed || /\brate (?:shock|move)\b/i.test(text) ? (down ? -size : size) : null;
  if (lossesUpPct === null && ratesBp === null) return named ? { ...usual } : null;
  return { lossesUpPct: lossesUpPct ?? 0, ratesBp: ratesBp ?? 0 };
}
