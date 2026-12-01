/**
 * Разбор текстовых контрактов режима «Память» (§11 плана).
 *
 * Чистые функции без доступа к базе и к LLM: их можно покрыть контуром A и
 * гонять на бракованных выводах модели. Правило §9.3: вывод, который не
 * распарсился, - это не ошибка генерации, а rejected/фоллбэк, поэтому парсеры
 * толерантные и никогда не бросают исключение на мусорном входе.
 */

export type EntityKind = 'hero' | 'npc' | 'location' | 'event' | 'item' | 'faction' | string;

export interface ParsedEntity {
  name: string;
  kind: EntityKind;
  aliases: string[];
  descriptor: string;
}

export interface ParsedFact {
  entityName: string;
  entityKind: string;
  slot: string;
  text: string;
  messageIds: number[];
}

export interface ParsedLink {
  from: string;
  to: string;
  kind: string;
  messageIds: number[];
}

export interface ParsedEvent {
  title: string;
  whenLabel: string;
  leadUp: string;
  outcome: string;
  participants: string[];
  messageIds: number[];
}

export interface ParsedHeroState {
  slot: string;
  text: string;
}

/**
 * Правка уже заведенной сущности: «незнакомка» перестала быть безымянной,
 * кузнец лишился руки. Отдельная секция (а не плюс в СУЩНОСТИ) нужна затем,
 * чтобы у модели был честный способ обновлять запись, не заводя дубль: прежний
 * запрет «не повторяй то, что уже в словаре» глушил любые обновления.
 */
export interface ParsedEntityUpdate {
  name: string;
  descriptor: string;
  aliases: string[];
  messageIds: number[];
}

/**
 * Заявление об идентичности (§8.2.4): «тот же, что раньше был безымянным».
 * oldName - как записано в словаре (например, «незнакомка»), newName - как её
 * назвали в отрезке. Разрешает авто-переименование только при якоре из
 * сообщений; спорное уходит в предложение.
 */
export interface ParsedIdentity {
  oldName: string;
  newName: string;
  messageIds: number[];
}

export interface ParsedExtraction {
  entities: ParsedEntity[];
  updates: ParsedEntityUpdate[];
  identities: ParsedIdentity[];
  facts: ParsedFact[];
  links: ParsedLink[];
  events: ParsedEvent[];
  heroState: ParsedHeroState[];
  /** Строки, которые парсер увидел, но не смог разобрать. */
  rejectedLines: string[];
  /** Секции, которые модель не вернула вовсе. */
  missingSections: string[];
  ok: boolean;
}

export interface AgentPlan {
  entities: string[];
  readMessages: number[];
  want: { timeline: string[]; links: boolean; sceneState: boolean };
  notes: string;
  enough: boolean;
  enoughBrief: string;
}

export interface PlanSanitizerLimits {
  maxMessages?: number;
  maxEntities?: number;
  maxTimeline?: number;
}

export interface SanitizedPlan {
  plan: AgentPlan;
  rejected: { names: string[]; messageIds: number[] };
  truncated: { messages: number; entities: number; timeline: number };
}

export const SECTION_KEYS = {
  entities: 'СУЩНОСТИ',
  updates: 'ОБНОВЛЕНИЯ',
  identities: 'ИДЕНТИЧНОСТЬ',
  facts: 'ФАКТЫ',
  links: 'СВЯЗИ',
  event: 'СОБЫТИЯ',
  heroState: 'СОСТОЯНИЕ ГГ',
} as const;

/**
 * Написание заголовков модель меняет от прогона к прогону (единственное число
 * вместо множественного). Разбор принимает канон и эти варианты, приводя их к
 * канону: иначе раздел считается отсутствующим и его содержимое теряется.
 */
const SECTION_ALIASES: Record<string, string> = {
  СОБЫТИЕ: SECTION_KEYS.event,
  ХРОНОЛОГИЯ: SECTION_KEYS.event,
  ОБНОВЛЕНИЕ: SECTION_KEYS.updates,
  ДЕСКРИПТОРЫ: SECTION_KEYS.updates,
  КОГО: SECTION_KEYS.entities,
};

