// Session: where operations live in a chat, and how a chat is brought up to date.
//
// Operations are stored on the last message they were read from, under
// `message.extra[KEY]`. A stored batch covers every message after the previous batch
// up to and including its own message, and carries a signature of that text. When a
// covered message is edited, swiped or deleted, the signature stops matching and the
// stretch is read again. No event handling is needed for the ledger to stay correct.
//
// Works on plain chat arrays, so the extension and the replay tool share it.

import { fold } from './ledger.js';
import { extract, extractSeed } from './extract.js';

/** Key under `message.extra` and `chatMetadata`. */
export const KEY = 'state_ledger';

/**
 * True for a message that is part of the story.
 *
 * SillyTavern marks two different things with `is_system`: its own notices, and story
 * messages the user has hidden from the prompt to save context. Hidden story messages
 * still count here. What they established is exactly what the model can no longer see,
 * so it is what the ledger most needs to keep.
 */
export function isStory(message) {
    if (!message || typeof message.mes !== 'string' || message.mes.trim() === '') return false;
    if (!message.is_system) return true;
    if (message.name === 'SillyTavern System') return false;
    // Text added with /sys is narration. Every other typed system message is a notice or a comment.
    const type = message.extra?.type;
    return !type || type === 'narrator';
}

const counts = isStory;

/** Short hash of the text of a stretch of chat. */
export function signature(chat, from, to) {
    let hash = 5381;
    for (let i = from; i <= to; i++) {
        if (!counts(chat[i])) continue;
        const text = `${chat[i].is_user ? 'u' : 'a'}:${chat[i].mes}\u0000`;
        for (let j = 0; j < text.length; j++) hash = ((hash << 5) + hash + text.charCodeAt(j)) | 0;
    }
    return (hash >>> 0).toString(36);
}

const stored = message => message?.extra?.[KEY];

/** Short hash of a character card's text, to tell whether the card changed since it was read. */
export function cardSignature(card) {
    let hash = 5381;
    for (const section of card?.sections ?? []) {
        const text = `${section.title}\u0001${section.text}\u0000`;
        for (let j = 0; j < text.length; j++) hash = ((hash << 5) + hash + text.charCodeAt(j)) | 0;
    }
    return (hash >>> 0).toString(36);
}

/**
 * The seed as the batch that comes before every message. What the card established is
 * the bottom layer: anything read from the story afterwards overrides it.
 */
const seedBatches = seed => (Array.isArray(seed?.ops) ? [{ m: -1, by: 'card', ops: seed.ops }] : []);

/**
 * Reads what a chat has stored, and finds the stretches that still have to be read.
 * @param {object[]} chat Chat messages
 * @param {number} upTo Index of the last message to consider
 * @returns {{ batches: import('./ledger.js').Batch[], work: { from: number, to: number }[] }}
 */
export function plan(chat, upTo) {
    const batches = [];
    const work = [];
    const last = Math.min(upTo, chat.length - 1);
    let start = 0;

    for (let i = 0; i <= last; i++) {
        const data = stored(chat[i]);
        if (!data) continue;
        const by = chat[i].is_user ? 'user' : 'assistant';
        if (Array.isArray(data.ops)) {
            if (data.sig === signature(chat, start, i)) {
                batches.push({ m: i, by, ops: data.ops, manual: data.manual, slow: Boolean(data.slow) });
            } else {
                work.push({ from: start, to: i });
                if (data.manual?.length) batches.push({ m: i, by, manual: data.manual });
            }
            start = i + 1;
        } else if (data.manual?.length) {
            batches.push({ m: i, by, manual: data.manual });
        }
    }

    let tail = false;
    for (let i = start; i <= last; i++) tail ||= counts(chat[i]);
    if (tail) work.push({ from: start, to: last });

    return { batches, work };
}

/**
 * The ledger of a chat as it stands, from what is stored. Reads no messages.
 * @param {object[]} chat Chat messages
 * @param {number} upTo Index of the last message to consider
 * @param {{ pins?: Record<string, any>, ttl?: number, seed?: object }} [options] `seed` is what was read from the character card, if anything
 */
