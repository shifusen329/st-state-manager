import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBatch, emptyLedger, findPosition, fold } from '../src/ledger.js';
import { FAST_SCHEMA, SLOW_SCHEMA, buildFastPrompt, buildSlowPrompt, extract, fastFormToOps, parseJson, slowFormToOps } from '../src/extract.js';

const line = (index, isUser, text, name = isUser ? 'Mara' : 'Narrator') => ({ index, isUser, text, name });

function seeded() {
    return fold([{
        m: 1,
        ops: [
            { op: 'new', kind: 'cast', id: 'mara', fields: { name: 'Mara' } },
            { op: 'new', kind: 'cast', id: 'ren', fields: { name: 'Ren', role: 'guard' } },
            { op: 'scene', place: 'Cellar', present: ['mara', 'ren'] },
            { op: 'new', kind: 'item', id: 'knife', fields: { name: 'knife', holder: 'mara', where: 'in her boot' } },
            { op: 'set', path: 'moment.chars.ren.posture', value: 'standing' },
            { op: 'place', a: 'ren', relation: 'across from', b: 'mara', distance: 'a few steps' },
        ],
    }]).ledger;
}

test('parseJson reads JSON out of the ways models wrap it', () => {
    assert.deepEqual(parseJson('{"a": 1}'), { a: 1 });
    assert.deepEqual(parseJson('Here is the form:\n```json\n{"a": [1, 2,], "b": "x",}\n```\nDone.'), { a: [1, 2], b: 'x' });
    assert.deepEqual(parseJson({ a: 1 }), { a: 1 });
    assert.equal(parseJson('I cannot do that.'), null);
    assert.equal(parseJson(''), null);
    assert.equal(parseJson('[1, 2]'), null);
});

test('parseJson closes an answer that was cut off', () => {
    assert.deepEqual(parseJson('{"changed": "Ren sat down", "characters": [{"id": "ren", "posture": "sitt'), {
        changed: 'Ren sat down',
        characters: [{ id: 'ren', posture: 'sitt' }],
    });
    assert.deepEqual(parseJson('{"arrived": ["ivo"], "left": ['), { arrived: ['ivo'], left: [] });
    assert.deepEqual(parseJson('{"a": {"b": "has } and ] inside", "c":'), { a: { b: 'has } and ] inside', c: null } });
});

test('the fast form becomes operations in an order that applies cleanly', () => {
    const ledger = seeded();
    const form = {
        changed: 'Ivo came down the stairs and Mara handed him the knife.',
        new_characters: [{ id: 'ivo', name: 'Ivo', role: 'fence', look: ['grey beard'] }],
        scene: { place: '', spot: 'at the foot of the stairs' },
        time: { days_passed: 0, time_of_day: 'midnight', weather: 'rain' },
        arrived: ['ivo'],
        left: [],
        characters: [
            { id: 'mara', posture: 'sitting', at: 'on a crate', contact: 'none', clothing: [{ garment: 'coat', state: 'off' }], conditions_add: ['cut on the palm'] },
            { id: 'ivo', posture: 'standing' },
        ],
        positions: [
            { a: 'ivo', relation: 'in front of', b: 'mara', a_facing: 'toward', b_facing: 'toward', distance: 'within reach' },
            { a: 'ren', relation: 'behind', b: 'ivo', distance: 'a few steps' },
            { a: 'ren', relation: '', b: 'mara', distance: '' },
        ],
        items: [
            { id: 'knife', holder: 'ivo', where: 'in his hand', state: 'drawn' },
            { id: 'ledger_book', name: 'ledger book', holder: 'mara', where: 'inside her shirt' },
        ],
        fixtures_add: ['one crate'],
        effects_add: [],
        activity: 'handover',
        pending: 'Ivo asked Mara where the ledger is; she has not answered.',
    };
    const ops = fastFormToOps(form, ledger);
    const report = applyBatch(ledger, { m: 3, by: 'user', ops });

    assert.deepEqual(report.rejected, []);
    assert.deepEqual(ledger.scene.present, ['mara', 'ren', 'ivo']);
    assert.equal(ledger.scene.spot, 'at the foot of the stairs');
    assert.equal(ledger.scene.time, 'midnight');
    assert.equal(ledger.scene.weather, 'rain');
    assert.equal(ledger.cast.ivo.role, 'fence');
    assert.deepEqual(ledger.moment.chars.mara, { posture: 'sitting', at: 'on a crate' });
    assert.deepEqual(ledger.cast.mara.wearing, { coat: 'off' });
    assert.deepEqual(ledger.cast.mara.conditions, ['cut on the palm']);
    assert.equal(ledger.items.knife.holder, 'ivo');
    assert.equal(ledger.items.knife.owner, 'mara');
    assert.equal(ledger.items.knife.state, 'drawn');
    assert.equal(ledger.items.ledger_book.where, 'inside her shirt');
    assert.deepEqual(ledger.places.cellar.fixtures, ['one crate']);
    assert.equal(findPosition(ledger, 'mara', 'ivo').relation, 'in front of');
    assert.equal(findPosition(ledger, 'ren', 'ivo').relation, 'behind');
    assert.equal(findPosition(ledger, 'ren', 'mara').relation, 'across from', 'an empty position entry changes nothing');
    assert.equal(ledger.moment.activity, 'handover');
    assert.match(ledger.moment.pending, /where the ledger is/);
});

