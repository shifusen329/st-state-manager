// Extraction: asking a model what the newest messages changed, and turning its answer
// into ledger operations.
//
// The model fills in a fixed form instead of writing operations itself. Filling a form
// is what small models do reliably; the form is converted to operations in code, and
// the ledger validates every one of them.
//
// Two passes. The fast pass runs every turn and covers the present moment. The slow
// pass runs on a scene change or every few turns and covers what rarely changes.
//
// Nothing here talks to SillyTavern. The caller supplies `generate`.

import {
    DISTANCES, FACINGS, GARMENT_STATES, POSTURES, RELATIONS, THREAD_KINDS, THREAD_STATUS,
    applyBatch, displayName, emptyLedger, resolveId, slug,
} from './ledger.js';

const ASKED_RELATIONS = RELATIONS.slice(0, 10);

/**
 * Request-body fields that switch off thinking on models whose chat template supports it.
 * Reading the chat is form-filling: thinking adds time and tokens and nothing else.
 * Two keys because templates disagree on the name; a template ignores the one it does not know.
 */
export const NO_THINKING_BODY = Object.freeze({
    chat_template_kwargs: Object.freeze({ enable_thinking: false, reasoning_effort: 'off' }),
});

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

const text = { type: 'string' };
const list = { type: 'array', items: { type: 'string' } };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const arrayOf = items => ({ type: 'array', items });

export const FAST_SCHEMA = object({
    changed: text,
    new_characters: arrayOf(object({ id: text, name: text, handle: text, role: text, look: list }, ['id'])),
    scene: object({ place: text, spot: text }),
    time: object({ days_passed: { type: 'integer' }, time_of_day: text, weather: text }),
    arrived: list,
    left: list,
    characters: arrayOf(object({
        id: text,
        posture: text,
        at: text,
        contact: text,
        restraint: text,
        clothing: arrayOf(object({ garment: text, state: { type: 'string', enum: GARMENT_STATES } }, ['garment', 'state'])),
        conditions_add: list,
        conditions_remove: list,
    }, ['id'])),
    positions: arrayOf(object({
        a: text,
        relation: { type: 'string', enum: [...ASKED_RELATIONS, ''] },
        b: text,
        a_facing: { type: 'string', enum: [...FACINGS, ''] },
        b_facing: { type: 'string', enum: [...FACINGS, ''] },
        distance: { type: 'string', enum: [...DISTANCES, ''] },
    }, ['a', 'b'])),
    items: arrayOf(object({ id: text, name: text, holder: text, where: text, state: text }, ['id'])),
    fixtures_add: list,
    fixtures_remove: list,
    effects_add: list,
    effects_remove: list,
    activity: text,
    pending: text,
});

export const SLOW_SCHEMA = object({
    characters: arrayOf(object({
        id: text, name: text, handle: text, aliases_add: list, role: text, look_add: list, facts_add: list,
        status: text, where: text, goal: text, hidden_goal: text,
    }, ['id'])),
    relations: arrayOf(object({
        from: text, to: text, stage: text, stance: text, calls: text, agreements_add: list, agreements_remove: list,
    }, ['from', 'to'])),
    knowledge: arrayOf(object({ id: text, fact: text, known_by: list, not_known_by: list }, ['fact'])),
    threads: arrayOf(object({
        id: text, what: text,
        kind: { type: 'string', enum: [...THREAD_KINDS, ''] },
        who: text,
        status: { type: 'string', enum: [...THREAD_STATUS, ''] },
        due: text,
    }, ['what'])),
    places: arrayOf(object({ id: text, name: text, aliases_add: list, kind: text, belongs_to: text, within: text, route: text, notes: text }, ['name'])),
    items: arrayOf(object({ id: text, owner: text, notes: text }, ['id'])),
    outcomes_add: list,
    facts_add: list,
});

const FAST_FORM = `{
  "changed": "",
  "new_characters": [{"id": "", "name": "", "handle": "", "role": "", "look": []}],
  "scene": {"place": "", "spot": ""},
  "time": {"days_passed": 0, "time_of_day": "", "weather": ""},
  "arrived": [],
  "left": [],
  "characters": [{"id": "", "posture": "", "at": "", "contact": "", "restraint": "", "clothing": [{"garment": "", "state": ""}], "conditions_add": [], "conditions_remove": []}],
  "positions": [{"a": "", "relation": "", "b": "", "a_facing": "", "b_facing": "", "distance": ""}],
  "items": [{"id": "", "name": "", "holder": "", "where": "", "state": ""}],
  "fixtures_add": [],
  "fixtures_remove": [],
  "effects_add": [],
  "effects_remove": [],
  "activity": "",
  "pending": ""
}`;

