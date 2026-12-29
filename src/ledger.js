// Ledger core: the shape of the state, the operations that change it, and the rules
// that keep it honest. Pure functions, no SillyTavern or browser dependencies, so the
// same code runs in the extension, in the replay tool and under `node --test`.
//
// The ledger is never stored. It is rebuilt by applying, in chat order, the operations
// saved on each message (see fold). That is what makes swipes, edits, deletes and
// branches work without special handling.

export const LEDGER_VERSION = 1;

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** Where `a` is relative to `b`. The first ten are what extraction is asked for. */
export const RELATIONS = [
    'in front of', 'behind', 'beside', 'across from', 'on top of', 'underneath',
    'astride', 'in the lap of', 'carrying', 'carried by',
    // Reverse views of the two relations above that have no partner in the list.
    'straddled by', 'holding in lap',
];

const INVERSE_RELATION = {
    'in front of': 'behind',
    'behind': 'in front of',
    'beside': 'beside',
    'across from': 'across from',
    'on top of': 'underneath',
    'underneath': 'on top of',
    'astride': 'straddled by',
    'straddled by': 'astride',
    'in the lap of': 'holding in lap',
    'holding in lap': 'in the lap of',
    'carrying': 'carried by',
    'carried by': 'carrying',
};

/** Relations that cannot hold at a distance. */
const TOUCHING_RELATIONS = new Set([
    'on top of', 'underneath', 'astride', 'straddled by', 'in the lap of', 'holding in lap', 'carrying', 'carried by',
]);

export const FACINGS = ['toward', 'away', 'side-on'];
export const DISTANCES = ['touching', 'within reach', 'a few steps', 'across the room', 'out of sight'];
/** Distances at which physical contact is impossible. */
const FAR_DISTANCES = new Set(['a few steps', 'across the room', 'out of sight']);

export const POSTURES = ['standing', 'sitting', 'lying', 'kneeling', 'crouching', 'mounted', 'carried'];
export const GARMENT_STATES = ['on', 'undone', 'displaced', 'off'];
export const THREAD_KINDS = ['goal', 'plan', 'promise', 'order', 'appointment', 'lead'];
export const THREAD_STATUS = ['open', 'done', 'failed', 'dropped'];

const RELATION_SYNONYMS = {
    'facing': 'in front of', 'before': 'in front of', 'ahead of': 'in front of', 'front of': 'in front of',
    'in back of': 'behind', 'at the back of': 'behind',
    'next to': 'beside', 'alongside': 'beside', 'by': 'beside', 'near': 'beside', 'at the side of': 'beside',
    'opposite': 'across from', 'across': 'across from', 'across the table from': 'across from',
    'on': 'on top of', 'above': 'on top of', 'atop': 'on top of', 'over': 'on top of',
    'under': 'underneath', 'beneath': 'underneath', 'below': 'underneath',
    'straddling': 'astride', 'riding': 'astride',
    'in lap of': 'in the lap of', 'on the lap of': 'in the lap of', 'in lap': 'in the lap of', 'sitting on': 'in the lap of',
    'holding': 'carrying', 'lifting': 'carrying',
    'held by': 'carried by', 'lifted by': 'carried by', 'in the arms of': 'carried by',
};

const FACING_SYNONYMS = {
    'towards': 'toward', 'to': 'toward', 'facing': 'toward', 'face to face': 'toward', 'front': 'toward',
    'away from': 'away', 'back to': 'away', 'back': 'away', 'turned away': 'away',
    'side': 'side-on', 'sideways': 'side-on', 'side on': 'side-on', 'profile': 'side-on',
};

const DISTANCE_SYNONYMS = {
    'touch': 'touching', 'contact': 'touching', 'in contact': 'touching', 'pressed together': 'touching', 'embracing': 'touching',
    'close': 'within reach', 'near': 'within reach', 'adjacent': 'within reach', "arm's reach": 'within reach',
    'arms reach': 'within reach', "arm's length": 'within reach', 'next to': 'within reach',
    'few steps': 'a few steps', 'steps away': 'a few steps', 'apart': 'a few steps', 'a short distance': 'a few steps',
    'far': 'across the room', 'distant': 'across the room', 'at a distance': 'across the room', 'across the table': 'within reach',
    'hidden': 'out of sight', 'not visible': 'out of sight', 'elsewhere': 'out of sight',
};

const GARMENT_SYNONYMS = {
    'worn': 'on', 'wearing': 'on', 'dressed': 'on', 'fastened': 'on', 'back on': 'on',
    'open': 'undone', 'opened': 'undone', 'unbuttoned': 'undone', 'unzipped': 'undone', 'unfastened': 'undone',
    'unlaced': 'undone', 'unbuckled': 'undone', 'loosened': 'undone',
    'pushed aside': 'displaced', 'aside': 'displaced', 'lifted': 'displaced', 'raised': 'displaced', 'lowered': 'displaced',
    'pulled down': 'displaced', 'pulled up': 'displaced', 'hiked up': 'displaced', 'torn': 'displaced', 'askew': 'displaced',
    'removed': 'off', 'taken off': 'off', 'discarded': 'off', 'gone': 'off', 'stripped': 'off', 'none': 'off',
};

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const STR = 'str';
const LIST = 'list';
const INT = 'int';
const NUM = 'num';
const CAST = 'cast';          // one character id
const CASTLIST = 'castlist';  // character ids; unknown entries rejected
const WHOLIST = 'wholist';    // character ids where they resolve, free text otherwise
const HOLDER = 'holder';      // character id, place id, or free text
const PLACE = 'place';        // place id
const GARMENT = 'garment';

