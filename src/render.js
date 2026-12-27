// Turns the ledger into the two text blocks that go into the prompt.
//
// The near block sits close to the end of the prompt and states the present moment.
// The far block sits higher up and holds what rarely changes.
// Both are plain labelled sentences: small models read those far better than JSON.

import { displayName, findPosition } from './ledger.js';

/** Rough token count. Good enough to hold a budget; the real tokenizer is not available here. */
export function estimateTokens(text) {
    return Math.ceil(String(text ?? '').length / 3.6);
}

const sentence = text => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return '';
    return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

const joinList = list => list.filter(Boolean).join(', ');
const capitalize = text => text ? text.charAt(0).toUpperCase() + text.slice(1) : text;

const who = (ledger, id) => displayName(ledger, 'cast', id);

/** Name of whatever holds an item: a character, a place, or free text. */
function holderName(ledger, holder) {
    if (!holder) return '';
    if (ledger.cast[holder]) return who(ledger, holder);
    if (ledger.places[holder]) return displayName(ledger, 'places', holder);
    return holder;
}

function itemLabel(item, id) {
    const name = item.name || id.replace(/_/g, ' ');
    const count = typeof item.count === 'number' && item.count !== 1 ? `${item.count} × ` : '';
    const extras = joinList([item.state, item.where]);
    return `${count}${name}${extras ? ` (${extras})` : ''}`;
}

const RELATION_PHRASES = {
    'in front of': (a, b) => `${a} is in front of ${b}`,
    'behind': (a, b) => `${a} is behind ${b}`,
    'beside': (a, b) => `${a} is beside ${b}`,
    'across from': (a, b) => `${a} is across from ${b}`,
    'on top of': (a, b) => `${a} is on top of ${b}`,
    'underneath': (a, b) => `${a} is underneath ${b}`,
    'astride': (a, b) => `${a} is astride ${b}`,
    'straddled by': (a, b) => `${a} is straddled by ${b}`,
    'in the lap of': (a, b) => `${a} is in ${b}'s lap`,
    'holding in lap': (a, b) => `${a} has ${b} in their lap`,
    'carrying': (a, b) => `${a} is carrying ${b}`,
    'carried by': (a, b) => `${a} is being carried by ${b}`,
};

const FACING_PHRASES = { 'toward': 'facing them', 'away': 'facing away from them', 'side-on': 'side-on to them' };

const DISTANCE_PHRASES = {
    'touching': 'They are touching.',
    'within reach': 'They are within reach of each other.',
    'a few steps': 'They are a few steps apart, not touching.',
    'across the room': 'They are across the room from each other, not touching.',
    'out of sight': 'They cannot see each other.',
};

/** One sentence group for the position of a pair, e.g. "Mara is behind Ren, facing them. They are touching." */
export function describePosition(ledger, record) {
    const a = who(ledger, record.a);
    const b = who(ledger, record.b);
    const parts = [];
    if (record.relation) {
        let text = RELATION_PHRASES[record.relation](a, b);
        if (record.facing) text += `, ${FACING_PHRASES[record.facing]}`;
        parts.push(`${capitalize(text)}.`);
    }
    if (record.b_facing) parts.push(`${capitalize(b)} is ${FACING_PHRASES[record.b_facing].replace('them', a)}.`);
    if (record.distance) {
        parts.push(record.relation ? DISTANCE_PHRASES[record.distance] : DISTANCE_PHRASES[record.distance].replace('They', `${capitalize(a)} and ${b}`));
    }
    return parts.join(' ');
}

/** Position lines for every pair of characters in the scene. Pairs without a record are named, never guessed. */
function positionLines(ledger) {
    const present = ledger.scene.present;
    const lines = [];
    const unknown = [];
    for (let i = 0; i < present.length; i++) {
        for (let j = i + 1; j < present.length; j++) {
            const record = findPosition(ledger, present[i], present[j]);
            if (record) lines.push(describePosition(ledger, record));
            else unknown.push(`${who(ledger, present[i])} and ${who(ledger, present[j])}`);
        }
    }
    if (unknown.length && unknown.length <= 3) {
        for (const pair of unknown) lines.push(`${capitalize(pair)}: position not established.`);
    } else if (unknown.length) {
        lines.push('Other positions are not established.');
    }
    return lines;
}

