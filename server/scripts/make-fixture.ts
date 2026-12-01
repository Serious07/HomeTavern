/**
 * Генератор синтетической базы для проверки режима «Память» (§13 старт-записки).
 *
 * Боевой базы для целевого масштаба («сотни тысяч сообщений») нет: 240 чатов и
 * 46 942 сообщения, крупнейший - 1107. Без фикстуры непроверенным остаётся ровно
 * то, ради чего режим затевался: размер оглавления и индекса сущностей,
 * латентность выборки, поведение memory_* таблиц, стоимость бэкфилла.
 *
 * Схема берётся НЕ копированием DDL, а импортом `config/database` из каталога
 * сборки: фикстура гарантированно имеет ту же схему, что и живое приложение,
 * включая миграции и таблицы памяти.
 *
 * Тексты детерминированы (PRNG с фиксированным зерном): повторный прогон даёт
 * байт-идентичную базу, поэтому замеры латентности сравнимы между прогонами.
 *
 * Запуск:
 *
 *   cd server && ./scripts/make-fixture.sh --messages 100000
 *
 * Живая база при этом не открывается на запись ни разу: `llm_connections`
 * копируется из неё только mode=ro (шифр ключа переносится как есть, чтобы
 * фикстура была годна к UI-проверке с реальной моделью).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import BetterSqlite3 from 'better-sqlite3';

/* ----------------------------- аргументы ----------------------------- */

const argv = process.argv.slice(2);