const SLOW_FORM = `{
  "characters": [{"id": "", "name": "", "handle": "", "aliases_add": [], "role": "", "look_add": [], "facts_add": [], "status": "", "where": "", "goal": "", "hidden_goal": ""}],
  "relations": [{"from": "", "to": "", "stage": "", "stance": "", "calls": "", "agreements_add": [], "agreements_remove": []}],
  "knowledge": [{"id": "", "fact": "", "known_by": [], "not_known_by": []}],
  "threads": [{"id": "", "what": "", "kind": "", "who": "", "status": "", "due": ""}],
  "places": [{"id": "", "name": "", "aliases_add": [], "kind": "", "belongs_to": "", "within": "", "route": "", "notes": ""}],
  "items": [{"id": "", "owner": "", "notes": ""}],
  "outcomes_add": [],
  "facts_add": []
}`;

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const READING_RULES = `How to read the messages:
- A message marked USER was written by the player. Everything in it is fact, including what it says other characters do.
- A message marked STORY was written by the storyteller. What it describes also happened.
- When two messages disagree, the later one wins.
- Record only what the messages state or clearly show. Do not guess and do not carry on the story.`;

const FAST_SYSTEM = `You keep the state record for an ongoing story, so that the storyteller never contradicts what has already happened. You do not write the story.

You get the current record and the newest messages. Work out what the newest messages changed and fill in the form. Leave a field empty, or a list empty, when nothing about it changed.

${READING_RULES}

How to fill in the form:
- Ids: use the character and item ids from the record. For someone who is not in the record yet, add them to new_characters first with a short id. If they have no name, leave name empty and describe them in handle, for example "one-eyed sailor".
- changed: one plain sentence saying what the last message changed about where people are or what they are doing.
- scene: fill it in only when the characters are now somewhere else. place is the room or location. spot is where within it, for example "by the window". If the record has no place yet, always fill in place.
- time: days_passed counts whole days skipped. time_of_day is for example morning, noon, dusk, night.
- arrived and left: ids of characters who entered or left the scene.
- characters: one entry for each character whose body, clothing or condition changed.
  - posture: one of ${POSTURES.join(', ')}.
  - at: the furniture or spot they occupy, for example "in the armchair" or "against the wall".
  - contact: what their hands are doing, what they hold, or what holds them. Name the other character.
  - restraint: how they are bound, pinned or frozen, and by whom.
  - Write "none" in any of these four to clear something that no longer applies.
  - clothing: garments that were put on, opened, pushed aside or taken off. state is one of ${GARMENT_STATES.join(', ')}.
  - conditions: wounds, exhaustion, illness, spell effects and other lasting conditions.
- positions: one entry for every pair of characters in the scene, every time, even when it did not change.
  - relation says where a is, seen from b: ${ASKED_RELATIONS.join(', ')}.
  - a_facing and b_facing say which way each faces relative to the other: ${FACINGS.join(', ')}.
  - distance: ${DISTANCES.join(', ')}.
  - If the messages do not make a pair's position clear, leave that pair out.
- items: only things that matter to the story, such as weapons, keys, letters, money, and anything given, taken, dropped, hidden or used up. holder is a character id or a place. where says exactly where, for example "in his coat pocket". state is for example drawn, sheathed, lit, empty.
- fixtures: furniture and features of the place, with their state, for example "one chair" or "fireplace, unlit".
- effects: things that are armed or ongoing in the place and will act later, for example "tripwire across the door".
- activity: what is going on right now, in a few words.
- pending: a question, demand or offer in the last message that nobody has answered yet, and who has to answer. Leave it empty if there is none.

Answer with the filled-in JSON form and nothing else.`;