test('the fast form tolerates blanks, placeholders and wrong shapes', () => {
    const ledger = seeded();
    const ops = fastFormToOps({
        changed: 'none',
        new_characters: [{ id: '' }, 'junk', null],
        scene: 'the cellar',
        time: { days_passed: 'two', time_of_day: 'unknown' },
        arrived: 'nobody-in-particular',
        characters: [{ id: 'ren', posture: 'unchanged', at: 'same', contact: '?' }, { posture: 'sitting' }],
        positions: [{ a: 'ren', b: '', relation: 'behind' }],
        items: { id: 'knife' },
        pending: '-',
    }, ledger);
    assert.deepEqual(ops, [{ op: 'add', path: 'scene.present', value: 'nobody-in-particular' }]);
    assert.deepEqual(fastFormToOps(null, ledger), []);
    assert.deepEqual(fastFormToOps('text', ledger), []);
});

test('fixtures get a place to belong to when the scene has none', () => {
    const ledger = emptyLedger();
    const ops = fastFormToOps({ fixtures_add: ['a long table'] }, ledger);
    const report = applyBatch(ledger, { m: 1, ops });
    assert.deepEqual(report.rejected, []);
    assert.deepEqual(ledger.places[ledger.scene.place].fixtures, ['a long table']);
});

test('the slow form becomes operations for the long-term record', () => {
    const ledger = seeded();
    applyBatch(ledger, { m: 2, ops: [{ op: 'new', kind: 'knowledge', id: 'password', fields: { fact: 'the password is "low water"', known_by: ['mara'], not_known_by: ['ren'] } }] });
    const form = {
        characters: [
            { id: 'ren', aliases_add: ['Renn'], look_add: ['broken nose'], facts_add: ['served ten years in the harbour watch'], goal: 'keep his post' },
            { id: 'harbourmaster', handle: 'harbourmaster', role: 'runs the port', where: 'the customs house' },
        ],
        relations: [{ from: 'ren', to: 'mara', stage: 'strangers', stance: 'suspicious', calls: 'smuggler', agreements_add: ['no weapons until the tide turns'] }],
        knowledge: [{ id: 'password', fact: 'the password is "low water"', known_by: ['Ren'] }],
        threads: [{ id: 'gate', what: 'get through the harbour gate', kind: 'Goal', who: 'mara', status: 'open', due: 'before midnight' }],
        places: [{ id: 'harbour', name: 'Harbour', kind: 'port', route: 'ten minutes downhill from the cellar' }],
        items: [{ id: 'knife', owner: 'mara', notes: 'her father\'s' }, { id: 'no_such_item', notes: 'x' }],
        outcomes_add: ['Mara picked the cellar lock without being seen'],
        facts_add: ['The tide turns at midnight'],
    };
    const report = applyBatch(ledger, { m: 3, ops: slowFormToOps(form, ledger) });

    assert.deepEqual(report.rejected, []);
    assert.deepEqual(ledger.cast.ren.aliases, ['Renn']);
    assert.deepEqual(ledger.cast.ren.look, ['broken nose']);
    assert.equal(ledger.cast.ren.role, 'guard', 'fields the form left empty are untouched');
    assert.equal(ledger.cast.harbourmaster.handle, 'harbourmaster');
    assert.deepEqual(ledger.relations['ren>mara'], { stage: 'strangers', stance: 'suspicious', calls: 'smuggler', agreements: ['no weapons until the tide turns'] });
    assert.deepEqual(ledger.knowledge.password.known_by, ['mara', 'ren']);
    assert.deepEqual(ledger.knowledge.password.not_known_by, [], 'someone who was told no longer counts as not knowing');
    assert.deepEqual(ledger.threads.gate, { what: 'get through the harbour gate', kind: 'goal', who: 'mara', status: 'open', due: 'before midnight' });
    assert.equal(ledger.places.harbour.route, 'ten minutes downhill from the cellar');
    assert.equal(ledger.items.knife.notes, "her father's");
    assert.deepEqual(ledger.outcomes, ['Mara picked the cellar lock without being seen']);
    assert.deepEqual(ledger.facts, ['The tide turns at midnight']);
});