export function currentLedger(chat, upTo, { pins = {}, ttl = 0, seed = null } = {}) {
    const { batches, work } = plan(chat, upTo);
    return { ...fold([...seedBatches(seed), ...batches], { pins, ttl, current: upTo }), pending: work };
}

/** The messages of a stretch of chat, as extraction wants them. */
export function linesOf(chat, from, to) {
    const lines = [];
    for (let i = Math.max(0, from); i <= Math.min(to, chat.length - 1); i++) {
        if (counts(chat[i])) lines.push({ index: i, name: chat[i].name ?? '', isUser: Boolean(chat[i].is_user), text: chat[i].mes });
    }
    return lines;
}

/** Keeps the newest messages that fit a character budget; always at least one. */
function newest(lines, maxChars) {
    const kept = [];
    let used = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        used += lines[i].text.length;
        if (kept.length && used > maxChars) break;
        kept.unshift(lines[i]);
    }
    return kept;
}

/** Saves the operations of a stretch on its last message. */
export function storeBatch(chat, { from, to, ops, slow = false, problems = [] }) {
    const message = chat[to];
    message.extra ??= {};
    const previous = message.extra[KEY] ?? {};
    message.extra[KEY] = {
        v: 1,
        sig: signature(chat, from, to),
        ops,
        ...(slow ? { slow: true } : {}),
        ...(problems.length ? { problems } : {}),
        ...(previous.manual?.length ? { manual: previous.manual } : {}),
    };
}

/** Adds operations the user made by hand to a message. They are applied after that message's own. */
export function addManual(chat, index, ops) {
    const message = chat[index];
    message.extra ??= {};
    message.extra[KEY] ??= {};
    message.extra[KEY].manual = [...(message.extra[KEY].manual ?? []), ...ops];
}

/**
 * Removes what this extension stored in a chat.
 * @param {object[]} chat Chat messages
 * @param {{ keepManual?: boolean }} [options] Keep the user's own corrections, for a rebuild
 * @returns {number} How many messages were changed
 */
export function clearStored(chat, { keepManual = false } = {}) {
    let removed = 0;
    for (const message of chat) {
        if (!message?.extra || !Object.hasOwn(message.extra, KEY)) continue;
        const manual = message.extra[KEY]?.manual;
        if (keepManual && manual?.length) message.extra[KEY] = { manual };
        else delete message.extra[KEY];
        removed++;
    }
    return removed;
}

/**
 * Brings a chat up to date: reads every stretch that has no valid operations yet,
 * oldest first, and stores what was found.
 *
 * @param {object[]} chat Chat messages. Operations are written into `extra` of its messages.
 * @param {number} upTo Index of the last message to read
 * @param {object} options
 * @param {import('./extract.js').Generate} options.generate How to reach the model
 * @param {string} [options.userName] Name of the player's character
 * @param {Record<string, any>} [options.pins] Values the user has pinned
 * @param {number} [options.ttl] Messages a Moment value stays believable
 * @param {number} [options.slowEvery] Run the slow pass on every Nth stretch; 0 leaves it to scene changes alone
 * @param {number} [options.maxMessages] Read at most this many messages of one stretch, the newest ones
 * @param {number} [options.maxStretches] Read at most this many stretches in one call
 * @param {number} [options.earlier] How many earlier messages to show for reference
 * @param {number} [options.slowChars] Character budget of the messages shown to the slow pass
 * @param {() => boolean} [options.shouldStop] Checked before each stretch
 * @param {object} [options.seed] What was read from the character card earlier, if anything
 * @param {import('./extract.js').Card} [options.card] The character card. Given, it is read once, when the chat is read from its first message.
 * @param {(seed: object) => void} [options.saveSeed] Called with a new seed, to store it with the chat
 * @returns {Promise<{ ledger: object, rejected: object[], notes: object[], calls: number, problems: string[], pending: number, seed: object|null }>}
 */