/** The part of the slow form's guidance that the message pass and the card pass share. */
const RECORD_GUIDE = `- characters: one entry for each character about whom something lasting was established.
  - name, and handle for someone without a name, for example "one-eyed sailor".
  - aliases_add: other names, titles and misspellings used for the same character.
  - role: who they are in the story. look_add: lasting appearance, such as hair, eyes, build, scars. facts_add: background facts.
  - status: for example alive, dead, missing, pregnant. where: where they are when they are not in the scene.
  - goal: what they openly want. hidden_goal: what they want but are keeping secret.
- relations: one entry per direction. stage is how far the relationship has come, for example strangers, allies, lovers, betrothed. stance is the current attitude, for example "wary truce". calls is how "from" addresses "to", for example "my Lord". agreements are promises, truces and deals now in force between them.
- knowledge: a fact that matters because of who knows it: a secret, a name someone has learned, or something that has already been explained to someone. known_by and not_known_by hold character ids.`;

const SLOW_SYSTEM = `You keep the long-term record for an ongoing story, so that the storyteller never contradicts what has already been established. You do not write the story.

You get the current record and a stretch of recent messages. Work out what these messages established that is not in the record yet, or that changes it, and fill in the form. Leave a field empty, or a list empty, when there is nothing new. Do not repeat what the record already says.

${READING_RULES}

How to fill in the form:
- Ids: use the ids from the record. Give a short new id to anyone or anything that is not in it yet.
${RECORD_GUIDE}
- threads: goals, plans, promises, orders, appointments and leads. kind is one of ${THREAD_KINDS.join(', ')}. status is one of ${THREAD_STATUS.join(', ')}. Update the status of a thread from the record when it was completed, failed or abandoned.
- places: named places. belongs_to is who rules or owns it. within is the larger place it is part of. route is distance and direction from somewhere else, for example "three days north of the outpost".
- items: who owns an item when that is not who carries it, and what the item is or does.
- outcomes_add: events that are now over and decided, each as one sentence, for example "Mara won the duel and was not hurt".
- facts_add: rules of the world, numbers and dates that were stated, each as one sentence. Keep numbers and units exactly as given.

Answer with the filled-in JSON form and nothing else.`;

const SEED_SYSTEM = `You set up the long-term record for a story that is about to begin, so that the storyteller never contradicts what was established before it started. You do not write the story.

You get the character card: text written in advance about the characters, the world and the situation the story starts from. Work out the lasting facts it establishes and fill in the form. Leave a field empty, or a list empty, when the card says nothing about it.

How to read the card:
- Record only what the card states. Do not guess and do not add to it.
- Cards often contain instructions to the storyteller about how to write or how to behave. Skip those. Record facts about people, places and the world.
- The scenario says where the story starts. Record the lasting facts in it. Leave out who is standing where and what is happening at this very moment: the opening message of the story will say that.
- The player's character is a character like any other. Record what the card says about them.
- A card may describe a narrator or game master who tells the story without being a person in it. Do not record a narrator as a character.

How to fill in the form:
- Ids: give every character, place and thread a short id, for example the first name in lower case. Use the same id wherever you mention them again.
${RECORD_GUIDE}
- threads: goals, plans, promises, orders, appointments and leads that are open when the story starts. kind is one of ${THREAD_KINDS.join(', ')}. status is open.
- places: named places. belongs_to is who rules or owns it. within is the larger place it is part of. route is distance and direction from somewhere else, for example "three days north of the outpost".
- items: leave this list empty.
- outcomes_add: events from before the story that are over and decided, each as one sentence.
- facts_add: rules of the world, numbers and dates that the card states, each as one sentence. Keep numbers and units exactly as given.

Answer with the filled-in JSON form and nothing else.`;

function prune(value) {
    if (Array.isArray(value)) {
        const items = value.map(prune).filter(entry => entry !== undefined);
        return items.length ? items : undefined;
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, entry] of Object.entries(value)) {
            const pruned = prune(entry);
            if (pruned !== undefined) out[key] = pruned;
        }
        return Object.keys(out).length ? out : undefined;
    }
    return value === '' || value === null || value === undefined ? undefined : value;
}

function itemView(ledger, id) {
    const item = ledger.items[id];
    return { id, name: item.name, holder: item.holder, where: item.where, state: item.state };
}