function flagValue(name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

function hasFlag(name: string): boolean {
  return argv.includes(`--${name}`);
}

const SERVER_DIR = path.resolve(__dirname, '..');
const TOTAL_MESSAGES = Number(flagValue('messages', '100000'));
const OUT = path.resolve(flagValue('out', path.join(SERVER_DIR, 'test', 'fixture.db')));
const SEED = Number(flagValue('seed', '20261201'));
const LOGIN = flagValue('login', 'fixture');
const PASSWORD = flagValue('password', 'fixture');
const WITH_LIVE_CONNECTIONS = !hasFlag('no-live-connections');
const LIVE_DB = path.join(SERVER_DIR, 'hometavern.db');

if (!Number.isFinite(TOTAL_MESSAGES) || TOTAL_MESSAGES < 1000) {
  console.error(`--messages должен быть >= 1000, получено "${flagValue('messages', '')}"`);
  process.exit(2);
}

/* --------------------------- детерминированный PRNG --------------------------- */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(SEED);

function pick<T>(list: readonly T[]): T {
  return list[Math.floor(rand() * list.length)];
}

function chance(probability: number): boolean {
  return rand() < probability;
}

function intBetween(min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

function take<T>(list: readonly T[], count: number): T[] {
  const pool = [...list];
  const taken: T[] = [];
  for (let i = 0; i < count && pool.length; i += 1) {
    taken.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
  }
  return taken;
}

/* ------------------------------- словарь мира ------------------------------- */

interface EntitySpec {
  kind: 'npc' | 'location' | 'item' | 'faction';
  name: string;
  aliases: string[];
  brief: string;
  /** Эволюция состояния: появляется начиная с указанной доли истории. */
  states: Array<{ at: number; text: string }>;
}

const WORLD: EntitySpec[] = [
  {
    kind: 'npc',
    name: 'Марта Ветров',
    aliases: ['ведьма', 'девушка у костра'],
    brief: 'странница, знает тропу через лес Шептов',
    states: [
      { at: 0.08, text: 'левая рука обожжена до локтя' },
      { at: 0.22, text: 'скрывает, что умеет читать чужие сны' },
      { at: 0.47, text: 'больше не спит при людях' },
      { at: 0.63, text: 'владеет ржавым ключом от каменоломни' },
      { at: 0.86, text: 'считает ГГ предателем' },
    ],
  },
  {
    kind: 'npc',
    name: 'Кром Молот',
    aliases: ['кузнец'],
    brief: 'кузнец из Белого Яра, держит долг перед Братством пепла',
    states: [
      { at: 0.05, text: 'кузница закрыта, он пьёт' },
      { at: 0.31, text: 'починил ГГ нагрудник за полцены' },
      { at: 0.58, text: 'ушёл в дозор брода' },
      { at: 0.79, text: 'ранен в плечо на переправе' },
    ],
  },
  {
    kind: 'npc',
    name: 'Исольд',
    aliases: ['лекарка'],
    brief: 'лекарка при часовне, ведёт книгу умерших',
    states: [
      { at: 0.12, text: 'лечит ожог ГГ без спросу' },
      { at: 0.4, text: 'спрятала медальон без имени' },
      { at: 0.71, text: 'вычеркнула из книги имя брата Галефа' },
    ],
  },
  {
    kind: 'npc',
    name: 'брат Галеф',
    aliases: ['Галеф', 'монах'],
    brief: 'монах часовни, торгует отпущением грехов',
    states: [
      { at: 0.16, text: 'знает о медальоне' },
      { at: 0.52, text: 'требует долю с находки' },
      { at: 0.74, text: 'пропал без вести' },
    ],
  },
  {
    kind: 'npc',
    name: 'Лира Пепел',
    aliases: ['девочка-пепел', 'Лира'],
    brief: 'подкидыш из пепелища, ходит за ГГ',
    states: [
      { at: 0.27, text: 'не разговаривает' },
      { at: 0.66, text: 'нарисовала башню Ворон угольком' },
      { at: 0.9, text: 'осталась в часовне одна' },
    ],
  },
  {
    kind: 'npc',
    name: 'Капитан Рыж',
    aliases: ['Рыж'],
    brief: 'начальник дозора брода, берёт мзду за переправу',
    states: [
      { at: 0.35, text: 'взял с ГГ монету с двойным профилем' },
      { at: 0.68, text: 'повесил двух своих на мельнице' },
    ],
  },
  {
    kind: 'npc',
    name: 'Вдовиха Соня',
    aliases: ['Соня'],
    brief: 'хозяйка трактира «Сонная собака», всё слышит',
    states: [
      { at: 0.2, text: 'поселила ГГ в комнату под лестницей' },
      { at: 0.55, text: 'отказывает Братству пепла в ночлеге' },
    ],
  },
  {
    kind: 'npc',
    name: 'Тень',
    aliases: ['безликий'],
    brief: 'тот, кто идёт по пятам и не оставляет следов',
    states: [
      { at: 0.44, text: 'виден только Марте Ветров' },
      { at: 0.82, text: 'оставил серый плащ на ступенях башни' },
    ],
  },
  { kind: 'location', name: 'башня Ворон', aliases: ['башня'], brief: 'разрушенная башня на утёсе', states: [] },
  { kind: 'location', name: 'переправа', aliases: ['брод'], brief: 'брод через Тёмную, держит дозор', states: [] },
  { kind: 'location', name: 'трактир «Сонная собака»', aliases: ['трактир'], brief: 'единственный ночлег у брода', states: [] },
  { kind: 'location', name: 'деревня Белый Яр', aliases: ['Белый Яр', 'деревня'], brief: 'выжженная половина, новая половина цела', states: [] },
  { kind: 'location', name: 'лес Шептов', aliases: ['лес'], brief: 'лес, где эхо отвечает не сразу', states: [] },
  { kind: 'location', name: 'каменоломня', aliases: ['выработка'], brief: 'заброшенная выработка, вход заперт', states: [] },
  { kind: 'location', name: 'часовня', aliases: ['часовня Тихой'], brief: 'часовня при Белом Яре, книга умерших', states: [] },
  { kind: 'location', name: 'мельница', aliases: ['старая мельница'], brief: 'мельница за рекой, крыло снято', states: [] },
  { kind: 'item', name: 'медальон без имени', aliases: ['медальон'], brief: 'медальон, на обороте стёрто имя', states: [] },
  { kind: 'item', name: 'ржавый ключ', aliases: ['ключ'], brief: 'ключ от каменоломни', states: [] },
  { kind: 'item', name: 'книга в саже', aliases: ['книга'], brief: 'книга, страницы слиплись от сажи', states: [] },
  { kind: 'item', name: 'серый плащ', aliases: ['плащ'], brief: 'плащ без хозяина', states: [] },
  { kind: 'item', name: 'монета с двойным профилем', aliases: ['монета'], brief: 'монета, которой платят за молчание', states: [] },
  { kind: 'faction', name: 'Братство пепла', aliases: ['братство'], brief: 'те, кто собирает дань пеплом сожжённого', states: [] },
  { kind: 'faction', name: 'Гильдия весов', aliases: ['гильдия'], brief: 'менялы и счетоводы брода', states: [] },
  { kind: 'faction', name: 'Дозор брода', aliases: ['дозор'], brief: 'охраняет переправу и берёт мзду', states: [] },
];

const NPCS = WORLD.filter((entity) => entity.kind === 'npc');
const LOCATIONS = WORLD.filter((entity) => entity.kind === 'location');
const ITEMS = WORLD.filter((entity) => entity.kind === 'item');
const FACTIONS = WORLD.filter((entity) => entity.kind === 'faction');

/**
 * Падежные формы: именительный | родительный | дательный | винительный |
 * творительный | предложная фраза вместе с предлогом («на переправе»,
 * «в лесу Шептов») - в/на выбирается по сущности, а не по шаблону.
 *
 * Зачем таблицей, а не шаблонами в именительном: текст без падежей
 * («у переправа», «про монета») выглядит как шум. Его читает и модель на
 * контуре B, и человек, - оба начинают выдумывать там, где просто ломаный язык.
 */
type Forms = readonly [string, string, string, string, string, string];

const FORM: Record<string, Forms> = {
  'Марта Ветров': ['Марта Ветров', 'Марты Ветров', 'Марте Ветров', 'Марту Ветров', 'Мартой Ветров', 'о Марте Ветров'],
  ведьма: ['ведьма', 'ведьмы', 'ведьме', 'ведьму', 'ведьмой', 'о ведьме'],
  'девушка у костра': [
    'девушка у костра',
    'девушки у костра',
    'девушке у костра',
    'девушку у костра',
    'девушкой у костра',
    'о девушке у костра',
  ],
  'Кром Молот': ['Кром Молот', 'Крома Молота', 'Крому Молоту', 'Крома Молота', 'Кромом Молотом', 'о Кроме Молоте'],
  кузнец: ['кузнец', 'кузнеца', 'кузнецу', 'кузнеца', 'кузнецом', 'о кузнеце'],
  Исольд: ['Исольд', 'Исольда', 'Исольду', 'Исольда', 'Исольдом', 'об Исольде'],
  лекарка: ['лекарка', 'лекарки', 'лекарке', 'лекарку', 'лекаркой', 'о лекарке'],
  'брат Галеф': ['брат Галеф', 'брата Галефа', 'брату Галефу', 'брата Галефа', 'братом Галефом', 'о брате Галефе'],
  Галеф: ['Галеф', 'Галефа', 'Галефу', 'Галефа', 'Галефом', 'о Галефе'],
  монах: ['монах', 'монаха', 'монаху', 'монаха', 'монахом', 'о монахе'],
  'Лира Пепел': ['Лира Пепел', 'Лиры Пепел', 'Лире Пепел', 'Лиру Пепел', 'Лирой Пепел', 'о Лире Пепел'],
  Лира: ['Лира', 'Лиры', 'Лире', 'Лиру', 'Лирой', 'о Лире'],
  'девочка-пепел': [
    'девочка-пепел',
    'девочки-пепел',
    'девочке-пепел',
    'девочку-пепел',
    'девочкой-пепел',
    'о девочке-пепел',
  ],
  'Капитан Рыж': ['Капитан Рыж', 'Капитана Рыжа', 'Капитану Рыжу', 'Капитана Рыжа', 'Капитаном Рыжом', 'о Капитане Рыже'],
  Рыж: ['Рыж', 'Рыжа', 'Рыжу', 'Рыжа', 'Рыжом', 'о Рыже'],
  'Вдовиха Соня': [
    'Вдовиха Соня',
    'Вдовихи Сони',
    'Вдовихе Соне',
    'Вдовиху Соню',
    'Вдовихой Соней',
    'о Вдовихе Соне',
  ],
  Соня: ['Соня', 'Сони', 'Соне', 'Соню', 'Соней', 'о Соне'],
  'Тень': ['Тень', 'Тени', 'Тени', 'Тень', 'Тенью', 'о Тени'],
  безликий: ['безликий', 'безликого', 'безликому', 'безликого', 'безликим', 'о безликом'],

  'башня Ворон': ['башня Ворон', 'башни Ворон', 'башне Ворон', 'башню Ворон', 'башней Ворон', 'на башне Ворон'],
  башня: ['башня', 'башни', 'башне', 'башню', 'башней', 'на башне'],
  переправа: ['переправа', 'переправы', 'переправе', 'переправу', 'переправой', 'на переправе'],
  брод: ['брод', 'брода', 'броду', 'брод', 'бродом', 'на броде'],
  'трактир «Сонная собака»': [
    'трактир «Сонная собака»',
    'трактира «Сонная собака»',
    'трактиру «Сонная собака»',
    'трактир «Сонная собака»',
    'трактиром «Сонная собака»',
    'в трактире «Сонная собака»',
  ],
  трактир: ['трактир', 'трактира', 'трактиру', 'трактир', 'трактиром', 'в трактире'],
  'деревня Белый Яр': [
    'деревня Белый Яр',
    'деревни Белый Яр',
    'деревне Белый Яр',
    'деревню Белый Яр',
    'деревней Белый Яр',
    'в деревне Белый Яр',
  ],
  'Белый Яр': ['Белый Яр', 'Белого Яра', 'Белому Яру', 'Белый Яр', 'Белым Яром', 'в Белом Яре'],
  деревня: ['деревня', 'деревни', 'деревне', 'деревню', 'деревней', 'в деревне'],
  'лес Шептов': ['лес Шептов', 'леса Шептов', 'лесу Шептов', 'лес Шептов', 'лесом Шептов', 'в лесу Шептов'],
  лес: ['лес', 'леса', 'лесу', 'лес', 'лесом', 'в лесу'],
  каменоломня: ['каменоломня', 'каменоломни', 'каменоломне', 'каменоломню', 'каменоломней', 'в каменоломне'],
  выработка: ['выработка', 'выработки', 'выработке', 'выработку', 'выработкой', 'в выработке'],
  часовня: ['часовня', 'часовни', 'часовне', 'часовню', 'часовней', 'в часовне'],
  'часовня Тихой': ['часовня Тихой', 'часовни Тихой', 'часовне Тихой', 'часовню Тихой', 'часовней Тихой', 'в часовне Тихой'],
  мельница: ['мельница', 'мельницы', 'мельнице', 'мельницу', 'мельницей', 'на мельнице'],
  'старая мельница': [
    'старая мельница',
    'старой мельницы',
    'старой мельнице',
    'старую мельницу',
    'старой мельницей',
    'на старой мельнице',
  ],

  'медальон без имени': [
    'медальон без имени',
    'медальона без имени',
    'медальону без имени',
    'медальон без имени',
    'медальоном без имени',
    'о медальоне без имени',
  ],
  медальон: ['медальон', 'медальона', 'медальону', 'медальон', 'медальоном', 'о медальоне'],
  'ржавый ключ': ['ржавый ключ', 'ржавого ключа', 'ржавому ключу', 'ржавый ключ', 'ржавым ключом', 'о ржавом ключе'],
  ключ: ['ключ', 'ключа', 'ключу', 'ключ', 'ключом', 'о ключе'],
  'книга в саже': ['книга в саже', 'книги в саже', 'книге в саже', 'книгу в саже', 'книгой в саже', 'о книге в саже'],
  книга: ['книга', 'книги', 'книге', 'книгу', 'книгой', 'о книге'],
  'серый плащ': ['серый плащ', 'серого плаща', 'серому плащу', 'серый плащ', 'серым плащом', 'о сером плаще'],
  плащ: ['плащ', 'плаща', 'плащу', 'плащ', 'плащом', 'о плаще'],
  'монета с двойным профилем': [
    'монета с двойным профилем',
    'монеты с двойным профилем',
    'монете с двойным профилем',
    'монету с двойным профилем',
    'монетой с двойным профилем',
    'о монете с двойным профилем',
  ],
  монета: ['монета', 'монеты', 'монете', 'монету', 'монетой', 'о монете'],

  'Братство пепла': [
    'Братство пепла',
    'Братства пепла',
    'Братству пепла',
    'Братство пепла',
    'Братством пепла',
    'о Братстве пепла',
  ],
  братство: ['братство', 'братства', 'братству', 'братство', 'братством', 'о братстве'],
  'Гильдия весов': ['Гильдия весов', 'Гильдии весов', 'Гильдии весов', 'Гильдию весов', 'Гильдией весов', 'о Гильдии весов'],
  гильдия: ['гильдия', 'гильдии', 'гильдии', 'гильдию', 'гильдией', 'о гильдии'],
  'Дозор брода': ['Дозор брода', 'Дозора брода', 'Дозору брода', 'Дозор брода', 'Дозором брода', 'о Дозоре брода'],
  дозор: ['дозор', 'дозора', 'дозору', 'дозор', 'дозором', 'о дозоре'],
};

function form(mention: string, index: number): string {
  return FORM[mention]?.[index] ?? mention;
}

function ctxFor(prefix: string, mention: string): Record<string, string> {
  return {
    [prefix]: mention,
    [`${prefix}_gen`]: form(mention, 1),
    [`${prefix}_dat`]: form(mention, 2),
    [`${prefix}_acc`]: form(mention, 3),
    [`${prefix}_ins`]: form(mention, 4),
    [`${prefix}_prep`]: form(mention, 5),
  };
}

const USER_TEMPLATES = [
  '{hero} идёт за {npc_ins}, пока тропа не делается совсем узкой.',
  '{hero} называет имя: {npc}. Ни один из сидельцев не поднимает головы.',
  '{hero} показывает {item_acc}, но показывает только половину.',
  'у {loc_gen} {hero} останавливается и считает выходы. Их два. Это плохо.',
  '{hero} не берёт {item_acc} - берёт то, что лежит рядом с ним.',
  '{hero} говорит: «{line}», и сам не верит ни одному своему слову.',
  '{hero} ищет следы у {loc_gen}; находит только свои, недельной давности.',
  '{hero} протягивает {item_acc} и ждёт, не отводя глаз.',
  'в дверях {loc_gen} {hero} сталкивается с {npc_ins}. Оба делают вид, что не заметили.',
  '{hero} считает монеты дважды, потом всё-таки отдаёт их {npc_dat}.',
  '{hero} спрашивает у {npc_gen}, что было {loc_prep}.',
  '{hero} доходит до {loc_gen} и стоит, пока не перестаёт звенеть в ушах.',
  '{hero} кладёт {item_acc} на стол и придвигает к {npc_dat}.',
  '{hero} идёт к {loc_dat}; дорога туда одна, и она плохая.',
  '{hero} молчит, пока {npc_ins} не скроется из виду.',
  '«{line}», - говорит {hero} тише, чем собирался.',
];

const NARRATION_TEMPLATES = [
  '{npc} слушает, глядя не на ГГ, а на его руки.',
  '{loc_prep:cap} лежит тот же пепел, что и неделю назад, - и тот же ветер его не сдувает.',
  '«{line}», - отвечает {npc} и добавляет уже тише: «{line2}».',
  '{npc} называет цену. Цена не про {item_acc}, цена про другое.',
  'Где-то за {loc_ins} тяжело и очень медленно закрывается дверь.',
  '{npc} впервые за вечер называет ГГ по имени, и от этого не по себе.',
  'Уголёк вспыхивает, и на миг кажется, что в комнате кто-то ещё есть.',
  'Слово о {faction_gen} переходит на шёпот; никто не подтверждает, никто не отрицает.',
  '{npc} отводит ГГ в сторону и говорит ровно три фразы, не больше.',
  'На {loc_prep:cap} - свежие следы. Обувь чужая, шаг неровный: кто-то спешил и кого-то тащил.',
  '{npc} молчит так долго, что ГГ начинает повторять вопрос про себя.',
  'Туман поднимается от воды ровно до {loc_gen} и выше не идёт.',
  'Про {item_acc} {npc} говорит одну фразу и замолкает.',
  '{npc} косится в сторону {loc_gen} и сплёвывает через плечо.',
  '{npc_dat} не нравится, что ГГ задаёт один и тот же вопрос дважды.',
  'После {loc_gen} остаётся только запах гари да чужая лошадь.',
];

const EVENT_TEMPLATES = [
  'Это потом назовут одним словом: {event}. А пока просто вечер.',
  'Соседи будут вспоминать {event} и через год, понизив голос.',
];

const LINES = [
  'мне не нужно твоё доверие, мне нужен один час',
  'если ты скажешь это при ней, я отрекусь',
  'там, наверху, был свет. я не вру',
  'заберёшь - не возвращайся',
  'спроси у мельника, что он слышал в ночь пожара',
  'мы договорились о троих, а не о семерых',
  'я запомнил не лицо, а руки',
  'это не мёд, но сегодня я пью только это',
  'братство не прощает, оно считает',
  'иди за мной и не называй меня сестрой',
  'ты обещал, что книга останется там, где лежала',
];

function render(template: string, ctx: Record<string, string>): string {
  return template.replace(/\{(\w+)(:cap)?\}/g, (whole, key: string, cap?: string) => {
    const value = ctx[key] ?? whole;
    return cap ? capitalize(value) : value;
  });
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function mentionOf(entity: EntitySpec): string {
  if (entity.aliases.length && chance(0.45)) {
    return pick(entity.aliases);
  }
  return entity.name;
}

function buildCtx(hero: string): Record<string, string> {
  return {
    hero,
    ...ctxFor('npc', mentionOf(pick(NPCS))),
    ...ctxFor('loc', mentionOf(pick(LOCATIONS))),
    ...ctxFor('item', mentionOf(pick(ITEMS))),
    ...ctxFor('faction', mentionOf(pick(FACTIONS))),
    line: pick(LINES),
    line2: pick(LINES),
    event: pick(EVENT_TITLES),
  };
}

/**
 * Реплика: 3-6 предложений, шаблоны без повторов внутри реплики. Повтор
 * одного и того же предложения три раза подряд - не шум, а артефакт
 * генератора, и он сбивал бы замеры дедупликации фактов.
 */
function buildParagraph(role: string, progress: number, hero: string): string {
  const pool = role === 'user' ? USER_TEMPLATES : NARRATION_TEMPLATES;
  const npc = pick(NPCS);
  const chosen = take(pool, intBetween(3, 5));
  const sentences = chosen.map((template) => capitalize(render(template, buildCtx(hero))));

  const activeStates = npc.states.filter((state) => progress >= state.at);
  if (activeStates.length && chance(0.35)) {
    const state = pick(activeStates);
    sentences.push(`${mentionOf(npc)}: ${state.text}.`);
  }

  if (chance(0.08)) {
    sentences.push(render(pick(EVENT_TEMPLATES), buildCtx(hero)));
  }

  return sentences.join(' ');
}


/* ------------------------------- чаты фикстуры ------------------------------- */

interface ChatSpec {
  title: string;
  context_mode: 'full' | 'memory';
  messages: number;
  characterIndex: number;
}

function buildChatSpecs(total: number): ChatSpec[] {
  const memoryLong = 600;
  const memoryShort = 40;
  const tiny = 12;
  const rest = Math.max(1000, total - memoryLong - memoryShort - tiny);

  return [
    {
      title: `Фикстура · длинный чат (${rest})`,
      context_mode: 'full',
      messages: rest,
      characterIndex: 0,
    },
    {
      title: `Фикстура · память (${memoryLong})`,
      context_mode: 'memory',
      messages: memoryLong,
      characterIndex: 1,
    },
    {
      title: `Фикстура · память короткая (${memoryShort})`,
      context_mode: 'memory',
      messages: memoryShort,
      characterIndex: 2,
    },
    {
      title: `Фикстура · новый (${tiny})`,
      context_mode: 'memory',
      messages: tiny,
      characterIndex: 3,
    },
  ];
}

interface CharacterSpec {
  name: string;
  short_description: string;
  description: string;
  personality: string;
  first_message: string;
  system_prompt: string;
}

const CHARACTERS: CharacterSpec[] = [
  {
    name: 'Марта Ветров',
    short_description: 'странница, которая знает тропу и не знает пощады',
    description:
      'Марта Ветров идёт с севера. Умеет читать чужие сны и никогда этим не хвастается. Обожжённая левая рука - единственное, о чём она врёт.',
    personality: 'сдержанная, ироничная, щедрость прячет за торгом',
    first_message:
      '*Марта сидит у костра, подбрасывая в огонь щепу, и не оборачиваясь говорит:* Ты идёшь за мной третий день. Либо догони, либо скажи, зачем тебе лес Шептов.',
    system_prompt:
      'Веди ролевую игру в мире тёмного фэнтези. Пиши за Марту Ветров: коротко, с недосказанностью, не решай за ГГ. Отвечай по-русски.',
  },
  {
    name: 'Кром Молот',
    short_description: 'кузнец, у которого долг длиннее его молота',
    description:
      'Кром держит кузницу в Белом Яре и должен Братству пепла больше, чем стоит его кузня. Пьёт ровно столько, чтобы помнить, сколько должен.',
    personality: 'прямолинейный, упрямый, верный до глупости',
    first_message:
      '*Кузнец опускает клещи на наковальню и, не поднимая глаз, говорит:* Если за нагрудником - деньги вперёд. Если за правдой - садись, но потом не плачь.',
    system_prompt:
      'Веди ролевую игру в мире тёмного фэнтези. Пиши за Крома Молота: грубовато, по делу, не решай за ГГ. Отвечай по-русски.',
  },
  {
    name: 'Вдовиха Соня',
    short_description: 'хозяйка трактира, которая всё слышит и никому не напоминает',
    description:
      'Соня держит «Сонную собаку» у брода. Знает, кто с кем приехал и кто уехал один. Сдаёт комнату под лестницей тому, кому некому сдавать.',
    personality: 'деловитая, тёплая на вид, расчётливая на деле',
    first_message:
      '*Хозяйка не перестаёт протирать стойку, хотя протирать там нечего:* Мест нет. Но для тебя - комната под лестницей, и чтобы утром тебя там не было.',
    system_prompt:
      'Веди ролевую игру в мире тёмного фэнтези. Пиши за Соню: с приглушённой иронией, через быт, не решай за ГГ. Отвечай по-русски.',
  },
  {
    name: 'Лира Пепел',
    short_description: 'подкидыш с пепелища, рисует угольком то, чего не видела',
    description:
      'Лире лет девять. Она не говорит с тех пор, как сожгли Белый Яр. Рисует одну и ту же башню - и однажды нарисовала то, чего не могла знать.',
    personality: 'молчаливая, наблюдательная, пугливая к голосам',
    first_message:
      '*Девочка сидит на ступенях часовни и рисует угольком башню. Заметив тебя, придвигает рисунок ближе к себе.*',
    system_prompt:
      'Веди ролевую игру в мире тёмного фэнтези. Пиши за Лиру: почти без слов, через действия и рисунок, не решай за ГГ. Отвечай по-русски.',
  },
];

const EVENT_TITLES = [
  'Предательство у башни',
  'Пожар на мельнице',
  'Ночёвка у костра',
  'Сделка у весов',
  'Дознавание в часовне',
  'Переправа под дождём',
  'Пропажа брата Галефа',
  'Обмен в каменоломне',
];

/* ------------------------------- сборка фикстуры ------------------------------- */

async function main(): Promise<void> {
  const startedAt = Date.now();

  if (fs.existsSync(OUT) && !hasFlag('force')) {
    console.error(`Фикстура уже есть: ${OUT}. Добавь --force, чтобы перезаписать.`);
    process.exit(1);
  }

  if (path.resolve(OUT) === LIVE_DB) {
    console.error('Отказ: цель совпадает с живой базой приложения.');
    process.exit(1);
  }

  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-fixture-'));
  process.chdir(buildDir);

  const dbModule = await import('../src/config/database');
  const db: any = dbModule.default;

  // llm_connections создаётся не в config/database, а в initLlmConnectionsTable
  // (её зовёт index.ts). Без неё перенос подключений некуда делать, а с ней
  // схема фикстуры совпадает со схемой запущенного приложения.
  const { initLlmConnectionsTable } = await import('../src/utils/llm-connections-init');
  initLlmConnectionsTable();

  const bcrypt = (await import('bcrypt')).default;
  const passwordHash = bcrypt.hashSync(PASSWORD, 10);

  // Единственный пользователь установки - администратор. Это не косметика:
  // LLMService при старте берёт активное подключение первого админа
  // (llm.service.ts _loadActiveConnectionFromDB). Без admin сервер падает на
  // .env (LLM_API_KEY/LLM_MODEL), а не на живой llm_connections, и весь контур
  // B идёт не туда. Ключ подключения остаётся зашифрованным как в живой базе.
  const user = db
    .prepare(
      `INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, 'admin') RETURNING id`
    )
    .get(LOGIN, `${LOGIN}@fixture.local`, passwordHash) as { id: number };

  const characterIds: number[] = [];
  for (const character of CHARACTERS) {
    const row = db
      .prepare(
        `INSERT INTO characters (user_id, name, description, short_description, personality, first_message, system_prompt)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`
      )
      .get(
        user.id,
        character.name,
        character.description,
        character.short_description,
        character.personality,
        character.first_message,
        character.system_prompt
      ) as { id: number };
    characterIds.push(row.id);

    db.prepare('INSERT INTO character_greetings (character_id, message, sort_order) VALUES (?, ?, 0)').run(
      row.id,
      character.first_message
    );
  }

  db.prepare(
    `INSERT INTO hero_variations (user_id, name, display_name, description, is_active)
     VALUES (?, 'ГГ', 'ГГ', 'Странник без роду; ищет того, кто сжёг Белый Яр.', 1)`
  ).run(user.id);

  db.prepare(
    `INSERT INTO system_prompts (user_id, name, description, prompt_text, is_active)
     VALUES (?, 'Фикстура · базовый', 'Эталонный системный промпт фикстуры', ?, 1)`
  ).run(user.id, 'Веди ролевую игру по-русски. Не решай за ГГ. Соблюдай тон тёмного фэнтези.');

  if (WITH_LIVE_CONNECTIONS && fs.existsSync(LIVE_DB)) {
    const live = new BetterSqlite3(LIVE_DB, { readonly: true });
    try {
      const liveTable = live
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='llm_connections'")
        .get() as { sql: string } | undefined;

      if (liveTable) {
        // DDL берётся из живой базы, а не из initLlmConnectionsTable: набор
        // колонок складывался миграциями по разным запускам, и чистая установка
        // отстаёт (например, reasoning/context_length добавляются только когда
        // таблица уже существует). Иначе переносимые строки не влезают в схему.
        const localCount = db.prepare('SELECT COUNT(*) AS count FROM llm_connections').get() as { count: number };
        if (localCount.count !== 0) {
          throw new Error(`llm_connections в сборке фикстуры не пуста (${localCount.count} строк) - нечего перезаписывать`);
        }
        db.exec('DROP TABLE llm_connections;');
        db.exec(liveTable.sql);

        const indexes = live
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='llm_connections' AND sql IS NOT NULL"
          )
          .all() as Array<{ sql: string }>;
        for (const index of indexes) {
          db.exec(index.sql);
        }

        const rows = live.prepare('SELECT * FROM llm_connections').all() as any[];
        const columns = Object.keys(rows[0] ?? {}).filter((column) => column !== 'id');
        const insert = db.prepare(
          `INSERT INTO llm_connections (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
        );
        let copied = 0;
        const copyAll = db.transaction(() => {
          for (const row of rows) {
            try {
              insert.run(...columns.map((column) => row[column]));
              copied += 1;
            } catch {
              /* чужое подключение может не пройти по ограничениям - не критично для фикстуры */
            }
          }
        });
        copyAll();
        console.log(
          `[fixture] llm_connections перенесена со схемой живой базы, строк: ${copied} (шифр ключа как есть)`
        );
      }
    } finally {
      live.close();
    }
  }

  const insertMessage = db.prepare(
    `INSERT INTO messages (chat_id, role, content, message_id, hidden, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  const chatSpecs = buildChatSpecs(TOTAL_MESSAGES);
  let created = 0;
  const chatReport: Array<{ id: number; title: string; mode: string; messages: number }> = [];

  for (const spec of chatSpecs) {
    const chat = db
      .prepare('INSERT INTO chats (user_id, character_id, title, context_mode) VALUES (?, ?, ?, ?) RETURNING id')
      .get(user.id, characterIds[spec.characterIndex], spec.title, spec.context_mode) as { id: number };

    const hero = 'ГГ';
    const createdAtBase = Date.now() - spec.messages * 90_000;

    const fill = db.transaction(() => {
      for (let index = 0; index < spec.messages; index += 1) {
        const progress = index / Math.max(1, spec.messages - 1);
        const role = index % 2 === 0 ? 'user' : 'assistant';
        const paragraph = buildParagraph(role, progress, hero);
        const createdAt = new Date(createdAtBase + index * 90_000).toISOString().replace('T', ' ').slice(0, 19);
        const messageId = chance(0.05) ? `regen-${chat.id}-${index}` : null;
        const hidden = chance(0.01) ? 1 : 0;
        insertMessage.run(chat.id, role, paragraph, messageId, hidden, createdAt);
        created += 1;
      }
    });
    fill();

    chatReport.push({ id: chat.id, title: spec.title, mode: spec.context_mode, messages: spec.messages });
  }

  db.exec('ANALYZE;');
  db.close();

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.copyFileSync(path.join(buildDir, 'hometavern.db'), OUT);
  fs.rmSync(buildDir, { recursive: true, force: true });

  const sizeMb = fs.statSync(OUT).size / (1024 * 1024);

  console.log(`[fixture] готово за ${((Date.now() - startedAt) / 1000).toFixed(1)} с: ${OUT}`);
  console.log(`[fixture] размер ${sizeMb.toFixed(1)} МБ, сообщений ${created}, пользователь ${LOGIN}/${PASSWORD}`);
  for (const chat of chatReport) {
    console.log(`[fixture]   чат ${chat.id} · ${chat.mode} · ${chat.messages} сообщений · ${chat.title}`);
  }
  console.log(`[fixture] зерно PRNG ${SEED} - повторный прогон даёт ту же базу`);
  console.log(`[fixture] UI-проверка без живой базы: ./scripts/serve-fixture.sh ${OUT}`);
}

main().catch((error) => {
  console.error('[fixture] сбой:', error);
  process.exit(1);
});