test('the prompts carry the record, the messages and the form', () => {
    const ledger = seeded();
    const fast = buildFastPrompt({
        ledger,
        earlier: [line(1, false, 'Ren blocks the stairs.')],
        messages: [line(2, false, 'Ren draws his sword.'), line(3, true, 'I back against the wall.')],
        userName: 'Mara',
    });
    assert.match(fast.system, /one entry for every pair of characters in the scene/);
    assert.match(fast.prompt, /CURRENT RECORD/);
    assert.match(fast.prompt, /"relation": "across from"/);
    assert.match(fast.prompt, /"holder": "mara"/);
    assert.match(fast.prompt, /EARLIER MESSAGES[^\n]*\n\[#1 STORY, by Narrator\]\nRen blocks the stairs\./);
    assert.match(fast.prompt, /NEWEST MESSAGES[^\n]*\n\[#2 STORY, by Narrator\]\nRen draws his sword\.\n\n\[#3 USER, playing Mara\]\nI back against the wall\./);
    assert.match(fast.prompt, /FORM\n\{/);
    assert.doesNotMatch(fast.prompt, /"spot": ""[^]*CURRENT RECORD/, 'empty fields are left out of the record');

    const slow = buildSlowPrompt({ ledger, messages: [line(3, true, 'I back against the wall.')] });
    assert.match(slow.system, /long-term record/);
    assert.match(slow.prompt, /"role": "guard"/);
    assert.doesNotMatch(slow.prompt, /EARLIER MESSAGES/);
});

test('the schemas name every field of the forms', () => {
    assert.deepEqual(Object.keys(FAST_SCHEMA.properties), [
        'changed', 'new_characters', 'scene', 'time', 'arrived', 'left', 'characters', 'positions', 'items',
        'fixtures_add', 'fixtures_remove', 'effects_add', 'effects_remove', 'activity', 'pending',
    ]);
    assert.deepEqual(Object.keys(SLOW_SCHEMA.properties), ['characters', 'relations', 'knowledge', 'threads', 'places', 'items', 'outcomes_add', 'facts_add']);
    assert.ok(FAST_SCHEMA.properties.positions.items.properties.relation.enum.includes('behind'));
    assert.ok(!FAST_SCHEMA.properties.positions.items.properties.relation.enum.includes('straddled by'), 'reverse views are derived, never asked for');
});

test('extract runs the fast pass alone on an ordinary turn', async () => {
    const requests = [];
    const result = await extract({
        ledger: seeded(),
        messages: [line(3, true, 'I sit on the crate.')],
        generate: async request => {
            requests.push(request);
            return '{"changed": "Mara sat down", "characters": [{"id": "mara", "posture": "sitting", "at": "on the crate"}]}';
        },
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].name, 'state_update');
    assert.equal(requests[0].schema, FAST_SCHEMA);
    assert.equal(result.slow, false);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.ops.map(op => op.path), ['moment.chars.mara.posture', 'moment.chars.mara.at', 'moment.changed']);
});

test('extract adds the slow pass on a scene change and lets it use new ids', async () => {
    const answers = [
        '{"new_characters": [{"id": "ivo", "name": "Ivo"}], "scene": {"place": "Harbour"}, "arrived": ["ivo"]}',
        '{"characters": [{"id": "ivo", "role": "fence"}], "relations": [{"from": "ivo", "to": "mara", "stage": "old partners"}]}',
    ];
    const requests = [];
    const ledger = seeded();
    const result = await extract({
        ledger,
        messages: [line(3, true, 'We walk down to the harbour, where Ivo is waiting.')],
        generate: async request => {
            requests.push(request);
            return answers.shift();
        },
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].name, 'record_update');
    assert.match(requests[1].prompt, /"id": "ivo"/, 'the slow pass sees the character the fast pass created');
    assert.equal(result.slow, true);

    const report = applyBatch(ledger, { m: 3, ops: result.ops });
    assert.deepEqual(report.rejected, []);
    assert.equal(ledger.scene.place, 'harbour');
    assert.equal(ledger.cast.ivo.role, 'fence');
    assert.equal(ledger.relations['ivo>mara'].stage, 'old partners');
});

test('extract reports an unreadable answer and returns no operations for it', async () => {
    const result = await extract({
        ledger: seeded(),
        messages: [line(3, true, 'I wait.')],
        slow: true,
        generate: async () => 'Sorry, I cannot help with that.',
    });
    assert.deepEqual(result.ops, []);
    assert.equal(result.slow, false);
    assert.equal(result.problems.length, 2);
});

// ---------------------------------------------------------------------------
// The character card
// ---------------------------------------------------------------------------

const CARD = {
    sections: [
        { title: 'Character: Mara', text: 'Mara is a smuggler with red hair and a scar on her chin. She secretly plans to sell the ledger to the harbourmaster.' },
        { title: 'Personality of Mara', text: 'Dry, watchful, loyal to her crew.' },
        { title: 'Scenario', text: 'Mara and Ren meet in a cellar under the harbour. The tide turns at midnight.' },
        { title: "The player's character: Ren", text: 'Ren is a harbour guard who served ten years in the watch.' },
    ],
};

test('the card prompt carries every section of the card and no messages', async () => {
    const { buildSeedPrompt } = await import('../src/extract.js');
    const { system, prompt } = buildSeedPrompt({ card: CARD });
    assert.match(system, /story that is about to begin/);
    assert.match(system, /instructions to the storyteller/);
    assert.match(system, /the opening message of the story will say that/);
    assert.match(prompt, /^CHARACTER CARD\n\[Character: Mara\]\nMara is a smuggler/);
    assert.match(prompt, /\[Personality of Mara\]\nDry, watchful/);
    assert.match(prompt, /\[Scenario\]\nMara and Ren meet in a cellar/);
    assert.match(prompt, /\[The player's character: Ren\]\nRen is a harbour guard/);
    assert.match(prompt, /FORM\n\{/);
    assert.doesNotMatch(prompt, /NEWEST MESSAGES|CURRENT RECORD/);
});

test('a long card is shortened section by section, and empty sections are dropped', async () => {
    const { buildSeedPrompt } = await import('../src/extract.js');
    const long = { sections: [{ title: 'Character: Mara', text: 'a'.repeat(9000) }, { title: 'Scenario', text: 'b'.repeat(1000) }, { title: 'Personality of Mara', text: '   ' }] };
    const { prompt } = buildSeedPrompt({ card: long, maxChars: 2000 });
    const card = prompt.split('\n\nFORM\n')[0];
    assert.ok(card.length < 2400, `card part is ${card.length} characters`);
    assert.match(card, /a{1000,} \[\.\.\.\]/);
    assert.match(card, /\[Scenario\]\nb{200,}/, 'the short section keeps a fair share');
    assert.doesNotMatch(card, /Personality of Mara/);

    const whole = buildSeedPrompt({ card: long, maxChars: 0 }).prompt;
    assert.match(whole, /a{9000}/, 'no limit sends the card whole');
});

test('what the model makes of the card becomes the long-term record', async () => {
    const { extractSeed } = await import('../src/extract.js');
    const requests = [];
    const result = await extractSeed({
        card: CARD,
        generate: async request => {
            requests.push(request);
            return JSON.stringify({
                characters: [
                    { id: 'mara', name: 'Mara', role: 'smuggler', look_add: ['red hair', 'scar on her chin'], hidden_goal: 'sell the ledger to the harbourmaster' },
                    { id: 'ren', name: 'Ren', role: 'harbour guard', facts_add: ['served ten years in the watch'] },
                ],
                relations: [{ from: 'mara', to: 'ren', stage: 'strangers', stance: 'wary' }],
                knowledge: [{ id: 'sale', fact: 'Mara plans to sell the ledger', known_by: ['mara'], not_known_by: ['ren'] }],
                threads: [{ id: 'sale', what: 'sell the ledger to the harbourmaster', kind: 'goal', who: 'mara', status: 'open' }],
                places: [{ id: 'cellar', name: 'Cellar', within: 'the harbour' }],
                items: [{ id: 'ledger_book', notes: 'ignored: the card pass creates no items' }],
                facts_add: ['The tide turns at midnight'],
            });
        },
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].name, 'card_record');
    assert.equal(requests[0].schema, SLOW_SCHEMA);
    assert.deepEqual(result.problems, []);

    const { ledger, rejected } = fold([{ m: -1, by: 'card', ops: result.ops }]);
    assert.deepEqual(rejected, []);
    assert.equal(ledger.cast.mara.hidden_goal, 'sell the ledger to the harbourmaster');
    assert.deepEqual(ledger.cast.mara.look, ['red hair', 'scar on her chin']);
    assert.equal(ledger.cast.ren.role, 'harbour guard');
    assert.deepEqual(ledger.relations['mara>ren'], { stage: 'strangers', stance: 'wary' });
    assert.deepEqual(ledger.knowledge.sale.not_known_by, ['ren']);
    assert.equal(ledger.threads.sale.status, 'open');
    assert.equal(ledger.places.cellar.within, 'the harbour');
    assert.deepEqual(ledger.facts, ['The tide turns at midnight']);
    assert.deepEqual(ledger.items, {});
    assert.deepEqual(ledger.scene.present, [], 'the card sets no scene');
    assert.equal(ledger.src['cast.mara.role'].by, 'card');
});

test('an unreadable answer to the card yields no operations and says so', async () => {
    const { extractSeed } = await import('../src/extract.js');
    const result = await extractSeed({ card: CARD, generate: async () => 'I would rather not.' });
    assert.deepEqual(result.ops, []);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /character card/);
});