/** What the fast pass needs to know: the scene, the characters in it and their things. */
export function recordForFast(ledger) {
    const { scene, moment } = ledger;
    const place = ledger.places[scene.place] ?? {};
    const record = {
        scene: {
            place: scene.place ? displayName(ledger, 'places', scene.place) : '',
            spot: scene.spot,
            day: scene.day,
            time_of_day: scene.time,
            weather: scene.weather,
            fixtures: place.fixtures,
            effects: place.effects,
        },
        characters_in_scene: scene.present.map(id => ({
            id,
            name: ledger.cast[id]?.name,
            handle: ledger.cast[id]?.handle,
            ...moment.chars[id],
            clothing: ledger.cast[id]?.wearing,
            conditions: ledger.cast[id]?.conditions,
        })),
        positions: moment.positions.map(record => ({
            a: record.a, relation: record.relation, b: record.b, a_facing: record.facing, b_facing: record.b_facing, distance: record.distance,
        })),
        other_characters: Object.keys(ledger.cast).filter(id => !scene.present.includes(id)).map(id => ({
            id, name: ledger.cast[id].name, handle: ledger.cast[id].handle,
        })),
        items: Object.keys(ledger.items).map(id => itemView(ledger, id)),
    };
    return prune(record) ?? {};
}

/** What the slow pass needs to know: everything that rarely changes. */
export function recordForSlow(ledger) {
    const record = {
        characters: Object.entries(ledger.cast).map(([id, entry]) => ({
            id, name: entry.name, handle: entry.handle, aliases: entry.aliases, role: entry.role, look: entry.look,
            facts: entry.facts, status: entry.status, where: entry.where, goal: entry.goal, hidden_goal: entry.hidden_goal,
        })),
        in_scene: ledger.scene.present,
        relations: Object.entries(ledger.relations).map(([key, entry]) => ({ from: key.split('>')[0], to: key.split('>')[1], ...entry })),
        knowledge: Object.entries(ledger.knowledge).map(([id, entry]) => ({ id, ...entry })),
        threads: Object.entries(ledger.threads).map(([id, entry]) => ({ id, ...entry })),
        places: Object.entries(ledger.places).map(([id, entry]) => ({
            id, name: entry.name, aliases: entry.aliases, kind: entry.kind, belongs_to: entry.belongs_to, within: entry.within, route: entry.route, notes: entry.notes,
        })),
        items: Object.entries(ledger.items).map(([id, entry]) => ({ id, name: entry.name, holder: entry.holder, owner: entry.owner, notes: entry.notes })),
        outcomes: ledger.outcomes,
        facts: ledger.facts,
        day: ledger.scene.day,
    };
    return prune(record) ?? {};
}

/**
 * @typedef {object} ChatLine One message, as extraction sees it
 * @property {number} index Position in the chat
 * @property {string} name Who is shown as the author
 * @property {boolean} isUser True for the player's messages
 * @property {string} text The message
 */

function formatMessages(messages, userName) {
    return messages.map(message => {
        // The name on the message wins: chat files do not always carry the player's name elsewhere.
        const label = message.isUser
            ? `USER${message.name || userName ? `, playing ${message.name || userName}` : ''}`
            : `STORY${message.name ? `, by ${message.name}` : ''}`;
        return `[#${message.index} ${label}]\n${String(message.text ?? '').trim()}`;
    }).join('\n\n');
}

function buildPrompt({ system, record, earlier, messages, userName, form }) {
    const parts = [`CURRENT RECORD\n${JSON.stringify(record, null, 1)}`];
    if (earlier?.length) {
        parts.push(`EARLIER MESSAGES (already in the record; shown only so you can tell who "he" and "she" are)\n${formatMessages(earlier, userName)}`);
    }
    parts.push(`NEWEST MESSAGES (record what these changed)\n${formatMessages(messages, userName)}`);
    parts.push(`FORM\n${form}`);
    return { system, prompt: parts.join('\n\n') };
}

/**
 * The prompt of the every-turn pass.
 * @param {object} params
 * @param {object} params.ledger Ledger as it stands before these messages
 * @param {ChatLine[]} params.messages Messages to record
 * @param {ChatLine[]} [params.earlier] A few messages before them, for reference
 * @param {string} [params.userName] Name of the player's character
 * @returns {{ system: string, prompt: string }}
 */
