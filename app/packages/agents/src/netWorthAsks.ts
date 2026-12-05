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
/** Whether the return on assets keeps up with asset growth, or what return it would take. */
const ROA = String.raw`(?:\broa\b|\breturn on assets\b)`;
const KEEPS = String.raw`\b(?:enough|keep|keeps|hold|holds|maintain|sustain|steady)\b`;
export const ENOUGH = re(String.raw`${ROA}[^?!]*${KEEPS}[^?!]*(?:${NW}|capital ratio)`, String.raw`${ROA}[^?!]*(?:${NW}|capital ratio)[^?!]*${KEEPS}`, String.raw`\b(?:what|how much) ${ROA}\b[^?!]*\b(?:need|require)\w*\b[^?!]*(?:${NW}|capital ratio)`);
/** The growth a question about enough return names: a figure, the plan's, or neither (the recent pace). */
export function growthAsked(text: string): { growth?: number; planned?: true } {
  const n = /\bgrow\w*\b[^.?!%]{0,25}?(\d+(?:\.\d+)?)\s*%/i.exec(text) ?? /(\d+(?:\.\d+)?)\s*%(?: a year| annual(?:ly)?)? (?:asset |share |deposit )?growth\b/i.exec(text);
  if (n) return { growth: Number(n[1]) };
  return /\b(?:planned|plan|budget(?:ed)?)\b/i.test(text) ? { planned: true } : {};
}

/** The history on one chart. */
export const TREND = re(String.raw`${NW}[^.?!]*\b(?:last|past|previous) (?:\d{1,2}|two|three|four|five|eight|twelve) (?:quarters|years)\b`, String.raw`\b(?:trend|history|chart|graph|plot)\b[^.?!]*\b(?:last|past|previous) (?:\d{1,2}|two|three|eight|twelve) (?:quarters|years)\b[^.?!]*${NW}`, String.raw`${NW}[^.?!]*\bon (?:a|one) chart\b`, String.raw`\b(?:trend|history) (?:of|in) (?:our |the )?${NW}`, String.raw`${NW} (?:trend|history)\b`);
const MARKS = String.raw`(?:well[- ]capitali[sz]ed|\bcculr\b|board(?:['’]s)? floor|thresholds?|risk[- ]based)`;
export const TARGET = re(String.raw`${NW}[^.?!]*\b(?:target|plan|peers?|budget|benchmark)\b`, String.raw`\b(?:target|plan|peers?)\b[^.?!]*${NW}`, String.raw`${NW}[^?!]*?${MARKS}`, String.raw`\b(?:how (?:far|close)|distance|gap|cushion|headroom)\b[^?!]*?${NW}`);
export const EARNED = /\bwhat earned (?:our )?net worth\b/i;
/** Where deposit growth came from, which what grew the assets answers as far as the figures go. */
export const SOURCES = /\bwhere did (?:our |the )?(?:deposit|share) growth come from\b/i;
export const GREW = re(String.raw`\bwhat (?:grew|drove|changed) (?:our )?(?:total )?assets?(?: growth)?\b`, String.raw`\btotal assets? growth\b`);
export const MOVED = re(String.raw`\b(?:what|why)\b[^.?!]*${NW}[^.?!]*\b(?:mov|chang|fall|fell|drop|declin|trend|rose|ris|go(?:ing|ne)? (?:up|down)|went|lower|higher|slip)\w*`, String.raw`\bwhat(?: has)? (?:moved|drove|changed|lowered|raised) (?:our |the )?${NW}`, String.raw`\bwhat(?:['’]s| is| has been)? (?:driving|moving|behind) (?:our |the )?${NW}`, String.raw`${NW} (?:drivers?|bridge)\b`, String.raw`\bnet worth and total assets\b`, String.raw`\bhow much\b[^?!]*${NW}[^?!]*\b(?:growth|earnings)\b`);

/**
 * What sits behind the ratio, each with its own answer: deposits and whether they stay, where the money is
 * parked, growth against plan, losses, underwriting, fee income and spending. Checked in this order.
 */