function characterLine(ledger, id) {
    const state = ledger.moment.chars[id] ?? {};
    const record = ledger.cast[id] ?? {};
    const parts = [];

    const body = joinList([state.posture, state.at]);
    if (body) parts.push(sentence(capitalize(body)));
    if (state.contact) parts.push(sentence(capitalize(state.contact)));
    if (state.restraint) parts.push(sentence(`Restrained: ${state.restraint}`));

    const garments = Object.entries(record.wearing ?? {});
    const changed = garments.filter(([, value]) => value !== 'on').map(([garment, value]) => `${garment.replace(/_/g, ' ')} ${value}`);
    const worn = garments.filter(([, value]) => value === 'on').map(([garment]) => garment.replace(/_/g, ' '));
    if (worn.length) parts.push(sentence(`Wearing: ${joinList(worn)}`));
    if (changed.length) parts.push(sentence(`Clothing: ${joinList(changed)}`));

    if (record.conditions?.length) parts.push(sentence(`Condition: ${joinList(record.conditions)}`));

    const held = [];
    const lost = [];
    for (const [itemId, item] of Object.entries(ledger.items)) {
        if (item.holder === id) held.push(itemLabel(item, itemId));
        else if (item.owner === id) {
            const place = joinList([holderName(ledger, item.holder), item.where]);
            lost.push(`${item.name || itemId.replace(/_/g, ' ')}${place ? ` (${place})` : ''}`);
        }
    }
    if (held.length) parts.push(sentence(`Has: ${joinList(held)}`));
    if (lost.length) parts.push(sentence(`No longer has: ${joinList(lost)}`));

    return parts.length ? `${who(ledger, id)}: ${parts.join(' ')}` : '';
}

function relationLine(ledger, key, relation) {
    const [from, to] = key.split('>');
    const parts = [];
    if (relation.stage) parts.push(relation.stage);
    if (relation.stance) parts.push(relation.stance);
    let text = joinList(parts);
    if (relation.calls) text += `${text ? '; ' : ''}calls them ${relation.calls}`;
    if (relation.agreements?.length) text += `${text ? '. ' : ''}Agreed: ${relation.agreements.join('; ')}`;
    return text ? `${who(ledger, from)} toward ${who(ledger, to)}: ${sentence(text)}` : '';
}

/**
 * Keeps the lines that fit the budget. Lines are dropped from the least important up;
 * a line with `keep` is never dropped.
 * @param {{ text: string, weight: number, keep?: boolean }[]} lines Lines in display order
 * @param {number} budget Token budget; 0 means no limit
 */
function fit(lines, budget) {
    const filled = lines.filter(line => line.text);
    if (!(budget > 0)) return filled.map(line => line.text);
    const total = list => list.reduce((sum, line) => sum + estimateTokens(line.text) + 1, 0);
    const kept = [...filled];
    while (total(kept) > budget) {
        let index = -1;
        for (let i = kept.length - 1; i >= 0; i--) {
            if (kept[i].keep) continue;
            if (index === -1 || kept[i].weight < kept[index].weight) index = i;
        }
        if (index === -1) break;
        kept.splice(index, 1);
    }
    return kept.map(line => line.text);
}

/**
 * The block for the end of the prompt: what is true right now.
 * @param {object} ledger Ledger
 * @param {object} [options]
 * @param {number} [options.budget] Token budget; position lines are exempt
 * @param {string} [options.style] A fixed line about narration, e.g. "Narrate in second person, present tense."
 * @returns {string} The block, or '' when there is nothing to say
 */