export function buildFastPrompt({ ledger, messages, earlier = [], userName = '' }) {
    return buildPrompt({ system: FAST_SYSTEM, record: recordForFast(ledger), earlier, messages, userName, form: FAST_FORM });
}

/** The prompt of the occasional pass over what rarely changes. */
export function buildSlowPrompt({ ledger, messages, userName = '' }) {
    return buildPrompt({ system: SLOW_SYSTEM, record: recordForSlow(ledger), earlier: [], messages, userName, form: SLOW_FORM });
}

/**
 * @typedef {object} Card A character card, as titled pieces of text
 * @property {{ title: string, text: string }[]} sections For example "Character: Mara", "Scenario", "The player's character: Ren"
 */

/** Shortens the sections of a card to a total length, each in proportion to its size. */
function capSections(sections, maxChars) {
    const usable = sections
        .map(section => ({ title: String(section?.title ?? '').trim(), text: String(section?.text ?? '').trim() }))
        .filter(section => section.text);
    const total = usable.reduce((sum, section) => sum + section.text.length, 0);
    if (!(maxChars > 0) || total <= maxChars) return usable;
    return usable.map(section => {
        const share = Math.max(200, Math.floor(maxChars * section.text.length / total));
        return section.text.length <= share ? section : { ...section, text: `${section.text.slice(0, share).trimEnd()} [...]` };
    });
}

/**
 * The prompt that reads a character card into the long-term record, before the story starts.
 * @param {object} params
 * @param {Card} params.card The card
 * @param {number} [params.maxChars] Longest card text to send; longer cards are shortened section by section
 * @returns {{ system: string, prompt: string }}
 */
export function buildSeedPrompt({ card, maxChars = 12000 }) {
    const sections = capSections(card?.sections ?? [], maxChars);
    const body = sections.map(section => `[${section.title || 'Card'}]\n${section.text}`).join('\n\n');
    return { system: SEED_SYSTEM, prompt: `CHARACTER CARD\n${body}\n\nFORM\n${SLOW_FORM}` };
}

// ---------------------------------------------------------------------------
// Reading the answer
// ---------------------------------------------------------------------------

/**
 * Finds and parses the JSON object in a model's answer.
 * Models wrap JSON in prose and code fences, leave trailing commas, and stop mid-way;
 * this accepts all of those where the intent is clear.
 * @returns {object|null} The object, or null when there is none
 */