export const WHY = {
  sources: SOURCES,
  stay: re(String.raw`\bwill (?:the |this |these |that |our )?(?:new |recent )?(?:deposits?|money|shares?) (?:stay|stick)\b`, String.raw`\bseasonal (?:deposits?|money|shares)\b`, String.raw`\b(?:deposits?|money)\b[^.?!]*\bseasonal\b`),
  concentration: re(String.raw`\bhow concentrated\b[^.?!]*\b(?:deposits?|shares)\b`, String.raw`\b(?:deposit|share) concentration\b`),
  parked: re(String.raw`\b(?:sitting|parked) (?:in|as) (?:cash|investments)\b`, String.raw`\bin cash or low[- ]yield`, String.raw`\blow[- ]yield(?:ing)? investments?\b`, String.raw`\bwhere is (?:the |our )?(?:new )?money (?:parked|sitting)\b`),
  plan: re(String.raw`\bgrowth\b[^.?!]*\b(?:ahead of|outrunning|outpacing)\b[^.?!]*\b(?:budget|plan|capital)\b`, String.raw`\bgrowth\b[^.?!]*\bcapital plan\b`, String.raw`\bwas (?:the |our )?growth (?:planned|in (?:the )?(?:budget|plan))\b`),
  underwriting: re(String.raw`\btighten(?:ing)?\b[^.?!]{0,30}\bunderwriting\b`),
  losses: re(String.raw`\bprovision(?: for (?:credit |loan )?losses)?\b[^.?!]*\b(?:jump\w*|rise|risen|rose|spik\w*|increas\w*|go up|went up)\b`, String.raw`\bwhich (?:loan )?portfolios?\b[^.?!]*\b(?:loss\w*|caus\w*|charge\w*)`),
  fees: re(String.raw`\bnon[- ]interest income\b[^.?!]*\b(?:drop\w*|fall\w*|fell|declin\w*|plans?|why)\b`, String.raw`\b(?:review|check)\b[^.?!]*\b(?:fee|non[- ]interest) income\b`, String.raw`\bfee (?:and non[- ]interest )?income plans?\b`),
  spending: re(String.raw`\bdiscretionary (?:spending|spend|expenses?|costs?)\b`),
  one_time: re(String.raw`\bone[- ]time (?:items?|gains?|loss(?:es)?|costs?|charges?|expenses?)\b`, String.raw`\bnon-?recurring (?:items?|income|expenses?|costs?)\b`),
};
export type Why = keyof typeof WHY;
export const whyIn = (text: string): Why | null => (Object.keys(WHY) as Why[]).find((k) => WHY[k].test(text)) ?? null;