/**
 * Секции, отсутствие которых считается нарушением формата. ИДЕНТИЧНОСТЬ и
 * ОБНОВЛЕНИЯ опциональны: в отрезке мог не представиться никто и могла не
 * измениться суть ни одной записи, - и то, и другое не повод помечать вывод
 * сломанным.
 */
export const REQUIRED_SECTION_KEYS: string[] = [
  SECTION_KEYS.entities,
  SECTION_KEYS.facts,
  SECTION_KEYS.links,
  SECTION_KEYS.event,
  SECTION_KEYS.heroState,
];

/**
 * Нормализация имени для сопоставления (§8.2). Ё -> е, нижний регистр,
 * пунктуация и кавычки в мусор, пробелы в один. Без стемминга и без
 * «умного» сокращения: ложное слияние дороже пропущенного кандидата.
 */
export function normalizeName(name: string): string {
  return (name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'’`.,!:;?()\[\]{}|—–-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Хеш-ключ сущности: тип + нормализованное имя (уникальность в чате, §2.2). */
export function entityKey(kind: EntityKind, name: string): string {
  return `${(kind || 'npc').toLowerCase().trim()}::${normalizeName(name)}`;
}

/** Ссылки на сообщения: "40122-40123, 40126" -> [40122, 40123, 40126]. */
export function parseMessageRefs(raw: string | undefined, maxIds = 50): number[] {
  if (!raw) return [];
  const ids: number[] = [];
  const pattern = /(\d+)\s*(?:-|—|…|\.\.)\s*(\d+)|(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null && ids.length < maxIds) {
    if (match[3]) {
      ids.push(parseInt(match[3], 10));
    } else {
      const from = parseInt(match[1], 10);
      const to = parseInt(match[2], 10);
      const start = Math.min(from, to);
      const end = Math.max(from, to);
      for (let id = start; id <= end && ids.length < maxIds; id++) ids.push(id);
    }
  }
  return Array.from(new Set(ids)).sort((a, b) => a - b);
}

/**
 * Делит вывод на секции по строкам-ключам. Ключи нечувствительны к регистру и
 * к двоеточию в другом регистре; markdown-обёртка и BOM снимаются.
 */
export function splitSections(text: string): Map<string, string[]> {
  const cleaned = stripFences(text);
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  sections.set('', []);

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    const keyMatch = /^([А-ЯЁA-Z][А-ЯЁA-Z ]{2,})\s*:?\s*$/.exec(line.toUpperCase());
    if (keyMatch && isKnownKey(keyMatch[1].trim())) {
      current = canonicalKey(keyMatch[1].trim());
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (!line) continue;
    sections.get(current ?? '')!.push(rawLine);
  }

  return sections;
}

function isKnownKey(key: string): boolean {
  const known = Object.values(SECTION_KEYS) as string[];
  return known.includes(key) || key in SECTION_ALIASES;
}

/** Вариант написания -> канонический заголовок раздела. */
function canonicalKey(key: string): string {
  return SECTION_ALIASES[key] ?? key;
}

/** Снимает ```-обёртку, BOM и неразрывные пробелы. */
export function stripFences(text: string): string {
  if (!text) return '';
  let out = text.replace(/^\uFEFF/, '').replace(/\u00A0/g, ' ');
  const fence = /^\s*```[a-zA-Z]*\s*\n([\s\S]*?)\n?\s*```\s*$/.exec(out);
  if (fence) out = fence[1];
  return out;
}

/** Разбор строки вида "имя | поле: значение | голое_значение". */
function splitFields(line: string): { head: string; bare: string[]; fields: Map<string, string> } {
  const parts = line.split('|').map((p) => p.trim()).filter((p) => p.length > 0);
  const head = parts.shift() ?? '';
  const bare: string[] = [];
  const fields = new Map<string, string>();
  for (const part of parts) {
    const kv = /^([а-яА-ЯёЁa-zA-Z_ -]{1,40}):\s*(.*)$/.exec(part);
    if (kv) {
      fields.set(kv[1].trim().toLowerCase(), kv[2].trim());
    } else {
      bare.push(part);
    }
  }
  return { head, bare, fields };
}

const REF_KEYS = ['сообщения', 'сообщение', 'msg', 'msgs', 'sources', 'message_ids', 'message_id'];
const REF_LIKE = /^\d+\s*([-—,…,]\s*\d+\s*)*$/;

function isRefKey(key: string): boolean {
  return REF_KEYS.includes(key);
}

function getRefValue(fields: Map<string, string>): string {
  for (const key of REF_KEYS) {
    const value = fields.get(key);
    if (value) return value;
  }
  return '';
}

function parseAliases(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;]|\/(?!\/)/g)
    .map((a) => a.trim())
    .filter((a) => a.length > 0 && normalizeName(a).length > 0);
}