export function renderNear(ledger, { budget = 0, style = '' } = {}) {
    const { scene, moment } = ledger;
    const present = scene.present;
    const lines = [];

    if (moment.changed) lines.push({ text: `Just changed: ${sentence(moment.changed)}`, weight: 95 });

    const where = joinList([scene.place ? displayName(ledger, 'places', scene.place) : '', scene.spot]);
    const when = joinList([Number(scene.day) > 1 || scene.time ? `Day ${scene.day}` : '', scene.time, scene.weather, scene.season]);
    const sceneParts = [];
    if (where) sceneParts.push(sentence(capitalize(where)));
    if (when) sceneParts.push(sentence(when));
    if (present.length) sceneParts.push(sentence(`Present: ${joinList(present.map(id => who(ledger, id)))}`));
    if (sceneParts.length) lines.push({ text: `Scene: ${sceneParts.join(' ')}`, weight: 90 });

    const place = ledger.places[scene.place] ?? {};
    if (place.fixtures?.length) lines.push({ text: sentence(`Here: ${joinList(place.fixtures)}`), weight: 40 });
    if (place.effects?.length) lines.push({ text: sentence(`Active: ${place.effects.join('; ')}`), weight: 80 });

    const lying = Object.entries(ledger.items).filter(([, item]) => scene.place && item.holder === scene.place).map(([id, item]) => itemLabel(item, id));
    if (lying.length) lines.push({ text: sentence(`Items here: ${joinList(lying)}`), weight: 55 });

    if (moment.activity) lines.push({ text: sentence(`Happening: ${moment.activity}`), weight: 70 });

    for (const id of present) lines.push({ text: characterLine(ledger, id), weight: 75 });

    for (const text of positionLines(ledger)) lines.push({ text: `Position: ${text}`, weight: 100, keep: true });

    for (const [key, relation] of Object.entries(ledger.relations)) {
        const [from, to] = key.split('>');
        if (present.includes(from) && present.includes(to)) lines.push({ text: relationLine(ledger, key, relation), weight: 60 });
    }

    if (moment.pending) lines.push({ text: sentence(`Waiting on: ${moment.pending}`), weight: 85 });
    if (style) lines.push({ text: sentence(style), weight: 30 });

    const body = fit(lines, budget);
    if (!body.length) return '';
    return ['[Current state. This overrides earlier messages.]', ...body].join('\n');
}

function castLine(ledger, id, present) {
    const record = ledger.cast[id];
    const name = who(ledger, id);
    const also = joinList([record.name && record.handle ? `the ${record.handle.replace(/^the\s+/i, '')}` : '', ...(record.aliases ?? [])]);
    const parts = [];
    if (record.role) parts.push(sentence(capitalize(record.role)));
    if (record.look?.length) parts.push(sentence(`Looks: ${joinList(record.look)}`));
    if (record.facts?.length) parts.push(sentence(record.facts.join('; ')));
    if (record.status) parts.push(sentence(`Status: ${record.status}`));
    if (!present && record.conditions?.length) parts.push(sentence(`Condition: ${joinList(record.conditions)}`));
    if (!present) parts.push(sentence(record.where ? `Now: ${record.where}` : 'Not in the scene'));
    if (record.goal) parts.push(sentence(`Wants: ${record.goal}`));
    if (record.hidden_goal) parts.push(sentence(`Secretly wants (do not reveal outright): ${record.hidden_goal}`));
    if (!parts.length) return '';
    return `${name}${also ? ` (also: ${also})` : ''}: ${parts.join(' ')}`;
}

function placeLine(ledger, id) {
    const record = ledger.places[id];
    const parts = [];
    const kind = joinList([record.kind, record.belongs_to ? `belongs to ${record.belongs_to}` : '', record.within ? `in ${record.within}` : '']);
    if (kind) parts.push(sentence(capitalize(kind)));
    if (record.route) parts.push(sentence(capitalize(record.route)));
    if (record.notes) parts.push(sentence(record.notes));
    if (!parts.length) return '';
    const also = joinList(record.aliases ?? []);
    return `${displayName(ledger, 'places', id)}${also ? ` (also: ${also})` : ''}: ${parts.join(' ')}`;
}