export function parseJson(answer) {
    if (answer && typeof answer === 'object') return Array.isArray(answer) ? null : answer;
    let body = String(answer ?? '').replace(/```(?:json)?/gi, '').trim();
    const start = body.indexOf('{');
    if (start === -1) return null;
    body = body.slice(start);

    const attempts = [];
    const end = body.lastIndexOf('}');
    if (end !== -1) attempts.push(body.slice(0, end + 1));
    attempts.push(closeOpenJson(body));

    for (const attempt of attempts) {
        for (const candidate of [attempt, attempt.replace(/,\s*([}\]])/g, '$1')]) {
            try {
                const parsed = JSON.parse(candidate);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
            } catch {
                // Try the next repair.
            }
        }
    }
    return null;
}

/** Closes the strings, arrays and objects that an answer cut off by the length limit left open. */
function closeOpenJson(body) {
    const stack = [];
    let inString = false;
    let escaped = false;
    for (const char of body) {
        if (inString) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') inString = true;
        else if (char === '{' || char === '[') stack.push(char === '{' ? '}' : ']');
        else if (char === '}' || char === ']') stack.pop();
    }
    let closed = body;
    if (inString) closed += '"';
    closed = closed.replace(/[,:]\s*$/, match => (match.trim() === ':' ? ': null' : ''));
    return closed + stack.reverse().join('');
}

const str = value => (typeof value === 'string' || typeof value === 'number') ? String(value).trim() : '';
const arr = value => Array.isArray(value) ? value : (value === undefined || value === null || value === '' ? [] : [value]);
const strings = value => arr(value).map(str).filter(Boolean);
const objects = value => arr(value).filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry));

/** A model's way of saying "this no longer applies". */
const CLEARS = /^(none|nothing|n\/a|na|null|free|freed|released|unbound|no longer|not applicable|-+)$/i;
/** A model's way of saying "I left this blank". */
const BLANK = /^(unknown|unchanged|same|no change|not stated|unclear|\?+)$/i;

const filled = value => {
    const text = str(value);
    return text && !BLANK.test(text) ? text : '';
};

function compact(fields) {
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
        if (Array.isArray(value) ? value.length : value !== '' && value !== undefined && value !== null) out[key] = value;
    }
    return out;
}

/**
 * Converts the every-turn form into ledger operations.
 * @param {object} form The model's answer, parsed
 * @param {object} ledger Ledger as it stands before these operations
 * @returns {object[]} Operations, in the order they must be applied
 */
export function fastFormToOps(form, ledger) {
    const ops = [];
    if (!form || typeof form !== 'object') return ops;

    for (const entry of objects(form.new_characters)) {
        const id = filled(entry.id) || filled(entry.name) || filled(entry.handle);
        if (!id) continue;
        ops.push({ op: 'new', kind: 'cast', id, fields: compact({ name: filled(entry.name), handle: filled(entry.handle), role: filled(entry.role), look: strings(entry.look) }) });
    }

    const scene = form.scene && typeof form.scene === 'object' ? form.scene : {};
    const place = filled(scene.place);
    const spot = filled(scene.spot);
    const fixturesAdd = strings(form.fixtures_add);
    const effectsAdd = strings(form.effects_add);
    if (place || spot) {
        ops.push(compact({ op: 'scene', place, spot }));
    } else if (!ledger.scene.place && (fixturesAdd.length || effectsAdd.length)) {
        // Fixtures need a place to belong to.
        ops.push({ op: 'scene', place: 'Unnamed place' });
    }

    const time = form.time && typeof form.time === 'object' ? form.time : {};
    const days = Number.isInteger(Number(time.days_passed)) && Number(time.days_passed) > 0 ? Number(time.days_passed) : 0;
    const timeOfDay = filled(time.time_of_day);
    if (days || timeOfDay) ops.push(compact({ op: 'advance', days: days || undefined, time: timeOfDay }));
    if (filled(time.weather)) ops.push({ op: 'set', path: 'scene.weather', value: filled(time.weather) });

    for (const id of strings(form.arrived)) ops.push({ op: 'add', path: 'scene.present', value: id });
    for (const id of strings(form.left)) ops.push({ op: 'remove', path: 'scene.present', value: id });

    if (fixturesAdd.length) ops.push({ op: 'add', path: 'scene.fixtures', value: fixturesAdd });
    for (const entry of strings(form.fixtures_remove)) ops.push({ op: 'remove', path: 'scene.fixtures', value: entry });
    if (effectsAdd.length) ops.push({ op: 'add', path: 'scene.effects', value: effectsAdd });
    for (const entry of strings(form.effects_remove)) ops.push({ op: 'remove', path: 'scene.effects', value: entry });

    const created = new Set();
    for (const entry of objects(form.items)) {
        const ref = filled(entry.id) || filled(entry.name);
        if (!ref) continue;
        const known = resolveId(ledger, 'items', ref) || (created.has(slug(ref)) ? slug(ref) : '');
        const holder = filled(entry.holder);
        const where = filled(entry.where);
        const state = filled(entry.state);
        if (!known) {
            created.add(slug(ref));
            ops.push({ op: 'new', kind: 'item', id: ref, fields: compact({ name: filled(entry.name) || ref.replace(/_/g, ' '), holder, where, state }) });
            continue;
        }
        if (holder) ops.push(compact({ op: 'move', item: known, holder, where: where || undefined }));
        else if (where) ops.push({ op: 'set', path: `items.${known}.where`, value: where });
        if (state) ops.push({ op: 'set', path: `items.${known}.state`, value: CLEARS.test(state) ? '' : state });
    }

    for (const entry of objects(form.characters)) {
        const id = filled(entry.id);
        if (!id) continue;
        for (const field of ['posture', 'at', 'contact', 'restraint']) {
            const value = filled(entry[field]);
            if (value) ops.push({ op: 'set', path: `moment.chars.${id}.${field}`, value: CLEARS.test(value) ? '' : value });
        }
        for (const garment of objects(entry.clothing)) {
            const name = filled(garment.garment);
            const state = filled(garment.state);
            if (name && state) ops.push({ op: 'set', path: `cast.${id}.wearing.${name}`, value: state });
        }
        const conditions = strings(entry.conditions_add);
        if (conditions.length) ops.push({ op: 'add', path: `cast.${id}.conditions`, value: conditions });
        for (const condition of strings(entry.conditions_remove)) ops.push({ op: 'remove', path: `cast.${id}.conditions`, value: condition });
    }

    for (const entry of objects(form.positions)) {
        const a = filled(entry.a);
        const b = filled(entry.b);
        const relation = filled(entry.relation);
        const distance = filled(entry.distance);
        if (!a || !b || (!relation && !distance)) continue;
        ops.push(compact({ op: 'place', a, relation, b, facing: filled(entry.a_facing ?? entry.facing), b_facing: filled(entry.b_facing), distance }));
    }

    if (filled(form.activity)) ops.push({ op: 'set', path: 'moment.activity', value: filled(form.activity) });
    if (filled(form.changed) && !CLEARS.test(filled(form.changed))) ops.push({ op: 'set', path: 'moment.changed', value: filled(form.changed) });
    if (filled(form.pending) && !CLEARS.test(filled(form.pending))) ops.push({ op: 'set', path: 'moment.pending', value: filled(form.pending) });

    return ops;
}

/**
 * Converts the occasional form into ledger operations.
 * @param {object} form The model's answer, parsed
 * @param {object} ledger Ledger as it stands before these operations
 * @returns {object[]} Operations, in the order they must be applied
 */
export function slowFormToOps(form, ledger) {
    const ops = [];
    if (!form || typeof form !== 'object') return ops;

    for (const entry of objects(form.characters)) {
        const id = filled(entry.id) || filled(entry.name) || filled(entry.handle);
        if (!id) continue;
        const fields = compact({
            name: filled(entry.name), handle: filled(entry.handle), aliases: strings(entry.aliases_add), role: filled(entry.role),
            look: strings(entry.look_add), facts: strings(entry.facts_add), status: filled(entry.status), where: filled(entry.where),
            goal: filled(entry.goal), hidden_goal: filled(entry.hidden_goal),
        });
        if (Object.keys(fields).length || !resolveId(ledger, 'cast', id)) ops.push({ op: 'new', kind: 'cast', id, fields });
    }

    for (const entry of objects(form.places)) {
        const id = filled(entry.id) || filled(entry.name);
        if (!id) continue;
        ops.push({
            op: 'new', kind: 'place', id,
            fields: compact({
                name: filled(entry.name), aliases: strings(entry.aliases_add), kind: filled(entry.kind), belongs_to: filled(entry.belongs_to),
                within: filled(entry.within), route: filled(entry.route), notes: filled(entry.notes),
            }),
        });
    }

    for (const entry of objects(form.relations)) {
        const from = filled(entry.from);
        const to = filled(entry.to);
        if (!from || !to) continue;
        const fields = compact({ stage: filled(entry.stage), stance: filled(entry.stance), calls: filled(entry.calls), agreements: strings(entry.agreements_add) });
        if (Object.keys(fields).length) ops.push({ op: 'new', kind: 'relation', id: `${from}>${to}`, fields });
        for (const agreement of strings(entry.agreements_remove)) ops.push({ op: 'remove', path: `relations.${from}>${to}.agreements`, value: agreement });
    }

    for (const entry of objects(form.knowledge)) {
        const fact = filled(entry.fact);
        if (!fact) continue;
        const id = filled(entry.id) || fact.split(/\s+/).slice(0, 6).join(' ');
        const knownBy = strings(entry.known_by);
        ops.push({ op: 'new', kind: 'knowledge', id, fields: compact({ fact, known_by: knownBy, not_known_by: strings(entry.not_known_by) }) });
        // Someone who has now been told is no longer among those who do not know.
        const existing = ledger.knowledge[resolveId(ledger, 'knowledge', id)];
        for (const person of knownBy) {
            const resolved = resolveId(ledger, 'cast', person) || person;
            if (existing?.not_known_by?.includes(resolved)) ops.push({ op: 'remove', path: `knowledge.${id}.not_known_by`, value: person });
        }
    }

    for (const entry of objects(form.threads)) {
        const what = filled(entry.what);
        const id = filled(entry.id) || what.split(/\s+/).slice(0, 6).join(' ');
        if (!id) continue;
        ops.push({
            op: 'new', kind: 'thread', id,
            fields: compact({ what, kind: filled(entry.kind).toLowerCase(), who: filled(entry.who), status: filled(entry.status).toLowerCase(), due: filled(entry.due) }),
        });
    }

    for (const entry of objects(form.items)) {
        const id = resolveId(ledger, 'items', filled(entry.id));
        if (!id) continue;
        if (filled(entry.owner)) ops.push({ op: 'set', path: `items.${id}.owner`, value: filled(entry.owner) });
        if (filled(entry.notes)) ops.push({ op: 'set', path: `items.${id}.notes`, value: filled(entry.notes) });
    }

    const outcomes = strings(form.outcomes_add);
    if (outcomes.length) ops.push({ op: 'add', path: 'outcomes', value: outcomes });
    const facts = strings(form.facts_add);
    if (facts.length) ops.push({ op: 'add', path: 'facts', value: facts });

    return ops;
}

// ---------------------------------------------------------------------------
// Running a pass
// ---------------------------------------------------------------------------

/**
 * @callback Generate Sends one request to a model
 * @param {{ system: string, prompt: string, schema: object, name: string }} request
 * @returns {Promise<string|object>} The answer: text, or an already parsed object
 */

/**
 * Reads the newest messages and returns the operations they imply.
 * @param {object} params
 * @param {object} params.ledger Ledger as it stands before these messages
 * @param {ChatLine[]} params.messages Messages to record
 * @param {ChatLine[]} [params.earlier] A few messages before them, for reference
 * @param {string} [params.userName] Name of the player's character
 * @param {Generate} params.generate How to reach the model
 * @param {boolean} [params.slow] Whether the slow pass is due anyway
 * @param {ChatLine[]} [params.slowMessages] Messages for the slow pass; defaults to `messages`
 * @returns {Promise<{ ops: object[], slow: boolean, problems: string[] }>}
 */
export async function extract({ ledger, messages, earlier = [], userName = '', generate, slow = false, slowMessages }) {
    const problems = [];
    const ops = [];
    if (!messages.length) return { ops, slow: false, problems };

    const fastRequest = buildFastPrompt({ ledger, messages, earlier, userName });
    const fastForm = parseJson(await generate({ ...fastRequest, schema: FAST_SCHEMA, name: 'state_update' }));
    if (fastForm) ops.push(...fastFormToOps(fastForm, ledger));
    else problems.push('The model did not return a readable form for the current moment.');

    const sceneChanged = ops.some(op => {
        if (op.op !== 'scene' || !op.place) return false;
        const known = resolveId(ledger, 'places', op.place);
        return !known || known !== ledger.scene.place;
    });
    const runSlow = slow || sceneChanged;
    if (!runSlow) return { ops, slow: false, problems };

    // The slow pass sees the ledger as the fast pass left it, so it can use ids created a moment ago.
    const preview = structuredClone(ledger);
    applyBatch(preview, { m: messages.at(-1).index, ops: structuredClone(ops) });

    const slowRequest = buildSlowPrompt({ ledger: preview, messages: slowMessages?.length ? slowMessages : messages, userName });
    const slowForm = parseJson(await generate({ ...slowRequest, schema: SLOW_SCHEMA, name: 'record_update' }));
    if (slowForm) ops.push(...slowFormToOps(slowForm, preview));
    else problems.push('The model did not return a readable form for the long-term record.');

    return { ops, slow: Boolean(slowForm), problems };
}

/**
 * Reads a character card and returns the operations that seed the long-term record.
 * @param {object} params
 * @param {Card} params.card The card
 * @param {Generate} params.generate How to reach the model
 * @param {number} [params.maxChars] Longest card text to send
 * @returns {Promise<{ ops: object[], problems: string[] }>}
 */
export async function extractSeed({ card, generate, maxChars = 12000 }) {
    const request = buildSeedPrompt({ card, maxChars });
    const form = parseJson(await generate({ ...request, schema: SLOW_SCHEMA, name: 'card_record' }));
    if (!form) return { ops: [], problems: ['The model did not return a readable form for the character card.'] };
    // The card is read against an empty record: nothing exists before it.
    return { ops: slowFormToOps(form, emptyLedger()), problems: [] };
}