function stripBullet(line: string): string {
  return line.replace(/^[+\-*•=]+/, '').trim();
}

function parseEntityLine(line: string, defaultKind: EntityKind = 'npc'): ParsedEntity | null {
  const body = stripBullet(line);
  if (!body) return null;
  const { head, bare, fields } = splitFields(body);

  let kind = defaultKind;
  let name = head;

  const kindFromHead = /^([a-zA-Zа-яА-ЯёЁ]+)\s*[:=]\s*(.+)$/.exec(head);
  if (kindFromHead) {
    kind = kindFromHead[1].toLowerCase();
    name = kindFromHead[2].trim();
  }
  const kindField = fields.get('тип') || fields.get('kind') || fields.get('type');
  if (kindField) kind = kindField.toLowerCase();

  name = name.replace(/^["«](.+?)["»]$/, '$1').trim();
  if (!name) return null;

  return {
    name,
    kind,
    aliases: parseAliases(fields.get('алиасы') || fields.get('aliases')),
    descriptor:
      fields.get('дескриптор') ||
      fields.get('описание') ||
      fields.get('descriptor') ||
      bare.join(' | '),
  };
}

/**
 * Строка раздела ОБНОВЛЕНИЯ: «- незнакомка | дескриптор: Марта, дочь кузнеца |
 * сообщения: 119». Имя обязательно, остальное факультативно: пустой дескриптор
 * не затирает записанный (сервер подхватывает только непустые значения).
 */
function parseEntityUpdateLine(line: string): ParsedEntityUpdate | null {
  const body = stripBullet(line);
  if (!body) return null;
  const { head, bare, fields } = splitFields(body);
  if (!head) return null;

  const name = head.replace(/^["«](.+?)["»]$/, '$1').trim();
  if (!name) return null;

  return {
    name,
    descriptor:
      fields.get('дескриптор') ||
      fields.get('описание') ||
      fields.get('descriptor') ||
      fields.get('brief') ||
      bare.filter((part) => !REF_LIKE.test(part)).join(' | '),
    aliases: parseAliases(fields.get('алиасы') || fields.get('aliases')),
    messageIds: parseMessageRefs(getRefValue(fields) || bare.filter((part) => REF_LIKE.test(part)).join(', ')),
  };
}

/**
 * Модель регулярно дописывает ссылки на сообщения прямо в текст факта
 * ("её называют Анастасия Владимировна сообщения: 62136"), не разделяяpipe'ом.
 * Отделяем: ссылки в right, текст слева - чистый.
 */
function extractTrailingRefs(value: string): { text: string; refs: string } {
  const match = /\s*(?:сообщения|сообщение|msg|msgs|sources)\s*:\s*(\d+(?:\s*[-—,…,]\s*\d+)*)\s*$/i.exec(value);
  if (!match) return { text: value.trim(), refs: '' };
  return { text: value.slice(0, match.index).trim(), refs: match[1] };
}

