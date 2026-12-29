import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEY, addManual, cardSignature, catchUp, clearStored, currentLedger, isStory, linesOf, plan, signature } from '../src/session.js';

const user = mes => ({ name: 'Mara', is_user: true, is_system: false, mes, extra: {} });
const story = mes => ({ name: 'Narrator', is_user: false, is_system: false, mes, extra: {} });

/**
 * A stand-in model. The fast pass answers from a script keyed by the index of the
 * last message it was shown; the slow pass seeds the cast once and is silent after.
 */
function scripted(script) {
    const calls = [];
    const generate = async request => {
        const shown = [...request.prompt.split('NEWEST MESSAGES')[1].matchAll(/\[#(\d+) /g)].map(match => Number(match[1]));
        calls.push({ name: request.name, shown });
        if (request.name === 'record_update') return '{}';
        return JSON.stringify(script[shown.at(-1)] ?? {});
    };
    return { generate, calls };
}

const SETUP = {
    new_characters: [{ id: 'mara', name: 'Mara' }, { id: 'ren', name: 'Ren' }],
    scene: { place: 'Cellar' },
    arrived: ['mara', 'ren'],
};

function chatOf() {
    return [
        story('Ren stands at the foot of the cellar stairs.'),
        user('I sit down on a crate, across from him.'),
        story('Ren keeps his hand on his sword.'),
        user('I get up and walk to the door.'),
    ];
}

const notice = mes => ({ name: 'SillyTavern System', is_user: false, is_system: true, mes, extra: {} });

test('a signature changes with the text and ignores notices', () => {
    const chat = chatOf();
    const before = signature(chat, 0, 1);
    assert.equal(signature(chat, 0, 1), before);
    chat.splice(1, 0, notice('Chat branch created.'));
    assert.equal(signature(chat, 0, 2), before);
    chat[2].mes += ' Slowly.';
    assert.notEqual(signature(chat, 0, 2), before);
});

test('story messages count whether or not they are hidden from the prompt', () => {
    assert.equal(isStory(user('Hello.')), true);
    assert.equal(isStory({ ...story('Hidden to save context.'), is_system: true }), true);
    assert.equal(isStory({ ...story('The wind picks up.'), is_system: true, extra: { type: 'narrator' } }), true);
    assert.equal(isStory(notice('Chat branch created.')), false);
    assert.equal(isStory({ ...story('A note to self.'), is_system: true, extra: { type: 'comment' } }), false);
    assert.equal(isStory(story('   ')), false);
    assert.equal(isStory(undefined), false);
});

test('hiding messages that were read does not make the ledger forget them', async () => {
    const chat = chatOf();
    const model = scripted({
        1: { ...SETUP, items: [{ id: 'knife', name: 'knife', holder: 'mara', where: 'in her boot' }] },
        3: { items: [{ id: 'knife', holder: 'cellar', where: 'on the floor' }] },
    });
    await catchUp(chat, 1, { generate: model.generate });
    await catchUp(chat, 3, { generate: model.generate });
    model.calls.length = 0;

    // The user hides the whole stretch to free context.
    for (const message of chat) message.is_system = true;
    chat.push(story('Ren looks at the floor.'), user('I keep my hands where he can see them.'));

    const result = await catchUp(chat, 5, { generate: model.generate });
    assert.deepEqual(model.calls.map(call => call.shown), [[4, 5]], 'only the new turn is read');
    assert.equal(result.ledger.items.knife.holder, 'cellar');
    assert.equal(result.ledger.items.knife.owner, 'mara');
});

test('hidden messages that were never read are read like any other', async () => {
    const chat = chatOf();
    chat[0].is_system = true;
    chat[1].is_system = true;
    const model = scripted({ 3: SETUP });
    await catchUp(chat, 3, { generate: model.generate, slowEvery: 0 });
    assert.deepEqual(model.calls[0].shown, [0, 1, 2, 3]);
});

test('each turn stores one batch on its last message', async () => {
    const chat = chatOf();
    const model = scripted({
        1: { ...SETUP, characters: [{ id: 'mara', posture: 'sitting', at: 'on a crate' }], positions: [{ a: 'mara', relation: 'across from', b: 'ren', distance: 'a few steps' }] },
        3: { characters: [{ id: 'mara', posture: 'standing', at: 'at the door' }] },
    });

    const first = await catchUp(chat, 1, { generate: model.generate });
    assert.equal(first.ledger.moment.chars.mara.posture, 'sitting');
    assert.equal(first.ledger.moment.positions.length, 1);
    assert.ok(chat[1].extra[KEY].sig);
    assert.equal(chat[0].extra[KEY], undefined);
    assert.deepEqual(model.calls.map(call => call.name), ['state_update', 'record_update'], 'the first stretch also seeds the long-term record');
    assert.deepEqual(model.calls[0].shown, [0, 1]);

    const second = await catchUp(chat, 3, { generate: model.generate });
    assert.deepEqual(model.calls.at(-1), { name: 'state_update', shown: [2, 3] });
    assert.equal(second.calls, 1);
    assert.equal(second.ledger.moment.chars.mara.at, 'at the door');
    assert.equal(second.ledger.moment.positions.length, 0, 'she moved and her position was not restated');
    assert.equal(second.pending, 0);
});

test('a turn that is already read costs no model call', async () => {
    const chat = chatOf();
    const model = scripted({ 1: SETUP, 3: {} });
    await catchUp(chat, 1, { generate: model.generate });
    await catchUp(chat, 3, { generate: model.generate });
    const before = model.calls.length;

    // A swipe or regeneration asks for the state before the reply again.
    const again = await catchUp(chat, 3, { generate: model.generate });
    assert.equal(model.calls.length, before);
    assert.equal(again.calls, 0);
    assert.deepEqual(again.ledger.scene.present, ['mara', 'ren']);
});

test('an edited message is read again, and only its stretch', async () => {
    const chat = chatOf();
    const model = scripted({
        1: { ...SETUP, characters: [{ id: 'mara', posture: 'sitting' }] },
        3: { characters: [{ id: 'ren', posture: 'standing' }] },
    });
    await catchUp(chat, 1, { generate: model.generate });
    await catchUp(chat, 3, { generate: model.generate });
    model.calls.length = 0;

    chat[1].mes = 'I stay on my feet.';
    assert.deepEqual(plan(chat, 3).work, [{ from: 0, to: 1 }]);

    const result = await catchUp(chat, 3, { generate: model.generate, slowEvery: 0 });
    assert.deepEqual(model.calls.filter(call => call.name === 'state_update'), [{ name: 'state_update', shown: [0, 1] }]);
    assert.deepEqual(plan(chat, 3).work, []);
    assert.equal(result.ledger.moment.chars.ren.posture, 'standing', 'the later stretch kept its operations');
});

test('a deleted message makes the next stretch grow and be read again', async () => {
    const chat = chatOf();
    const model = scripted({ 1: SETUP, 3: {} });
    await catchUp(chat, 1, { generate: model.generate });
    await catchUp(chat, 3, { generate: model.generate });

    chat.splice(1, 1);
    assert.deepEqual(plan(chat, 2).work, [{ from: 0, to: 2 }]);
});

test('a swipe of the last reply leaves the turn before it untouched', async () => {
    const chat = [...chatOf(), story('Ren lets her pass.')];
    const model = scripted({ 1: SETUP, 3: {} });
    await catchUp(chat, 1, { generate: model.generate });
    await catchUp(chat, 3, { generate: model.generate });
    model.calls.length = 0;

    chat[4].mes = 'Ren bars the door.';
    const result = await catchUp(chat, 3, { generate: model.generate });
    assert.equal(result.calls, 0);
    assert.deepEqual(plan(chat, 4).work, [{ from: 4, to: 4 }], 'the new reply is read with the next user message');
});

test('a long unread history is not read all at once', async () => {
    const chat = [];
    for (let i = 0; i < 40; i++) chat.push(i % 2 ? user(`user ${i}`) : story(`story ${i}`));
    const model = scripted({ 39: SETUP });
    const result = await catchUp(chat, 39, { generate: model.generate, maxMessages: 4, slowChars: 60 });
    assert.deepEqual(model.calls[0], { name: 'state_update', shown: [36, 37, 38, 39] });
    // The long-term record is seeded from as much recent chat as its budget allows, not from all of it.
    assert.equal(model.calls[1].name, 'record_update');
    assert.equal(model.calls[1].shown.at(-1), 39);
    assert.ok(model.calls[1].shown.length < 12);
    assert.equal(model.calls.length, 2);
    assert.equal(result.pending, 0);
    assert.deepEqual(result.ledger.scene.present, ['mara', 'ren']);
});

test('the slow pass comes round again after the set number of turns', async () => {
    const chat = [];
    for (let i = 0; i < 10; i++) chat.push(i % 2 ? user(`user ${i}`) : story(`story ${i}`));
    const model = scripted({ 1: SETUP });
    for (let upTo = 1; upTo < 10; upTo += 2) await catchUp(chat, upTo, { generate: model.generate, slowEvery: 2 });
    const slowAt = model.calls.filter(call => call.name === 'record_update').map(call => call.shown.at(-1));
    assert.deepEqual(slowAt, [1, 5, 9]);
    const second = model.calls.filter(call => call.name === 'record_update')[1];
    assert.deepEqual(second.shown, [2, 3, 4, 5], 'it reads everything since the last slow pass');
});

test('a failed model call stores nothing, so the turn is read again next time', async () => {
    const chat = chatOf();
    const result = await catchUp(chat, 1, { generate: async () => { throw new Error('connection refused'); } });
    assert.equal(chat[1].extra[KEY], undefined);
    assert.match(result.problems[0], /connection refused/);
    assert.equal(result.pending, 1);
});

test('an answer for a chat that changed during the call is discarded', async () => {
    const chat = chatOf();
    const other = [story('A different chat entirely.'), user('Hello there.')];

    // The chat is switched while the model is thinking: same array, new messages.
    const switching = async () => {
        chat.length = 0;
        chat.push(...other);
        return JSON.stringify(SETUP);
    };
    const result = await catchUp(chat, 1, { generate: switching });
    assert.equal(chat[1].extra[KEY], undefined, 'nothing from the old chat is written into the new one');
    assert.match(result.problems[0], /changed while they were being read/);
    assert.deepEqual(result.ledger.scene.present, []);

    // The same holds for an edit during the call.
    const edited = chatOf();
    const editing = async () => {
        edited[1].mes = 'I stay standing.';
        return JSON.stringify(SETUP);
    };
    await catchUp(edited, 1, { generate: editing });
    assert.equal(edited[1].extra[KEY], undefined);
});

test('an unreadable answer is stored as an empty batch with the problem noted', async () => {
    const chat = chatOf();
    const result = await catchUp(chat, 1, { generate: async () => 'no idea', slowEvery: 0 });
    assert.deepEqual(chat[1].extra[KEY].ops, []);
    assert.equal(chat[1].extra[KEY].problems.length, 1);
    assert.equal(result.pending, 0);
});

test('manual operations stay with their message and survive a re-read', async () => {
    const chat = chatOf();
    const model = scripted({ 1: { ...SETUP, characters: [{ id: 'ren', posture: 'standing' }] } });
    await catchUp(chat, 1, { generate: model.generate });

    addManual(chat, 1, [{ op: 'set', path: 'moment.chars.ren.posture', value: 'kneeling' }]);
    addManual(chat, 2, [{ op: 'set', path: 'cast.ren.role', value: 'deserter' }]);
    let state = currentLedger(chat, 3);
    assert.equal(state.ledger.moment.chars.ren.posture, 'kneeling');
    assert.equal(state.ledger.cast.ren.role, 'deserter');
    assert.equal(state.ledger.src['cast.ren.role'].by, 'manual');

    chat[0].mes += ' It is dark.';
    await catchUp(chat, 1, { generate: model.generate, slowEvery: 0 });
    state = currentLedger(chat, 3);
    assert.equal(state.ledger.moment.chars.ren.posture, 'kneeling');
    assert.equal(chat[1].extra[KEY].manual.length, 1);
});

test('pins are applied when the ledger is read', async () => {
    const chat = chatOf();
    const model = scripted({ 1: { ...SETUP, new_characters: [{ id: 'mara', name: 'Mara', role: 'pirate' }, { id: 'ren', name: 'Ren' }] } });
    await catchUp(chat, 1, { generate: model.generate });
    assert.equal(currentLedger(chat, 1).ledger.cast.mara.role, 'pirate');
    assert.equal(currentLedger(chat, 1, { pins: { 'cast.mara.role': 'smuggler' } }).ledger.cast.mara.role, 'smuggler');
});

test('linesOf skips notices and empty messages; clearStored removes everything', async () => {
    const chat = chatOf();
    chat.splice(1, 0, notice('Chat branch created.'), { name: 'Narrator', is_user: false, mes: '   ', extra: {} });
    assert.deepEqual(linesOf(chat, 0, 3).map(entry => entry.index), [0, 3]);

    const model = scripted({ 3: SETUP });
    await catchUp(chat, 3, { generate: model.generate });
    assert.equal(clearStored(chat), 1);
    assert.equal(clearStored(chat), 0);
    assert.deepEqual(plan(chat, 3).batches, []);
});

// ---------------------------------------------------------------------------
// The character card
// ---------------------------------------------------------------------------

const CARD = {
    sections: [
        { title: 'Character: Ren', text: 'Ren is a harbour guard with a broken nose.' },
        { title: "The player's character: Mara", text: 'Mara is a smuggler with red hair.' },
    ],
};

const CARD_FORM = {
    characters: [
        { id: 'mara', name: 'Mara', role: 'smuggler', look_add: ['red hair'] },
        { id: 'ren', name: 'Ren', role: 'harbour guard', look_add: ['broken nose'] },
    ],
    facts_add: ['The tide turns at midnight'],
};

/** Like `scripted`, and also answers the character card and can answer the slow pass. */
function withCard(script, { cardForm = CARD_FORM, slow = {}, failCard = false } = {}) {
    const calls = [];
    const saved = [];
    const generate = async request => {
        if (request.name === 'card_record') {
            calls.push({ name: request.name, shown: [] });
            if (failCard === 'throw') throw new Error('connection refused');
            return failCard ? 'no idea' : JSON.stringify(cardForm);
        }
        const shown = [...request.prompt.split('NEWEST MESSAGES')[1].matchAll(/\[#(\d+) /g)].map(match => Number(match[1]));
        calls.push({ name: request.name, shown, prompt: request.prompt });
        if (request.name === 'record_update') return JSON.stringify(slow[shown.at(-1)] ?? {});
        return JSON.stringify(script[shown.at(-1)] ?? {});
    };
    return { generate, calls, saved, saveSeed: seed => saved.push(seed) };
}

const IN_CELLAR = { scene: { place: 'Cellar' }, arrived: ['mara', 'ren'] };

test('a card signature changes with the card', () => {
    const before = cardSignature(CARD);
    assert.equal(cardSignature(structuredClone(CARD)), before);
    const edited = structuredClone(CARD);
    edited.sections[0].text += ' He limps.';
    assert.notEqual(cardSignature(edited), before);
    const retitled = structuredClone(CARD);
    retitled.sections[0].title = 'Character: Renn';
    assert.notEqual(cardSignature(retitled), before);
});

test('a new chat reads the card first, then the opening messages, then the story record', async () => {
    const chat = chatOf();
    const model = withCard({ 1: IN_CELLAR });
    const result = await catchUp(chat, 1, { generate: model.generate, card: CARD, saveSeed: model.saveSeed });

    assert.deepEqual(model.calls.map(call => call.name), ['card_record', 'state_update', 'record_update']);
    assert.equal(result.calls, 3);
    assert.match(model.calls[1].prompt, /"id": "mara"/, 'the fast pass already knows the characters from the card');
    assert.match(model.calls[1].prompt, /"id": "ren"/);

    assert.equal(model.saved.length, 1);
    assert.deepEqual(Object.keys(model.saved[0]), ['v', 'sig', 'ops']);
    assert.equal(model.saved[0].sig, cardSignature(CARD));
    assert.equal(result.seed, model.saved[0]);

    assert.deepEqual(result.ledger.scene.present, ['mara', 'ren'], 'ids from the card were usable at once');
    assert.equal(result.ledger.cast.ren.role, 'harbour guard');
    assert.deepEqual(result.ledger.facts, ['The tide turns at midnight']);
    assert.deepEqual(result.rejected, []);
});

test('the story overrides the card, and what it leaves alone stays', async () => {
    const chat = chatOf();
    const model = withCard({ 1: IN_CELLAR }, { slow: { 1: { characters: [{ id: 'ren', role: 'deserter' }] } } });
    const result = await catchUp(chat, 1, { generate: model.generate, card: CARD, saveSeed: model.saveSeed });
    assert.equal(result.ledger.cast.ren.role, 'deserter', 'the opening message wins');
    assert.deepEqual(result.ledger.cast.ren.look, ['broken nose'], 'the card still holds where nothing contradicts it');
    assert.equal(result.ledger.src['cast.ren.look'].by, 'card');
    assert.equal(result.ledger.src['cast.ren.role'].m, 1);

    const stored = currentLedger(chat, 1, { seed: model.saved[0] });
    assert.equal(stored.ledger.cast.ren.role, 'deserter');
    assert.equal(currentLedger(chat, 1).ledger.cast.mara, undefined, 'without the seed the card is not there');
});

test('later turns do not read the card again', async () => {
    const chat = chatOf();
    const model = withCard({ 1: IN_CELLAR, 3: {} });
    const first = await catchUp(chat, 1, { generate: model.generate, card: CARD, saveSeed: model.saveSeed });
    model.calls.length = 0;
    const second = await catchUp(chat, 3, { generate: model.generate, card: CARD, saveSeed: model.saveSeed, seed: first.seed });
    assert.deepEqual(model.calls.map(call => call.name), ['state_update']);
    assert.equal(model.saved.length, 1);
    assert.equal(second.ledger.cast.mara.role, 'smuggler');
});

test('the card is not read when a long chat is joined part-way', async () => {
    const chat = [];
    for (let i = 0; i < 40; i++) chat.push(i % 2 ? user(`user ${i}`) : story(`story ${i}`));
    const model = withCard({});
    const result = await catchUp(chat, 39, { generate: model.generate, card: CARD, saveSeed: model.saveSeed, maxMessages: 4 });
    assert.ok(!model.calls.some(call => call.name === 'card_record'));
    assert.equal(model.saved.length, 0);
    assert.equal(result.seed, null);

    // Read whole, as a rebuild does, the same chat starts with the card.
    const whole = withCard({});
    for (const message of chat) message.extra = {};
    await catchUp(chat, 1, { generate: whole.generate, card: CARD, saveSeed: whole.saveSeed, maxMessages: Infinity });
    assert.equal(whole.calls[0].name, 'card_record');
});

test('a card that cannot be read stores nothing and does not stop the turn', async () => {
    for (const failCard of ['throw', true]) {
        const chat = chatOf();
        const model = withCard({ 1: SETUP }, { failCard });
        const result = await catchUp(chat, 1, { generate: model.generate, card: CARD, saveSeed: model.saveSeed });
        assert.equal(model.saved.length, 0);
        assert.equal(result.seed, null);
        assert.match(result.problems[0], failCard === 'throw' ? /Reading the character card failed: connection refused/ : /Character card: /);
        assert.ok(chat[1].extra[KEY].sig, 'the messages were still read');
        assert.deepEqual(result.ledger.scene.present, ['mara', 'ren']);

        // It is not tried again by itself on the next turn; the panel offers it.
        model.calls.length = 0;
        chat.push(story('Ren nods.'), user('I wait.'));
        await catchUp(chat, 3, { generate: model.generate, card: CARD, saveSeed: model.saveSeed });
        assert.ok(!model.calls.some(call => call.name === 'card_record'));
    }
});

test('a different greeting after reading re-reads the stretch and keeps the seed', async () => {
    const chat = chatOf();
    const model = withCard({ 1: IN_CELLAR });
    const first = await catchUp(chat, 1, { generate: model.generate, card: CARD, saveSeed: model.saveSeed });
    model.calls.length = 0;

    chat[0].mes = 'Ren is asleep in the guardhouse when the alarm bell rings.';
    assert.deepEqual(plan(chat, 1).work, [{ from: 0, to: 1 }]);
    const again = await catchUp(chat, 1, { generate: model.generate, card: CARD, saveSeed: model.saveSeed, seed: first.seed });
    assert.ok(!model.calls.some(call => call.name === 'card_record'), 'the card is not read again');
    assert.equal(model.calls[0].name, 'state_update');
    assert.equal(model.saved.length, 1);
    assert.equal(again.ledger.cast.ren.role, 'harbour guard');
});

test('the seed does not shift the schedule of the story record', async () => {
    const chat = [];
    for (let i = 0; i < 10; i++) chat.push(i % 2 ? user(`user ${i}`) : story(`story ${i}`));
    const model = withCard({ 1: IN_CELLAR });
    let seed = null;
    for (let upTo = 1; upTo < 10; upTo += 2) {
        ({ seed } = await catchUp(chat, upTo, { generate: model.generate, card: CARD, saveSeed: model.saveSeed, seed, slowEvery: 2 }));
    }
    const slowAt = model.calls.filter(call => call.name === 'record_update').map(call => call.shown.at(-1));
    assert.deepEqual(slowAt, [1, 5, 9]);
    assert.equal(model.calls.filter(call => call.name === 'card_record').length, 1);
});

test('a chat that changes while the card is read gets nothing stored', async () => {
    const chat = chatOf();
    const saved = [];
    const switching = async request => {
        if (request.name === 'card_record') {
            chat.length = 0;
            chat.push(story('A different chat entirely.'), user('Hello there.'));
        }
        return JSON.stringify(CARD_FORM);
    };
    const result = await catchUp(chat, 1, { generate: switching, card: CARD, saveSeed: seed => saved.push(seed) });
    assert.equal(saved.length, 0, 'the seed of one chat is not written into another');
    assert.equal(chat[1].extra[KEY], undefined);
    assert.match(result.problems[0], /changed while the character card was being read/);
});