export async function catchUp(chat, upTo, {
    generate,
    userName = '',
    pins = {},
    ttl = 0,
    slowEvery = 8,
    maxMessages = 4,
    maxStretches = 2,
    earlier = 2,
    slowChars = 12000,
    shouldStop = () => false,
    seed = null,
    card = null,
    saveSeed = () => {},
} = {}) {
    const problems = [];
    let calls = 0;
    let done = 0;
    let cardTried = false;
    const counted = async request => {
        calls++;
        return generate(request);
    };

    while (done < maxStretches && !shouldStop()) {
        const { batches, work } = plan(chat, upTo);
        if (!work.length) break;
        const stretch = work[0];

        const all = linesOf(chat, stretch.from, stretch.to);
        const lines = all.slice(-Math.max(1, maxMessages));
        const readFrom = lines.length ? lines[0].index : stretch.from;

        // The model calls take a while. If the chat is switched or edited meanwhile, the answer
        // belongs to text that is no longer there and must not be stored.
        const target = chat[stretch.to];
        const sigBefore = signature(chat, stretch.from, stretch.to);
        const changed = () => chat[stretch.to] !== target || signature(chat, stretch.from, stretch.to) !== sigBefore;

        // The character card is read once, when the chat is read from its very first message.
        // Read part-way through a long chat, it would present the starting situation as current.
        const fromStart = all.length > 0 && all[0].index === chat.findIndex(isStory) && lines.length === all.length;
        if (!seed && !cardTried && card?.sections?.length && fromStart) {
            cardTried = true;
            try {
                const result = await extractSeed({ card, generate: counted, maxChars: slowChars });
                if (changed()) {
                    problems.push('The chat changed while the character card was being read; the result was discarded.');
                    break;
                }
                if (result.problems.length) {
                    for (const problem of result.problems) problems.push(`Character card: ${problem}`);
                } else {
                    seed = { v: 1, sig: cardSignature(card), ops: result.ops };
                    saveSeed(seed);
                }
            } catch (error) {
                // The story is still read; the card can be read later from the panel.
                problems.push(`Reading the character card failed: ${error.message}`);
            }
        }

        const before = [...seedBatches(seed), ...batches.filter(batch => batch.m < stretch.from)];
        const { ledger } = fold(before, { pins, ttl, current: stretch.to });

        // The slow pass is due when enough batches have gone by since the last one.
        // The very first stretch always gets one, to seed the cast and the world.
        // The seed is not a stretch of chat and does not count toward the schedule.
        const read = before.filter(batch => batch.m >= 0 && Array.isArray(batch.ops));
        const lastSlow = read.findLastIndex(batch => batch.slow);
        // Counting this stretch, how many have gone by since the last slow pass.
        const sinceSlow = read.length - lastSlow;
        const slowDue = slowEvery > 0 && (read.length === 0 || sinceSlow >= slowEvery);
        const slowFrom = lastSlow === -1 ? 0 : read[lastSlow].m + 1;

        let result;
        try {
            result = await extract({
                ledger,
                messages: lines,
                earlier: earlier > 0 ? linesOf(chat, 0, readFrom - 1).slice(-earlier) : [],
                userName,
                slow: slowDue,
                slowMessages: newest(linesOf(chat, Math.min(slowFrom, readFrom), stretch.to), slowChars),
                generate: counted,
            });
        } catch (error) {
            // Nothing is stored, so the stretch is read again on the next turn.
            problems.push(`Reading messages ${stretch.from}-${stretch.to} failed: ${error.message}`);
            break;
        }

        if (changed()) {
            problems.push(`Messages ${stretch.from}-${stretch.to} changed while they were being read; the result was discarded.`);
            break;
        }

        for (const problem of result.problems) problems.push(`Messages ${stretch.from}-${stretch.to}: ${problem}`);
        storeBatch(chat, { from: stretch.from, to: stretch.to, ops: result.ops, slow: result.slow, problems: result.problems });
        done++;
    }

    const state = currentLedger(chat, upTo, { pins, ttl, seed });
    return { ledger: state.ledger, rejected: state.rejected, notes: state.notes, calls, problems, pending: state.pending.length, seed };
}