/** Fields of the keyed record sections. */
const RECORD_FIELDS = {
    cast: {
        name: STR, handle: STR, role: STR, status: STR, where: STR, goal: STR, hidden_goal: STR,
        aliases: LIST, look: LIST, facts: LIST, conditions: LIST,
    },
    items: { name: STR, holder: HOLDER, where: STR, state: STR, owner: CAST, count: NUM, notes: STR, aliases: LIST },
    places: {
        name: STR, kind: STR, belongs_to: STR, within: STR, route: STR, notes: STR,
        aliases: LIST, fixtures: LIST, effects: LIST,
    },
    relations: { stance: STR, stage: STR, calls: STR, agreements: LIST },
    knowledge: { fact: STR, known_by: WHOLIST, not_known_by: WHOLIST },
    threads: { what: STR, kind: { enum: THREAD_KINDS }, who: STR, status: { enum: THREAD_STATUS }, due: STR },
};

const SCENE_FIELDS = { place: PLACE, spot: STR, day: INT, time: STR, weather: STR, season: STR, present: CASTLIST };
const MOMENT_FIELDS = { activity: STR, changed: STR, pending: STR };
const MOMENT_CHAR_FIELDS = { posture: STR, at: STR, contact: STR, restraint: STR };
const TOP_LISTS = { outcomes: 60, facts: 60 };

const SECTION_ALIASES = { item: 'items', place: 'places', relation: 'relations', thread: 'threads', character: 'cast', characters: 'cast', char: 'cast' };

const MAX_STR = 240;
const MAX_LIST = 16;
const MAX_LIST_ITEM = 160;

/** Paths in these sections describe the present moment; they are never auto-pinned. */
export function isVolatilePath(path) {
    return /^(moment|scene)\./.test(String(path));
}

// ---------------------------------------------------------------------------
// Construction and ids
// ---------------------------------------------------------------------------

export function emptyLedger() {
    return {
        v: LEDGER_VERSION,
        moment: { activity: '', changed: '', pending: '', chars: {}, positions: [] },
        scene: { place: '', spot: '', day: 1, time: '', weather: '', season: '', present: [] },
        cast: {},
        items: {},
        relations: {},
        knowledge: {},
        threads: {},
        places: {},
        outcomes: [],
        facts: [],
        // path -> { m: message index, by: 'user' | 'assistant' | 'manual' }
        src: {},
    };
}