/** A move to size before anyone decides it. */
export const MOVES = {
  certificates: re(String.raw`\b(?:cut|cutting|lower|lowering|reduc\w+)\b[^.?!]*\bcertificate (?:renewal )?rates?\b[^?!]*\b(?:net[ -]worth|growth|leav\w*)`, String.raw`\bcertificate (?:renewal )?rates?\b[^?!]*\bnet[ -]worth\b`, String.raw`\bslow(?:ing)? (?:down )?(?:deposit|share) growth\b`, String.raw`\bpromotional (?:certificate )?rates?\b`),
  runoff: re(String.raw`\blet(?:ting)?\b[^?!]*\b(?:wholesale|high[- ]cost|borrowings?|certificates?)\b[^?!]*\b(?:run ?off|leave)\b`, String.raw`\b(?:wholesale funding|high[- ]cost deposits?|borrowings?)\b[^.?!]*\brun ?off\b`),
  loan_sale: re(String.raw`\bsell(?:ing)?\b[^?!]{0,50}\bloans?\b[^?!]*\bnet[ -]worth\b`, String.raw`\bnet[ -]worth\b[^.?!]*\bsell(?:ing)?\b[^.?!]{0,50}\bloans?\b`, String.raw`\bshould we (?:consider )?sell(?:ing)?\b[^.?!]{0,40}\bloans\b`, String.raw`\bsell(?:ing)? (?:a (?:block|pool) of |\$[\d.,]+ ?(?:m|mm|million)? of )loans\b`),
  loan_rates: re(String.raw`\bpric(?:e|ing) new loans\b`, String.raw`\brais(?:e|ing) (?:new )?loan rates\b[^.?!]*\bnet[ -]worth\b`),
};
export type MoveKey = keyof typeof MOVES;
export const moveIn = (text: string): MoveKey | null => (Object.keys(MOVES) as MoveKey[]).find((k) => MOVES[k].test(text)) ?? null;
export const REPRICE = re(String.raw`\breprice\w*\b[^.?!]*\bloans?\b[^.?!]*\bdeposits?\b`, String.raw`\breprice\w*\b[^.?!]*\bdeposits?\b[^.?!]*\bloans?\b`, String.raw`\breprice\b[^.?!]*\bprotect\b[^.?!]*\bmargin\b`);
export const GROWTH_TARGET = re(String.raw`\b(?:should|could) we (?:lower|adjust|change|cut|reduce) (?:the |our )?(?:asset|share|deposit) growth target\b`, String.raw`\badjust(?:ing)? (?:the |our )?asset growth target\b`, String.raw`\b(?:asset|share|deposit) growth target\b[^.?!]*\bnet[ -]worth\b`);
export const FLOOR = re(String.raw`\b(?:set|record|change)\b[^.?!]*\b(?:board(?:['’]s)? (?:net[ -]worth )?|net[ -]worth )floor\b`);
/** A what-if's own words on the way to ALCO, and a request to review a portfolio's underwriting. */
export const AGENDA = /\bput the net worth what-if [“"]([^”"]{8,90})[”"] on the (?:alco|management) agenda\b/i;
export const REVIEW = /\bask for an underwriting review of ([a-z ,]{3,40}?) loans\b/i;

/** The sizes a question names for a move. */
export function sizesIn(move: MoveKey, text: string) {
  const plain = text.replace(/(\d),(\d{3})/g, '$1$2');
  const bps = /\b(\d{1,3})\s*(?:bp|basis points?)\b/i.exec(plain)?.[1];
  const leave = /\b(\d{1,3}(?:\.\d+)?)\s*% (?:of [^.?!]{0,30}?)?(?:leav\w*|run\w*)/i.exec(plain)?.[1];
  const sum = /\$\s?(\d+(?:\.\d+)?)\s*(m|mm|million|k|thousand|b|bn|billion)?\b/i.exec(plain);
  const unit = (sum?.[2] ?? '').toLowerCase();
  // "$50" in a bank's mouth is fifty million.
  const scale = unit.startsWith('b') ? 1e9 : unit === 'k' || unit === 'thousand' ? 1e3 : unit || Number(sum?.[1]) < 1000 ? 1e6 : 1;
  const amount = sum ? Number(sum[1]) * scale : null;
  const price = /\bat (?:a price of )?(\d{2,3}(?:\.\d+)?)(?![\d.]|\s*(?:bp|%|basis))/i.exec(plain)?.[1];
  return {
    ...(move === 'certificates' && bps ? { cut_bp: Number(bps) } : {}),
    ...(move === 'certificates' && leave ? { leave_pct: Number(leave) } : {}),
    ...((move === 'runoff' || move === 'loan_sale') && amount ? { amount } : {}),
    ...(move === 'loan_sale' && price ? { price: Number(price) } : {}),
    ...(move === 'loan_rates' && bps ? { raise_bp: Number(bps) } : {}),
  };
}

/**
 * What a credit union's CEO may ask next that DI can't work out. Each gets a plain answer saying so, with
 * what DI can show, rather than an answer to a different question.
 */
export const LIMITS = {
  below_7: re(String.raw`\b(?:have to do|need to do|would we do|steps|required|must)\b[^?!]*\b(?:below|under) (?:7(?:\.0+)? ?%|well[- ]capitali[sz]ed)`, String.raw`\bnet worth restoration\b`, String.raw`\bprompt corrective action\b[^?!]*${NW}`),
  sub_debt: re(String.raw`\bsubordinated debt\b`, String.raw`\bsub[- ]debt\b`),
};
export type Limit = keyof typeof LIMITS;
export const limitIn = (text: string): Limit | null => (Object.keys(LIMITS) as Limit[]).find((k) => LIMITS[k].test(text)) ?? null;

/** Odds belong to the simulation, which draws thousands of paths. */
const NOT_ODDS = String.raw`^(?![^]*\b(?:how likely|chance|odds|probability)\b)`;
const FOLLOW_UPS = [ENOUGH, ...Object.values(WHY), ...Object.values(MOVES), REPRICE, GROWTH_TARGET, FLOOR, AGENDA, REVIEW, ...Object.values(LIMITS)];
const ANY = [DONE, SEND, NOTE, BRIEF, OPTIONS, OUTLOOK, TREND, TARGET, EARNED, GREW, MOVED, ...FOLLOW_UPS];
const among = (all: RegExp[]) => new RegExp(String.raw`${NOT_ODDS}[^]*?(?:${all.map((r) => r.source.replace(/^\^/, '(?<![^])')).join('|')})`, 'i');
export const NET_WORTH_REQUEST = among(ANY);
/** Read word for word, with no model between: the briefing, a stress case, the follow-ups and what DI can't answer. */
export const NET_WORTH_EXACT = among([BRIEF, STRESS_ASK, ...FOLLOW_UPS]);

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