function people(ledger, list) {
    return joinList((list ?? []).map(entry => ledger.cast[entry] ? who(ledger, entry) : entry));
}

/**
 * The block for higher up in the prompt: who and what exists, and what has been settled.
 * @param {object} ledger Ledger
 * @param {object} [options]
 * @param {number} [options.budget] Token budget
 * @returns {string} The block, or '' when there is nothing to say
 */
export function renderFar(ledger, { budget = 0 } = {}) {
    const present = ledger.scene.present;
    const lines = [];

    for (const id of Object.keys(ledger.cast)) {
        const here = present.includes(id);
        lines.push({ text: castLine(ledger, id, here), weight: here ? 90 : 65 });
    }

    for (const [key, relation] of Object.entries(ledger.relations)) {
        const [from, to] = key.split('>');
        if (present.includes(from) && present.includes(to)) continue;
        lines.push({ text: relationLine(ledger, key, relation), weight: 55 });
    }

    for (const [id, item] of Object.entries(ledger.items)) {
        const holder = item.holder ?? '';
        const inScene = present.includes(holder) || (holder && holder === ledger.scene.place);
        if (inScene) continue;
        const location = joinList([holderName(ledger, holder), item.where]);
        const text = `${capitalize(item.name || id.replace(/_/g, ' '))}: ${sentence(location ? `with ${location}` : 'whereabouts unknown')}${item.notes ? ` ${sentence(item.notes)}` : ''}`;
        lines.push({ text, weight: 50 });
    }
    for (const [id, item] of Object.entries(ledger.items)) {
        const holder = item.holder ?? '';
        const inScene = present.includes(holder) || (holder && holder === ledger.scene.place);
        if (inScene && item.notes) lines.push({ text: `${capitalize(item.name || id.replace(/_/g, ' '))}: ${sentence(item.notes)}`, weight: 45 });
    }

    for (const id of Object.keys(ledger.places)) {
        lines.push({ text: placeLine(ledger, id), weight: id === ledger.scene.place ? 60 : 40 });
    }

    for (const entry of Object.values(ledger.knowledge)) {
        if (!entry.fact) continue;
        const known = people(ledger, entry.known_by);
        const unknown = people(ledger, entry.not_known_by);
        const scope = [known ? `Known to ${known}` : '', unknown ? `not known to ${unknown}` : ''].filter(Boolean).join('; ');
        lines.push({ text: `${scope || 'Known'}: ${sentence(entry.fact)}`, weight: 70 });
    }

    const open = [];
    const closed = [];
    for (const thread of Object.values(ledger.threads)) {
        if (!thread.what) continue;
        const detail = joinList([thread.kind, thread.who ? (ledger.cast[thread.who] ? who(ledger, thread.who) : thread.who) : '', thread.due ? `due ${thread.due}` : '']);
        const text = `${thread.what}${detail ? ` (${detail})` : ''}`;
        if (!thread.status || thread.status === 'open') open.push(text);
        else closed.push(`${text} [${thread.status}]`);
    }
    for (const text of open) lines.push({ text: sentence(`Open: ${text}`), weight: 75 });
    for (const text of closed.slice(-6)) lines.push({ text: sentence(`Settled: ${text}`), weight: 35 });

    const outcomes = ledger.outcomes.slice(-12);
    outcomes.forEach((text, index) => lines.push({ text: sentence(`Already happened: ${text}`), weight: 58 + index / 100 }));
    ledger.facts.forEach(text => lines.push({ text: sentence(`Fact: ${text}`), weight: 62 }));

    if (Number(ledger.scene.day) > 1) lines.push({ text: `It is day ${ledger.scene.day} since the story began.`, weight: 68 });

    const body = fit(lines, budget);
    if (!body.length) return '';
    return ['[Story record]', ...body].join('\n');
}