function parseFactLine(line: string): ParsedFact | null {
  const body = stripBullet(line);
  if (!body) return null;
  const { head, bare, fields } = splitFields(body);

  let entityName = head;
  let entityKind = 'npc';
  const ref = /^([a-zA-Zа-яА-ЯёЁ]+)\s*=\s*(.+)$/.exec(head);
  if (ref) {
    entityKind = ref[1].toLowerCase();
    entityName = ref[2].trim();
  }

  // "npc=Марта | state | текст | сообщения: 40122": слот и текст идут
  // отдельными частями без двоеточия, именованные поля - с двоеточием.
  const textParts = bare.filter((p) => !REF_LIKE.test(p));
  const bareRefs = bare.filter((p) => REF_LIKE.test(p));
  const slot = textParts.length ? textParts[0] : 'note';
  let text = textParts.length > 1 ? textParts.slice(1).join(' ') : '';
  if (!text) {
    // Модель склеила слот и текст одним полем ("цель: найти кузнеца").
    const extra = Array.from(fields.entries()).find(([key]) => !isRefKey(key));
    if (extra) text = `${extra[0]}: ${extra[1]}`;
  }
  const trailing = extractTrailingRefs(text);
  text = trailing.text;
  const refsRaw = getRefValue(fields) || bareRefs.join(', ') || trailing.refs;

  if (!entityName || !text) return null;

  return {
    entityName: entityName.replace(/^["«](.+?)["»]$/, '$1'),
    entityKind,
    slot,
    text,
    messageIds: parseMessageRefs(refsRaw),
  };
}

function parseLinkLine(line: string): ParsedLink | null {
  const body = stripBullet(line);
  if (!body) return null;
  const parts = body.split('|').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;

  const endpoints = parts[0].split(/->|→|=>/).map((p) => p.trim()).filter(Boolean);
  if (endpoints.length < 2) return null;

  let kind = '';
  const messageIds: number[] = [];
  for (const part of parts.slice(1)) {
    if (/^\d+([-—,…,\s]\s*\d+)*$/.test(part)) {
      messageIds.push(...parseMessageRefs(part));
    } else if (!kind) {
      kind = part;
    }
  }

  if (!kind) return null;
  return { from: endpoints[0], to: endpoints[1], kind: kind.toLowerCase(), messageIds };
}

function parseEventLine(line: string): ParsedEvent | null {
  const body = stripBullet(line);
  if (!body) return null;
  const { head, bare, fields } = splitFields(body);
  if (!head) return null;

  const refsRaw = getRefValue(fields) || bare.filter((p) => REF_LIKE.test(p)).join(', ');
  // "= Заголовок | ночь 4 | предшествовало: ... | итог: ..." - метка времени идёт
  // первой голой частью, ключей у неё нет (модель пишет «чтв 27.11.2025 10:17»).
  const whenBare = bare.find((p) => !REF_LIKE.test(p)) ?? '';

  return {
    title: head,
    whenLabel: fields.get('когда') || fields.get('when') || whenBare,
    leadUp: fields.get('предшествовало') || fields.get('lead_up') || fields.get('leadup') || '',
    outcome: fields.get('итог') || fields.get('outcome') || '',
    participants: parseAliases(fields.get('участники') || fields.get('участник') || fields.get('participants')),
    messageIds: parseMessageRefs(refsRaw),
  };
}

/**
 * Разбор строки идентичности (§8.2.4). Разделитель - `=>` или `→`, чтобы не
 * путать с `kind=имя` в фактах: `- незнакомка => Алиса | сообщения: 62136`.
 */
function parseIdentityLine(line: string): ParsedIdentity | null {
  const body = stripBullet(line);
  if (!body) return null;
  const { head, fields } = splitFields(body);

  const pair = /(.+?)\s*(?:=>|→|->)\s*(.+)/.exec(head);
  if (!pair) return null;

  const oldName = pair[1].trim().replace(/^["«](.+?)["»]$/, '$1');
  const newName = pair[2].trim().replace(/^["«](.+?)["»]$/, '$1');
  if (!oldName || !newName) return null;

  return {
    oldName,
    newName,
    messageIds: parseMessageRefs(getRefValue(fields)),
  };
}

function parseHeroStateLine(line: string): ParsedHeroState | null {
  const body = stripBullet(line);
  if (!body) return null;
  const kv = /^([a-zA-Zа-яА-ЯёЁ_]{1,24}):\s*(.+)$/.exec(body);
  if (kv) return { slot: kv[1].toLowerCase(), text: kv[2].trim() };
  return { slot: 'note', text: body };
}