/** Lower-case id made of letters, digits and underscores. */
export function slug(text) {
    return String(text ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/['\u2019]/g, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48);
}

function clean(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function sameText(a, b) {
    return clean(a).toLowerCase() === clean(b).toLowerCase();
}

/**
 * Finds the id of a record from an id, a name, a handle or an alias.
 * This is what lets a typo or a descriptor recorded as an alias reach the same record.
 * @returns {string} The id, or '' when nothing matches
 */
export function resolveId(ledger, section, ref) {
    const records = ledger[section];
    const wanted = slug(ref);
    if (!records || !wanted) return '';
    if (Object.hasOwn(records, wanted)) return wanted;
    for (const [id, record] of Object.entries(records)) {
        if (slug(record.name) === wanted || slug(record.handle) === wanted) return id;
        if (Array.isArray(record.aliases) && record.aliases.some(alias => slug(alias) === wanted)) return id;
    }
    return '';
}

/** Name to show for a character, item or place id. */
export function displayName(ledger, section, id) {
    const record = ledger[section]?.[id];
    if (!record) return String(id ?? '').replace(/_/g, ' ');
    return record.name || (record.handle ? `the ${record.handle.replace(/^the\s+/i, '')}` : '') || String(id).replace(/_/g, ' ');
}

function relationKey(ledger, text) {
    const parts = String(text).split(/\s*(?:>|->|→)\s*/);
    if (parts.length !== 2) return { error: `relation key must look like "a>b", got "${text}"` };
    const a = resolveId(ledger, 'cast', parts[0]);
    const b = resolveId(ledger, 'cast', parts[1]);
    if (!a) return { error: `unknown character "${parts[0]}"` };
    if (!b) return { error: `unknown character "${parts[1]}"` };
    if (a === b) return { error: 'a relation needs two different characters' };
    return { key: `${a}>${b}` };
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

function normalizeFrom(value, allowed, synonyms) {
    const text = clean(value).toLowerCase();
    if (!text) return '';
    if (allowed.includes(text)) return text;
    if (synonyms && Object.hasOwn(synonyms, text)) return synonyms[text];
    return null;
}

export const normalizeRelation = value => normalizeFrom(value, RELATIONS, RELATION_SYNONYMS);
export const normalizeFacing = value => normalizeFrom(value, FACINGS, FACING_SYNONYMS);
export const normalizeDistance = value => normalizeFrom(value, DISTANCES, DISTANCE_SYNONYMS);
export const normalizeGarmentState = value => normalizeFrom(value, GARMENT_STATES, GARMENT_SYNONYMS);

function toList(value) {
    const raw = Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
    const out = [];
    for (const entry of raw) {
        const text = clean(typeof entry === 'object' && entry !== null ? JSON.stringify(entry) : entry).slice(0, MAX_LIST_ITEM);
        if (text && !out.some(existing => sameText(existing, text))) out.push(text);
    }
    return out;
}

/**
 * Checks a value against the type of the field it is meant for.
 * @returns {{ value: any } | { error: string }}
 */
function coerce(ledger, type, value) {
    if (type === STR) {
        if (value !== null && typeof value === 'object') return { error: 'expected text' };
        return { value: clean(value).slice(0, MAX_STR) };
    }
    if (type === INT || type === NUM) {
        if (typeof value !== 'number' && clean(value) === '') return { error: 'expected a number' };
        const number = typeof value === 'number' ? value : Number(clean(value));
        if (!Number.isFinite(number)) return { error: 'expected a number' };
        if (type === INT && !Number.isInteger(number)) return { error: 'expected a whole number' };
        return { value: number };
    }
    if (type === LIST) return { value: toList(value).slice(-MAX_LIST) };
    if (type === CAST) {
        if (!clean(value)) return { value: '' };
        const id = resolveId(ledger, 'cast', value);
        return id ? { value: id } : { error: `unknown character "${clean(value)}"` };
    }
    if (type === PLACE) {
        if (!clean(value)) return { value: '' };
        const id = resolveId(ledger, 'places', value);
        return id ? { value: id } : { error: `unknown place "${clean(value)}"` };
    }
    if (type === CASTLIST) {
        const ids = [];
        for (const entry of toList(value)) {
            const id = resolveId(ledger, 'cast', entry);
            if (!id) return { error: `unknown character "${entry}"` };
            if (!ids.includes(id)) ids.push(id);
        }
        return { value: ids };
    }
    if (type === WHOLIST) {
        const out = [];
        for (const entry of toList(value)) {
            const resolved = resolveId(ledger, 'cast', entry) || entry;
            if (!out.includes(resolved)) out.push(resolved);
        }
        return { value: out };
    }
    if (type === HOLDER) {
        const text = clean(value);
        if (!text) return { value: '' };
        return { value: resolveId(ledger, 'cast', text) || resolveId(ledger, 'places', text) || text.slice(0, MAX_STR) };
    }
    if (type === GARMENT) {
        const state = normalizeGarmentState(value);
        if (state === null || state === '') return { error: `garment state must be one of: ${GARMENT_STATES.join(', ')}` };
        return { value: state };
    }
    if (type && Array.isArray(type.enum)) {
        const text = clean(value).toLowerCase();
        if (!type.enum.includes(text)) return { error: `must be one of: ${type.enum.join(', ')}` };
        return { value: text };
    }
    return { error: 'unknown field type' };
}

const isListType = type => type === LIST || type === CASTLIST || type === WHOLIST;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Turns a path such as `cast.mara.look` into the object and key it names.
 * Names and aliases are accepted wherever an id is expected.
 * @returns {{ error: string } | { path: string, type: any, parent: () => object, key: string, record?: boolean, section?: string }}
 */
export function locate(ledger, rawPath) {
    const parts = String(rawPath ?? '').split('.').map(part => part.trim()).filter(Boolean);
    if (!parts.length) return { error: 'empty path' };
    const section = SECTION_ALIASES[parts[0]] ?? parts[0];
    const rest = parts.slice(1);

    if (Object.hasOwn(TOP_LISTS, section) && rest.length === 0) {
        return { path: section, type: LIST, parent: () => ledger, key: section, cap: TOP_LISTS[section] };
    }

    if (section === 'moment') {
        if (rest.length === 1 && Object.hasOwn(MOMENT_FIELDS, rest[0])) {
            return { path: `moment.${rest[0]}`, type: MOMENT_FIELDS[rest[0]], parent: () => ledger.moment, key: rest[0] };
        }
        if (rest[0] === 'chars' && rest.length === 3) {
            const id = resolveId(ledger, 'cast', rest[1]);
            if (!id) return { error: `unknown character "${rest[1]}"` };
            if (!Object.hasOwn(MOMENT_CHAR_FIELDS, rest[2])) return { error: `unknown field "${rest[2]}" for a character in the moment` };
            return {
                path: `moment.chars.${id}.${rest[2]}`,
                type: MOMENT_CHAR_FIELDS[rest[2]],
                parent: () => (ledger.moment.chars[id] ??= {}),
                key: rest[2],
                char: id,
            };
        }
        return { error: `unknown path "${rawPath}"` };
    }

    if (section === 'scene') {
        if (rest.length !== 1) return { error: `unknown path "${rawPath}"` };
        // Fixtures and effects belong to the place, so they are still there on a return visit.
        if (rest[0] === 'fixtures' || rest[0] === 'effects') {
            if (!ledger.scene.place) return { error: 'the scene has no place yet' };
            const place = ledger.scene.place;
            return { path: `places.${place}.${rest[0]}`, type: LIST, parent: () => (ledger.places[place] ??= {}), key: rest[0] };
        }
        if (!Object.hasOwn(SCENE_FIELDS, rest[0])) return { error: `unknown scene field "${rest[0]}"` };
        return { path: `scene.${rest[0]}`, type: SCENE_FIELDS[rest[0]], parent: () => ledger.scene, key: rest[0] };
    }

    if (Object.hasOwn(RECORD_FIELDS, section)) {
        if (!rest.length) return { error: `"${section}" needs an id` };
        let id;
        if (section === 'relations') {
            const found = relationKey(ledger, rest[0]);
            if (found.error) return { error: found.error };
            id = found.key;
        } else {
            id = resolveId(ledger, section, rest[0]);
            if (!id) return { error: `unknown ${section} id "${rest[0]}"` };
        }
        if (rest.length === 1) {
            return { path: `${section}.${id}`, record: true, section, parent: () => ledger[section], key: id };
        }
        if (section === 'cast' && rest[1] === 'wearing' && rest.length === 3) {
            const garment = slug(rest[2]);
            if (!garment) return { error: 'a garment needs a name' };
            return {
                path: `cast.${id}.wearing.${garment}`,
                type: GARMENT,
                parent: () => ((ledger.cast[id] ??= {}).wearing ??= {}),
                key: garment,
            };
        }
        if (rest.length === 2 && Object.hasOwn(RECORD_FIELDS[section], rest[1])) {
            return {
                path: `${section}.${id}.${rest[1]}`,
                type: RECORD_FIELDS[section][rest[1]],
                parent: () => (ledger[section][id] ??= {}),
                key: rest[1],
            };
        }
        return { error: `unknown field in "${rawPath}"` };
    }

    return { error: `unknown section "${parts[0]}"` };
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

const pairKey = (a, b) => [a, b].sort().join('|');

/** The position record for two characters, in whichever order it was stored. */
export function findPosition(ledger, a, b) {
    const key = pairKey(a, b);
    return ledger.moment.positions.find(record => pairKey(record.a, record.b) === key) ?? null;
}

/** The same position, described from the other character's side. */
export function reversePosition(record) {
    return {
        ...record,
        a: record.b,
        b: record.a,
        relation: record.relation ? INVERSE_RELATION[record.relation] : '',
        facing: record.b_facing ?? '',
        b_facing: record.facing ?? '',
    };
}

/** The position of `id` relative to the other character of the pair. */
export function positionFrom(record, id) {
    return record.a === id ? record : reversePosition(record);
}

function dropPositionsOf(ledger, id) {
    ledger.moment.positions = ledger.moment.positions.filter(record => record.a !== id && record.b !== id);
}

function clearMoment(ledger) {
    ledger.moment.activity = '';
    ledger.moment.pending = '';
    ledger.moment.chars = {};
    ledger.moment.positions = [];
    for (const path of Object.keys(ledger.src)) {
        if (path.startsWith('moment.')) delete ledger.src[path];
    }
}

/** True when the text names the character: id, name, handle or an alias, as whole words. */
function mentions(ledger, text, id) {
    const record = ledger.cast[id] ?? {};
    const names = [id.replace(/_/g, ' '), record.name, record.handle, ...(record.aliases ?? [])]
        .map(clean)
        .filter(name => name.length >= 2);
    const haystack = ` ${clean(text).toLowerCase()} `;
    return names.some(name => {
        const needle = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(^|[^a-z0-9])${needle}([^a-z0-9]|$)`).test(haystack);
    });
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * @typedef {object} Batch The operations of one stretch of chat
 * @property {number} m Index of the last message the operations were read from
 * @property {'user'|'assistant'|'manual'} [by] Who wrote that message
 * @property {object[]} [ops] Operations found by extraction
 * @property {object[]} [manual] Operations the user made by hand; they are applied last and are not bound by pins
 *
 * @typedef {object} ApplyReport
 * @property {{ op: object, reason: string }[]} rejected Operations that were not applied
 * @property {string[]} notes What the rules changed on their own
 */

function stamp(ledger, path, context) {
    ledger.src[path] = { m: context.m, by: context.by };
}

function forget(ledger, path) {
    for (const key of Object.keys(ledger.src)) {
        if (key === path || key.startsWith(`${path}.`)) delete ledger.src[key];
    }
}

function isPinned(context, path) {
    return !context.manual && context.pins && Object.hasOwn(context.pins, path);
}

function opSet(ledger, op, context, track) {
    const target = locate(ledger, op.path);
    if (target.error) return target.error;
    if (target.record) return 'set needs a field, not a whole record';
    if (isPinned(context, target.path)) return 'pinned by the user';
    const result = coerce(ledger, target.type, op.value);
    if (result.error) return result.error;

    const parent = target.parent();
    const before = parent[target.key];

    if (target.path === 'scene.present') {
        const gone = (ledger.scene.present ?? []).filter(id => !result.value.includes(id));
        for (const id of gone) leaveScene(ledger, id);
    }

    if (target.char && (target.key === 'posture' || target.key === 'at') && before !== undefined && !sameText(before, result.value)) {
        track.moved.add(target.char);
    }
    if (target.char && (target.key === 'contact' || target.key === 'restraint')) {
        track.contact.push({ char: target.char, key: target.key, before });
    }

    if (result.value === '' && target.type !== INT && target.type !== NUM) {
        delete parent[target.key];
        forget(ledger, target.path);
        // Scalars of the fixed sections keep their key so the shape stays stable.
        if (parent === ledger.scene || parent === ledger.moment) parent[target.key] = '';
        return null;
    }

    parent[target.key] = result.value;
    stamp(ledger, target.path, context);
    return null;
}

function opAdd(ledger, op, context) {
    const target = locate(ledger, op.path);
    if (target.error) return target.error;
    if (target.record || !isListType(target.type)) return 'add needs a list';
    if (isPinned(context, target.path)) return 'pinned by the user';
    const result = coerce(ledger, target.type, op.value);
    if (result.error) return result.error;
    if (!result.value.length) return 'nothing to add';

    const parent = target.parent();
    const list = Array.isArray(parent[target.key]) ? parent[target.key] : [];
    for (const entry of result.value) {
        if (!list.some(existing => sameText(existing, entry))) list.push(entry);
    }
    const cap = target.cap ?? MAX_LIST;
    parent[target.key] = list.slice(-cap);
    stamp(ledger, target.path, context);
    return null;
}

function leaveScene(ledger, id) {
    dropPositionsOf(ledger, id);
    delete ledger.moment.chars[id];
    forget(ledger, `moment.chars.${id}`);
}

function opRemove(ledger, op, context) {
    const target = locate(ledger, op.path);
    if (target.error) return target.error;
    if (isPinned(context, target.path)) return 'pinned by the user';
    const parent = target.parent();

    if (target.record) {
        if (!Object.hasOwn(parent, target.key)) return 'nothing to remove';
        delete parent[target.key];
        forget(ledger, target.path);
        if (target.section === 'cast') {
            ledger.scene.present = ledger.scene.present.filter(id => id !== target.key);
            leaveScene(ledger, target.key);
        }
        return null;
    }

    const hasValue = op.value !== undefined && op.value !== null && op.value !== '';
    if (!isListType(target.type) || !hasValue) {
        if (parent[target.key] === undefined) return 'nothing to remove';
        delete parent[target.key];
        forget(ledger, target.path);
        if (parent === ledger.scene || parent === ledger.moment) parent[target.key] = isListType(target.type) ? [] : '';
        return null;
    }

    const list = Array.isArray(parent[target.key]) ? parent[target.key] : [];
    // Ids are compared after resolving names; free text is compared ignoring case.
    const wanted = toList(op.value).map(entry =>
        (target.type === CASTLIST || target.type === WHOLIST) ? (resolveId(ledger, 'cast', entry) || entry) : entry);
    const kept = list.filter(entry => !wanted.some(text => sameText(text, entry)));
    if (kept.length === list.length) return 'not in the list';
    parent[target.key] = kept;
    stamp(ledger, target.path, context);
    if (target.path === 'scene.present') {
        for (const id of list.filter(entry => !kept.includes(entry))) leaveScene(ledger, id);
    }
    return null;
}

function opMove(ledger, op, context) {
    const id = resolveId(ledger, 'items', op.item);
    if (!id) return `unknown item "${clean(op.item)}"`;
    if (isPinned(context, `items.${id}.holder`)) return 'pinned by the user';
    const item = ledger.items[id];
    const holder = coerce(ledger, HOLDER, op.holder).value;
    const previous = item.holder ?? '';

    // Remember who an item was taken from, so "she no longer has it" can be said later.
    if (!item.owner && previous && ledger.cast[previous] && holder !== previous) {
        item.owner = previous;
        stamp(ledger, `items.${id}.owner`, context);
    }
    if (item.owner && item.owner === holder) {
        delete item.owner;
        forget(ledger, `items.${id}.owner`);
    }

    if (holder) item.holder = holder; else delete item.holder;
    stamp(ledger, `items.${id}.holder`, context);

    if (op.where !== undefined) {
        const where = clean(op.where).slice(0, MAX_STR);
        if (where) item.where = where; else delete item.where;
        stamp(ledger, `items.${id}.where`, context);
    } else if (holder !== previous) {
        // The old "where" described the old holder.
        delete item.where;
        forget(ledger, `items.${id}.where`);
    }
    return null;
}

function opPlace(ledger, op, context, track) {
    const a = resolveId(ledger, 'cast', op.a);
    const b = resolveId(ledger, 'cast', op.b);
    if (!a) return `unknown character "${clean(op.a)}"`;
    if (!b) return `unknown character "${clean(op.b)}"`;
    if (a === b) return 'a position needs two different characters';
    if (!ledger.scene.present.includes(a) || !ledger.scene.present.includes(b)) return 'both characters must be present in the scene';

    const relation = normalizeRelation(op.relation);
    if (relation === null) return `relation must be one of: ${RELATIONS.slice(0, 10).join(', ')}`;
    const facing = normalizeFacing(op.facing);
    if (facing === null) return `facing must be one of: ${FACINGS.join(', ')}`;
    const bFacing = normalizeFacing(op.b_facing);
    if (bFacing === null) return `b_facing must be one of: ${FACINGS.join(', ')}`;
    let distance = normalizeDistance(op.distance);
    if (distance === null) return `distance must be one of: ${DISTANCES.join(', ')}`;
    if (!relation && !distance) return 'a position needs a relation or a distance';

    if (TOUCHING_RELATIONS.has(relation) && distance !== 'touching') {
        if (distance) track.notes.push(`"${relation}" means touching; distance "${distance}" for ${a} and ${b} was corrected.`);
        distance = 'touching';
    }

    const key = pairKey(a, b);
    ledger.moment.positions = ledger.moment.positions.filter(record => pairKey(record.a, record.b) !== key);
    const record = { a, b, relation, distance, m: context.m };
    if (facing) record.facing = facing;
    if (bFacing) record.b_facing = bFacing;
    ledger.moment.positions.push(record);
    track.placed.add(key);
    return null;
}

/** Forgets the position of a pair. For corrections by hand; extraction simply states a new one. */
function opUnplace(ledger, op) {
    const a = resolveId(ledger, 'cast', op.a);
    const b = resolveId(ledger, 'cast', op.b);
    if (!a || !b) return 'unknown character';
    const key = pairKey(a, b);
    const kept = ledger.moment.positions.filter(record => pairKey(record.a, record.b) !== key);
    if (kept.length === ledger.moment.positions.length) return 'no position recorded for this pair';
    ledger.moment.positions = kept;
    return null;
}

const NEW_KINDS = { cast: 'cast', character: 'cast', char: 'cast', item: 'items', items: 'items', place: 'places', places: 'places', thread: 'threads', threads: 'threads', knowledge: 'knowledge', relation: 'relations', relations: 'relations' };

function opNew(ledger, op, context, track) {
    const section = NEW_KINDS[clean(op.kind).toLowerCase()];
    if (!section) return `cannot create "${clean(op.kind)}"`;
    const fields = (op.fields && typeof op.fields === 'object' && !Array.isArray(op.fields)) ? op.fields : {};

    let id;
    if (section === 'relations') {
        const found = relationKey(ledger, op.id);
        if (found.error) return found.error;
        id = found.key;
    } else {
        // A name or alias that already resolves means the record exists: update it, do not duplicate it.
        id = resolveId(ledger, section, op.id) || resolveId(ledger, section, fields.name) || resolveId(ledger, section, fields.handle);
        if (!id) id = slug(op.id) || slug(fields.name) || slug(fields.handle) || slug(fields.what) || slug(fields.fact);
        if (!id) return 'a new record needs an id or a name';
    }

    const existed = Object.hasOwn(ledger[section], id);
    ledger[section][id] ??= {};
    if (!existed) stamp(ledger, `${section}.${id}`, context);

    for (const [field, value] of Object.entries(fields)) {
        if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) continue;
        const type = RECORD_FIELDS[section][field];
        if (!type) {
            track.notes.push(`Unknown field "${field}" ignored for ${section}.${id}.`);
            continue;
        }
        const path = `${section}.${id}.${field}`;
        // Lists grow on a repeated `new`, so an existing record keeps what it had.
        const error = (existed && isListType(type))
            ? opAdd(ledger, { path, value }, context)
            : opSet(ledger, { path, value }, context, track);
        if (error && error !== 'nothing to add') track.notes.push(`${path}: ${error}`);
    }
    return null;
}

function opScene(ledger, op, context) {
    const name = clean(op.place);
    let place = ledger.scene.place;

    if (name) {
        place = resolveId(ledger, 'places', name);
        if (!place) {
            // Places are created on arrival: requiring a separate step loses more than it protects.
            place = slug(name);
            if (!place) return 'a scene needs a place';
            ledger.places[place] = { name: name.slice(0, MAX_STR) };
            stamp(ledger, `places.${place}`, context);
            stamp(ledger, `places.${place}.name`, context);
        }
    }
    if (!place) return 'a scene needs a place';

    if (place !== ledger.scene.place) {
        if (isPinned(context, 'scene.place')) return 'pinned by the user';
        clearMoment(ledger);
        ledger.scene.place = place;
        ledger.scene.spot = '';
        stamp(ledger, 'scene.place', context);
    }

    if (op.spot !== undefined) {
        ledger.scene.spot = clean(op.spot).slice(0, MAX_STR);
        stamp(ledger, 'scene.spot', context);
    }

    if (op.present !== undefined) {
        const error = opSet(ledger, { path: 'scene.present', value: op.present }, context, { moved: new Set(), contact: [] });
        if (error) return error;
    }
    return null;
}

function opAdvance(ledger, op, context) {
    const days = op.days === undefined || op.days === null || op.days === '' ? 0 : Number(op.days);
    if (!Number.isInteger(days) || days < 0) return 'days must be a whole number, zero or more';
    if (days > 0) {
        ledger.scene.day = (Number(ledger.scene.day) || 1) + days;
        stamp(ledger, 'scene.day', context);
        // Nobody is still in the same pose a day later.
        clearMoment(ledger);
    }
    const time = clean(op.time);
    if (time) {
        ledger.scene.time = time.slice(0, MAX_STR);
        stamp(ledger, 'scene.time', context);
    }
    if (!days && !time) return 'nothing to advance';
    return null;
}

const OPS = { set: opSet, add: opAdd, remove: opRemove, move: opMove, place: opPlace, unplace: opUnplace, new: opNew, scene: opScene, advance: opAdvance };

function applyOps(ledger, ops, context, track, report) {
    for (const op of Array.isArray(ops) ? ops : []) {
        const handler = op && typeof op === 'object' ? OPS[clean(op.op).toLowerCase()] : null;
        if (!handler) {
            report.rejected.push({ op, reason: 'unknown operation' });
            continue;
        }
        let reason;
        try {
            reason = handler(ledger, op, context, track);
        } catch (error) {
            reason = `failed: ${error.message}`;
        }
        if (reason) report.rejected.push({ op, reason });
    }
}

/**
 * Drops the position of anyone who moved without their position being stated again.
 * A missing position is rendered as "not established"; a stale one would be believed.
 */
function dropStalePositions(ledger, track) {
    if (!track.moved.size) return;
    ledger.moment.positions = ledger.moment.positions.filter(record => {
        const stale = (track.moved.has(record.a) || track.moved.has(record.b)) && !track.placed.has(pairKey(record.a, record.b));
        if (stale) track.notes.push(`Position of ${record.a} and ${record.b} dropped: one of them moved and it was not stated again.`);
        return !stale;
    });
}

/**
 * Contact with someone who is recorded as out of reach cannot be true.
 * If both were stated in the same batch, the contact is rejected.
 * If the position is older, it is the stale one and is dropped.
 */
function reconcileContact(ledger, context, track, report) {
    for (const { char, key, before } of track.contact) {
        const text = ledger.moment.chars[char]?.[key];
        if (!text) continue;
        for (const other of ledger.scene.present) {
            if (other === char || !mentions(ledger, text, other)) continue;
            const record = findPosition(ledger, char, other);
            if (!record || !FAR_DISTANCES.has(record.distance)) continue;

            if (track.placed.has(pairKey(char, other))) {
                const path = `moment.chars.${char}.${key}`;
                if (before === undefined) {
                    delete ledger.moment.chars[char][key];
                    forget(ledger, path);
                } else {
                    ledger.moment.chars[char][key] = before;
                }
                report.rejected.push({
                    op: { op: 'set', path, value: text },
                    reason: `${key} with ${other} conflicts with their distance "${record.distance}"`,
                });
            } else {
                ledger.moment.positions = ledger.moment.positions.filter(entry => entry !== record);
                track.notes.push(`Position of ${char} and ${other} dropped: new ${key} shows "${record.distance}" is out of date.`);
            }
        }
    }

    // The other direction: two characters placed apart cannot keep an older hold on each other.
    for (const record of ledger.moment.positions) {
        if (record.m !== context.m || !FAR_DISTANCES.has(record.distance)) continue;
        for (const [char, other] of [[record.a, record.b], [record.b, record.a]]) {
            for (const key of ['contact', 'restraint']) {
                const text = ledger.moment.chars[char]?.[key];
                const path = `moment.chars.${char}.${key}`;
                if (!text || ledger.src[path]?.m === context.m || !mentions(ledger, text, other)) continue;
                delete ledger.moment.chars[char][key];
                forget(ledger, path);
                track.notes.push(`${key} of ${char} cleared: ${char} and ${other} are now "${record.distance}".`);
            }
        }
    }
}

/**
 * Applies one batch of operations to the ledger, then the position and contact rules.
 * @param {object} ledger Ledger to change
 * @param {Batch} batch Operations of one stretch of chat
 * @param {{ pins?: Record<string, any> }} [options] Paths the user has pinned
 * @returns {ApplyReport}
 */
export function applyBatch(ledger, batch, { pins = {} } = {}) {
    const report = { rejected: [], notes: [] };
    const track = { moved: new Set(), placed: new Set(), contact: [], notes: report.notes };
    const context = { m: batch.m, by: batch.by ?? 'assistant', pins };

    // These two describe one turn only. Extraction states them again if they still hold.
    if (Array.isArray(batch.ops)) {
        ledger.moment.changed = '';
        ledger.moment.pending = '';
        forget(ledger, 'moment.changed');
        forget(ledger, 'moment.pending');
    }

    applyOps(ledger, batch.ops, context, track, report);
    dropStalePositions(ledger, track);
    reconcileContact(ledger, context, track, report);

    if (Array.isArray(batch.manual) && batch.manual.length) {
        const manualTrack = { moved: new Set(), placed: new Set(), contact: [], notes: report.notes };
        applyOps(ledger, batch.manual, { m: batch.m, by: 'manual', manual: true, pins }, manualTrack, report);
    }

    for (const [id, state] of Object.entries(ledger.moment.chars)) {
        if (!Object.keys(state).length) delete ledger.moment.chars[id];
    }
    return report;
}

/**
 * Drops Moment values that have not been stated again within `ttl` messages.
 * @param {object} ledger Ledger to change
 * @param {number} current Index of the newest message
 * @param {number} ttl How many messages a Moment value stays believable
 */
export function expireMoment(ledger, current, ttl) {
    if (!(ttl > 0)) return;
    const stale = path => {
        const source = ledger.src[path];
        return !source || current - source.m > ttl;
    };
    for (const [id, state] of Object.entries(ledger.moment.chars)) {
        for (const key of Object.keys(state)) {
            const path = `moment.chars.${id}.${key}`;
            if (stale(path)) {
                delete state[key];
                delete ledger.src[path];
            }
        }
        if (!Object.keys(state).length) delete ledger.moment.chars[id];
    }
    ledger.moment.positions = ledger.moment.positions.filter(record => current - record.m <= ttl);
    if (ledger.moment.activity && stale('moment.activity')) {
        ledger.moment.activity = '';
        delete ledger.src['moment.activity'];
    }
}

/**
 * Rebuilds the ledger from the operations of a chat.
 * @param {Batch[]} batches Batches in chat order
 * @param {object} [options]
 * @param {Record<string, any>} [options.pins] Values the user has pinned, by path. They win over extraction.
 * @param {number} [options.ttl] Messages a Moment value stays believable; 0 keeps them all
 * @param {number} [options.current] Index of the newest message, for expiry. Defaults to the last batch.
 * @returns {{ ledger: object, rejected: { m: number, op: object, reason: string }[], notes: { m: number, text: string }[] }}
 */
export function fold(batches, { pins = {}, ttl = 0, current } = {}) {
    const ledger = emptyLedger();
    const rejected = [];
    const notes = [];
    let last = -1;

    for (const batch of batches) {
        const report = applyBatch(ledger, batch, { pins });
        for (const entry of report.rejected) rejected.push({ m: batch.m, ...entry });
        for (const text of report.notes) notes.push({ m: batch.m, text });
        last = Math.max(last, batch.m);
    }

    // Pins hold even against operations that are older than the pin.
    const pinContext = { m: last, by: 'manual', manual: true, pins };
    const pinTrack = { moved: new Set(), placed: new Set(), contact: [], notes: [] };
    for (const [path, value] of Object.entries(pins)) {
        const target = locate(ledger, path);
        if (target.error || target.record) continue;
        const before = target.parent()[target.key];
        if (JSON.stringify(before) === JSON.stringify(value)) continue;
        opSet(ledger, { path, value }, pinContext, pinTrack);
    }

    expireMoment(ledger, current ?? last, ttl);
    return { ledger, rejected, notes };
}

/** Where a value came from, in a few words. */
export function describeSource(source) {
    if (!source) return '';
    // One reading covers a reply and the message after it, so the message number is as exact as this gets.
    if (source.by === 'card') return 'from the character card';
    return source.by === 'manual' ? `set by hand at message ${source.m}` : `read at message ${source.m}`;
}

/**
 * Lists every value of the ledger as one row, for the editing panel.
 * @returns {{ path: string, value: any, kind: 'text'|'number'|'list', section: string, src?: object }[]}
 */
export function flatten(ledger) {
    const rows = [];
    const push = (path, value) => {
        if (value === undefined || value === null) return;
        const kind = Array.isArray(value) ? 'list' : (typeof value === 'number' ? 'number' : 'text');
        if (kind === 'text' && value === '') return;
        if (kind === 'list' && !value.length) return;
        rows.push({ path, value, kind, section: path.split('.')[0], src: ledger.src[path] });
    };

    for (const key of Object.keys(MOMENT_FIELDS)) push(`moment.${key}`, ledger.moment[key]);
    for (const [id, state] of Object.entries(ledger.moment.chars)) {
        for (const key of Object.keys(MOMENT_CHAR_FIELDS)) push(`moment.chars.${id}.${key}`, state[key]);
    }
    for (const key of Object.keys(SCENE_FIELDS)) push(`scene.${key}`, ledger.scene[key]);
    for (const section of Object.keys(RECORD_FIELDS)) {
        for (const [id, record] of Object.entries(ledger[section])) {
            for (const key of Object.keys(RECORD_FIELDS[section])) push(`${section}.${id}.${key}`, record[key]);
            if (section === 'cast') {
                for (const [garment, state] of Object.entries(record.wearing ?? {})) push(`cast.${id}.wearing.${garment}`, state);
            }
        }
    }
    for (const key of Object.keys(TOP_LISTS)) push(key, ledger[key]);
    return rows;
}
