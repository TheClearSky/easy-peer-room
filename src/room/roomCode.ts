/**
 * Room codes and invite links.
 *
 *   code  "lunar-otter-4821" — easy to read out; names the room AND is its
 *         secret: relays only ever see a hash of it, and connection details are
 *         encrypted with a password derived from it.
 *   link  https://example.com/app/#/room/lunar-otter-4821
 *   long  any 16-128 URL-safe characters, e.g. `crypto.randomUUID()`: for
 *         rooms whose relay traffic must not be readable by guessing the code.
 *
 * The room id and password come from the code string exactly as given, so a
 * short code derives the same id as it always has.
 *
 * The code alone must be enough — people read codes out loud. (An earlier
 * design put an extra key in the link; a code TYPED without it then used a
 * different password and could never meet the room — caught by the session
 * tests.) Entry is gated by approval, and identities by signatures, so the
 * code being guessable is not what keeps strangers out.
 */

// prettier-ignore
const ADJECTIVES = [
  'amber', 'azure', 'bold', 'brave', 'bright', 'calm', 'clever', 'cosmic', 'cozy', 'crisp', 'dapper', 'dawn',
  'eager', 'early', 'fancy', 'fluffy', 'gentle', 'glad', 'golden', 'happy', 'hazy', 'jolly', 'kind', 'lively',
  'lucky', 'lunar', 'mellow', 'merry', 'misty', 'neon', 'nimble', 'noble', 'pastel', 'plucky', 'polar', 'quick',
  'quiet', 'rapid', 'rosy', 'royal', 'rusty', 'sandy', 'shiny', 'silent', 'silver', 'snowy', 'solar', 'spicy',
  'starry', 'sunny', 'swift', 'teal', 'tidy', 'velvet', 'vivid', 'warm', 'wild', 'windy', 'witty', 'zesty',
];
// prettier-ignore
const NOUNS = [
  'otter', 'panda', 'fox', 'owl', 'koala', 'lynx', 'heron', 'tiger', 'whale', 'falcon', 'badger', 'beaver',
  'comet', 'meteor', 'nebula', 'planet', 'rocket', 'galaxy', 'harbor', 'island', 'meadow', 'canyon', 'forest',
  'river', 'lotus', 'maple', 'cedar', 'willow', 'pepper', 'mango', 'peach', 'plum', 'cookie', 'muffin',
  'popcorn', 'nacho', 'pixel', 'banjo', 'violin', 'cello', 'drum', 'lantern', 'kite', 'compass', 'anchor',
  'beacon', 'bridge', 'castle', 'garden', 'temple', 'tower', 'voyage', 'zephyr', 'aurora', 'ember', 'echo',
  'quartz', 'jade', 'onyx', 'opal',
];

/** Every derived string starts with this unless an app picks its own
 *  `namespace` (watch-together uses `watch-together`). Two apps with
 *  different namespaces never meet, even on the same code. */
const DEFAULT_NAMESPACE = 'easy-peer-room';

/** The friendly kind: `adjective-noun-NNNN`. */
const SHORT_CODE = /^[a-z]+-[a-z]+-\d{4}$/;
/** The long kind: 16-128 URL-safe characters (`crypto.randomUUID()`, nanoid, base64url, hex). */
const LONG_CODE = /^[A-Za-z0-9_.~-]{16,128}$/;
/** What a typed short code with a typo looks like (`Lunar-Otter-48211`): never taken as a long code. */
const SHORT_LOOKING = /^[a-z]+-[a-z]+-[a-z0-9]*$/;

/** What people type for a short code: any case, spaces or underscores. */
const friendly = (text: string) => text.toLowerCase().replace(/[\s_]+/g, '-');

function newRoomCode(): string {
  const pick = <T>(list: readonly T[]) => list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];
  const digits = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10_000).padStart(4, '0');
  return `${pick(ADJECTIVES)}-${pick(NOUNS)}-${digits}`;
}

/**
 * Is `code` a room code, exactly as given? Either a short code
 * (`lunar-otter-4821`) or a long one: 16-128 characters from `A-Z a-z 0-9 _ . ~ -`
 * (a `crypto.randomUUID()` qualifies) that does not look like a short code.
 * `create(code)` and `join(code)` accept exactly these, and
 * `parseRoomInput(code)` returns every one of them unchanged.
 */
function isRoomCode(code: string): boolean {
  return SHORT_CODE.test(code) || (LONG_CODE.test(code) && !SHORT_LOOKING.test(friendly(code)));
}

/**
 * The room code in what someone typed or pasted, or null:
 *  - a short code, tolerant of case, spaces and underscores (`Lunar Otter 4821`);
 *  - a long code (a UUID, …), taken exactly as written (only trimmed);
 *  - a link: the last part after `#/`, so `…#/room/<code>`, `…#/listen/<code>`
 *    and any `…#/<anything>/<code>` work.
 */
function parseRoomInput(input: string): string | null {
  let text = input.trim();
  const hash = text.indexOf('#/');
  if (hash >= 0) {
    const path = text.slice(hash + 2).split(/[?#\s]/)[0];
    text = path.split('/').filter(Boolean).pop() ?? '';
  }
  try {
    text = decodeURIComponent(text).trim();
  } catch {
    return null; // a broken %-escape
  }
  const short = friendly(text);
  if (SHORT_CODE.test(short)) return short;
  return isRoomCode(text) ? text : null;
}

/** Tolerant of what people type: case, spaces, underscores, a pasted link (see `parseRoomInput`). */
function normalizeRoomCode(input: string): string | null {
  return parseRoomInput(input);
}

function inviteLink(code: string, base = `${location.origin}${location.pathname}`): string {
  return `${base}#/room/${code}`;
}

/** Trystero room id: the code is not sent to relays in the clear. */
async function transportRoomId(code: string, namespace = DEFAULT_NAMESPACE): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${namespace}-room:${code}`));
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function transportPassword(code: string, namespace = DEFAULT_NAMESPACE): string {
  return `${namespace}-code:${code}`;
}

export { DEFAULT_NAMESPACE, inviteLink, isRoomCode, newRoomCode, normalizeRoomCode, parseRoomInput, transportPassword, transportRoomId };