/** Разбор вывода экстрактора (§11). Пустой/мусорный вывод -> ok=false, без исключения. */
export function parseExtractionOutput(text: string): ParsedExtraction {
  const sections = splitSections(text);
  const rejectedLines: string[] = [];

  const entities = (sections.get(SECTION_KEYS.entities) ?? [])
    .map((l) => parseEntityLine(l))
    .filter((e): e is ParsedEntity => e !== null);
  (sections.get(SECTION_KEYS.entities) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseEntityLine(l)) rejectedLines.push(l);
  });

  const updates = (sections.get(SECTION_KEYS.updates) ?? [])
    .map((l) => parseEntityUpdateLine(l))
    .filter((u): u is ParsedEntityUpdate => u !== null);
  (sections.get(SECTION_KEYS.updates) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseEntityUpdateLine(l)) rejectedLines.push(l);
  });

  const identities = (sections.get(SECTION_KEYS.identities) ?? [])
    .map((l) => parseIdentityLine(l))
    .filter((i): i is ParsedIdentity => i !== null);
  (sections.get(SECTION_KEYS.identities) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseIdentityLine(l)) rejectedLines.push(l);
  });

  const facts = (sections.get(SECTION_KEYS.facts) ?? [])
    .map((l) => parseFactLine(l))
    .filter((f): f is ParsedFact => f !== null);
  (sections.get(SECTION_KEYS.facts) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseFactLine(l)) rejectedLines.push(l);
  });

  const links = (sections.get(SECTION_KEYS.links) ?? [])
    .map((l) => parseLinkLine(l))
    .filter((l): l is ParsedLink => l !== null);
  (sections.get(SECTION_KEYS.links) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseLinkLine(l)) rejectedLines.push(l);
  });

  const events = (sections.get(SECTION_KEYS.event) ?? [])
    .map((l) => parseEventLine(l))
    .filter((e): e is ParsedEvent => e !== null);
  (sections.get(SECTION_KEYS.event) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseEventLine(l)) rejectedLines.push(l);
  });

  const heroState = (sections.get(SECTION_KEYS.heroState) ?? [])
    .map((l) => parseHeroStateLine(l))
    .filter((h): h is ParsedHeroState => h !== null);
  (sections.get(SECTION_KEYS.heroState) ?? []).forEach((l) => {
    if (stripBullet(l) && !parseHeroStateLine(l)) rejectedLines.push(l);
  });

  const missingSections = REQUIRED_SECTION_KEYS.filter((k) => !sections.has(k));

  const gotAnything =
    entities.length + updates.length + identities.length + facts.length + links.length + events.length + heroState.length > 0;
  const ok = gotAnything && rejectedLines.length === 0;

  return { entities, updates, identities, facts, links, events, heroState, rejectedLines, missingSections, ok };
}

/** Разбор вывода засеивателя: только секция СУЩНОСТИ. */
export function parseSeedOutput(text: string): { entities: ParsedEntity[]; rejectedLines: string[]; ok: boolean } {
  const sections = splitSections(text);
  const lines = sections.get(SECTION_KEYS.entities) ?? [];
  const entities: ParsedEntity[] = [];
  const rejectedLines: string[] = [];
  for (const line of lines) {
    const entity = parseEntityLine(line);
    if (entity) entities.push(entity);
    else if (stripBullet(line)) rejectedLines.push(line);
  }
  return { entities, rejectedLines, ok: entities.length > 0 && rejectedLines.length === 0 };
}

/**
 * Разбор плана композера: JSON, как в §9.2. Терпимость к ```-обёртке, к
 * тексту до/после JSON и к обрезанному хвосту (последний случай - попытка
 * закрыть скобки, не удалась - ok=false).
 */
export function parseAgentPlanOutput(text: string): { plan: AgentPlan | null; error: string | null } {
  const cleaned = stripFences(text || '');
  const start = cleaned.indexOf('{');
  if (start < 0) return { plan: null, error: 'нет открывающей скобки' };

  const candidates: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        candidates.push(cleaned.slice(start, i + 1));
        break;
      }
    }
  }

  if (candidates.length === 0) {
    const truncated = cleaned.slice(start);
    const closed = truncateCloseBraces(truncated);
    if (!closed) return { plan: null, error: 'обрезанный JSON, закрыть не удалось' };
    candidates.push(closed);
  }

  for (const candidate of candidates) {
    try {
      return { plan: normalizePlan(JSON.parse(candidate)), error: null };
    } catch {
      /* пробуем следующий */
    }
  }
  return { plan: null, error: 'JSON не парсится' };
}

