// Output that never leaks secrets. Every secret storecaster resolves from your config is
// registered here and masked in all output, together with common token shapes.

const secrets = new Set();

export function registerSecret(value) {
  if (typeof value !== 'string') return;
  const v = value.trim();
  if (v.length < 6) return;
  secrets.add(v);
  // Multi-line secrets (PEM keys, JSON files): also mask each long line on its own.
  for (const line of v.split(/\r?\n/)) if (line.trim().length >= 16) secrets.add(line.trim());
}

const PATTERNS = [
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, '<bot-token>'],
  [/\bya29\.[A-Za-z0-9._-]+/g, '<access-token>'],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '<github-token>'],
  [/((?:O-)?Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<private-key>'],
  [/("(?:client_secret|private_key|access_token|password|apiKey|api_key)"\s*:\s*")[^"]*"/gi, '$1<redacted>"'],
];

export function redact(input) {
  let text = typeof input === 'string' ? input : input instanceof Error ? input.message : safeJson(input);
  // Longest first so a secret that contains another is masked whole.
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(s).join('<secret>');
  for (const [re, rep] of PATTERNS) text = text.replace(re, rep);
  return text;
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const COLORS = { red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, gray: 90, bold: 1 };

export function createLogger({ stream = process.stderr, level = process.env.STORECASTER_LOG_LEVEL || 'info', color } = {}) {
  const useColor = color ?? (stream.isTTY && !process.env.NO_COLOR);
  const paint = (name, text) => (useColor ? `\x1b[${COLORS[name]}m${text}\x1b[0m` : text);
  const levels = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };
  const min = levels[level] ?? 20;
  const write = (lvl, prefix, args) => {
    if (levels[lvl] < min) return;
    const msg = args.map((a) => redact(a)).join(' ');
    const tag = prefix ? `${paint('cyan', `[${prefix}]`)} ` : '';
    const mark = { debug: paint('gray', '·'), info: ' ', warn: paint('yellow', '!'), error: paint('red', '✗') }[lvl];
    stream.write(`${mark} ${tag}${msg}\n`);
  };
  const make = (prefix) => ({
    debug: (...a) => write('debug', prefix, a),
    info: (...a) => write('info', prefix, a),
    warn: (...a) => write('warn', prefix, a),
    error: (...a) => write('error', prefix, a),
    child: (name) => make(prefix ? `${prefix}:${name}` : name),
    paint,
  });
  return make('');
}

export const silentLogger = createLogger({ level: 'silent' });