/** Стек незакрытых `{`/`[` и признак незакрытой строки. */
function scanJsonStack(text: string): { stack: string[]; inString: boolean } {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{' || char === '[') stack.push(char);
    else if (char === '}' || char === ']') stack.pop();
  }

  return { stack, inString };
}

/**
 * Попытка спасти обрезанный JSON: отбросить незакрытое значение и дописать
 * закрывающие скобки в правильном порядке. Возвращает null, если спасать нечего.
 */
function truncateCloseBraces(raw: string): string | null {
  let out = raw.trim().replace(/[,]+$/, '');
  let { stack, inString } = scanJsonStack(out);
  if (!stack.length && !inString) return null;

  if (inString) {
    const lastQuote = out.lastIndexOf('"');
    const before = out.slice(0, lastQuote);
    const cut = Math.max(before.lastIndexOf(','), before.lastIndexOf('['), before.lastIndexOf('{'));
    const keepBracket = cut >= 0 && (out[cut] === '[' || out[cut] === '{');
    out = cut >= 0 ? out.slice(0, keepBracket ? cut + 1 : cut) : out.slice(0, Math.max(0, lastQuote));
  }

  out = out.replace(/[,\s]+$/, '');
  ({ stack, inString } = scanJsonStack(out));
  if (inString || !stack.length) return null;

  const closers = [...stack].reverse().map((open) => (open === '{' ? '}' : ']')).join('');
  return out + closers;
}

function asArray(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === '') return [];
  return [value];
}

function normalizePlan(raw: any): AgentPlan {
  const want = raw?.want ?? {};
  return {
    entities: asArray(raw?.entities).map((v) => String(v)).filter(Boolean),
    readMessages: asArray(raw?.read_messages).map((v) => Number(v)).filter((v) => Number.isFinite(v)),
    want: {
      timeline: asArray(want?.timeline).map((v) => String(v)).filter(Boolean),
      links: want?.links === true,
      sceneState: want?.scene_state === true || want?.sceneState === true,
    },
    notes: typeof raw?.notes === 'string' ? raw.notes : '',
    enough: raw?.enough === true,
    enoughBrief: typeof raw?.brief === 'string' ? raw.brief : '',
  };
}

/**
 * Санитайз плана (§9.3): id только из предъявленного whitelist'а, имена только
 * из словаря чата, лимиты сверху. Всё лишнее уходит в rejected, а не в правку
 * лора. Модель не должна уметь достать сообщение, которого ей не показывали.
 */
export function sanitizeAgentPlan(
  plan: AgentPlan,
  allowedMessageIds: Set<number>,
  knownNames: Map<string, string>,
  limits: PlanSanitizerLimits = {}
): SanitizedPlan {
  const maxMessages = limits.maxMessages ?? 30;
  const maxEntities = limits.maxEntities ?? 8;
  const maxTimeline = limits.maxTimeline ?? 2;

  const rejected = { names: [] as string[], messageIds: [] as number[] };

  const entities: string[] = [];
  for (const name of plan.entities) {
    const resolved = knownNames.get(normalizeName(name));
    if (resolved && !entities.includes(resolved)) entities.push(resolved);
    else if (!resolved) rejected.names.push(name);
  }

  const readMessages: number[] = [];
  for (const id of plan.readMessages) {
    if (allowedMessageIds.has(id)) {
      if (!readMessages.includes(id)) readMessages.push(id);
    } else {
      rejected.messageIds.push(id);
    }
  }

  const timeline: string[] = [];
  for (const name of plan.want.timeline) {
    const resolved = knownNames.get(normalizeName(name));
    if (resolved && !timeline.includes(resolved)) timeline.push(resolved);
    else if (!resolved) rejected.names.push(name);
  }

  const truncated = {
    messages: Math.max(0, readMessages.length - maxMessages),
    entities: Math.max(0, entities.length - maxEntities),
    timeline: Math.max(0, timeline.length - maxTimeline),
  };

  return {
    plan: {
      ...plan,
      entities: entities.slice(0, maxEntities),
      readMessages: readMessages.slice(0, maxMessages),
      want: { ...plan.want, timeline: timeline.slice(0, maxTimeline) },
    },
    rejected,
    truncated,
  };
}
