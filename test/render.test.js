import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold } from '../src/ledger.js';
import { describePosition, estimateTokens, renderFar, renderNear } from '../src/render.js';

function story(extra = []) {
    return fold([
        {
            m: 1,
            by: 'user',
            ops: [
                { op: 'new', kind: 'cast', id: 'mara', fields: { name: 'Mara', role: 'smuggler', look: ['red hair', 'scar on chin'], hidden_goal: 'sell the ledger to the harbourmaster' } },
                { op: 'new', kind: 'cast', id: 'ren', fields: { name: 'Ren', role: 'guard' } },
                { op: 'new', kind: 'cast', id: 'ivo', fields: { name: 'Ivo', role: 'fence', where: 'at sea aboard the Gull' } },
                { op: 'new', kind: 'cast', id: 'sailor', fields: { handle: 'one-eyed sailor' } },
                { op: 'scene', place: 'Cellar', spot: 'by the stairs', present: ['mara', 'ren'] },
                { op: 'advance', time: 'dusk' },
                { op: 'add', path: 'scene.fixtures', value: ['one crate', 'a lantern, lit'] },
                { op: 'add', path: 'scene.effects', value: 'tripwire across the top stair' },
                { op: 'new', kind: 'item', id: 'knife', fields: { name: 'knife', holder: 'mara', where: 'in her boot' } },
                { op: 'new', kind: 'item', id: 'key', fields: { name: 'brass key', holder: 'ren', notes: 'opens the harbour gate' } },
                { op: 'new', kind: 'item', id: 'map', fields: { name: 'sea chart', holder: 'ivo' } },
                { op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' },
                { op: 'set', path: 'moment.chars.mara.at', value: 'on the crate' },
                { op: 'set', path: 'moment.chars.ren.posture', value: 'standing' },
                { op: 'place', a: 'ren', relation: 'in front of', b: 'mara', facing: 'toward', distance: 'a few steps' },
                { op: 'set', path: 'relations.mara>ren.stance', value: 'wary truce' },
                { op: 'add', path: 'relations.mara>ren.agreements', value: 'no weapons drawn until the tide turns' },
                { op: 'set', path: 'relations.mara>ivo.stage', value: 'old partners' },
                { op: 'new', kind: 'thread', id: 'gate', fields: { what: 'get through the harbour gate', kind: 'goal', who: 'mara', status: 'open' } },
                { op: 'new', kind: 'thread', id: 'bribe', fields: { what: 'bribe the watch', kind: 'plan', status: 'failed' } },
                { op: 'new', kind: 'knowledge', id: 'password', fields: { fact: 'the password is "low water"', known_by: ['mara'], not_known_by: ['ren'] } },
                { op: 'new', kind: 'place', id: 'harbour', fields: { name: 'Harbour', kind: 'port', route: 'ten minutes downhill from the cellar' } },
                { op: 'add', path: 'outcomes', value: 'Mara picked the cellar lock without being seen' },
                { op: 'add', path: 'facts', value: 'the tide turns at midnight' },
                { op: 'set', path: 'moment.changed', value: 'Ren stepped off the stairs toward Mara' },
                { op: 'set', path: 'moment.pending', value: 'Ren asked Mara for the password; she has not answered' },
            ],
        },
        ...extra,
    ]).ledger;
}

test('the near block states the present moment', () => {
    const text = renderNear(story());
    const lines = text.split('\n');
    assert.equal(lines[0], '[Current state. This overrides earlier messages.]');
    assert.equal(lines[1], 'Just changed: Ren stepped off the stairs toward Mara.');
    assert.match(text, /^Scene: Cellar, by the stairs\. Day 1, dusk\. Present: Mara, Ren\.$/m);
    assert.match(text, /^Here: one crate, a lantern, lit\.$/m);
    assert.match(text, /^Active: tripwire across the top stair\.$/m);
    assert.match(text, /^Mara: Sitting, on the crate\. Has: knife \(in her boot\)\.$/m);
    assert.match(text, /^Ren: Standing\. Has: brass key\.$/m);
    assert.match(text, /^Position: Ren is in front of Mara, facing them\. They are a few steps apart, not touching\.$/m);
    assert.match(text, /^Mara toward Ren: wary truce\. Agreed: no weapons drawn until the tide turns\.$/m);
    assert.match(text, /^Waiting on: Ren asked Mara for the password; she has not answered\.$/m);
    assert.doesNotMatch(text, /Ivo|sea chart/, 'absent characters and their items stay out of the near block');
});

test('a pair without a record is named as not established', () => {
    const ledger = story([{ m: 2, ops: [{ op: 'set', path: 'moment.chars.mara.at', value: 'at the door' }] }]);
    const text = renderNear(ledger);
    assert.match(text, /^Position: Mara and Ren: position not established\.$/m);
    assert.doesNotMatch(text, /in front of/);
});

test('position lines survive any budget', () => {
    const text = renderNear(story(), { budget: 20 });
    assert.match(text, /^Position: Ren is in front of Mara/m);
    assert.doesNotMatch(text, /^Here:/m);
    assert.ok(text.split('\n').length <= 3);
});

test('the budget drops the least important lines first', () => {
    const full = renderNear(story());
    const trimmed = renderNear(story(), { budget: Math.floor(estimateTokens(full) * 0.7) });
    assert.ok(estimateTokens(trimmed) < estimateTokens(full));
    assert.match(trimmed, /^Just changed:/m);
    assert.match(trimmed, /^Scene:/m);
    assert.doesNotMatch(trimmed, /^Here:/m);
});

test('positions are described in words for every relation', () => {
    const ledger = story();
    const base = { a: 'mara', b: 'ren' };
    assert.equal(describePosition(ledger, { ...base, relation: 'in the lap of', distance: 'touching' }), "Mara is in Ren's lap. They are touching.");
    assert.equal(describePosition(ledger, { ...base, relation: 'carried by', distance: 'touching' }), 'Mara is being carried by Ren. They are touching.');
    assert.equal(describePosition(ledger, { ...base, relation: 'behind', facing: 'toward', b_facing: 'away', distance: 'touching' }), 'Mara is behind Ren, facing them. Ren is facing away from Mara. They are touching.');
    assert.equal(describePosition(ledger, { ...base, relation: '', distance: 'across the room' }), 'Mara and Ren are across the room from each other, not touching.');
});

test('an item taken from a character is stated as gone', () => {
    const ledger = story([{ m: 2, ops: [{ op: 'move', item: 'knife', holder: 'cellar', where: 'on the floor by the stairs' }] }]);
    const text = renderNear(ledger);
    assert.match(text, /^Mara: .*No longer has: knife \(Cellar, on the floor by the stairs\)\.$/m);
    assert.match(text, /^Items here: knife \(on the floor by the stairs\)\.$/m);
});

test('clothing lists what is worn and what is not', () => {
    const ledger = story([{
        m: 2,
        ops: [
            { op: 'set', path: 'cast.ren.wearing.cloak', value: 'on' },
            { op: 'set', path: 'cast.ren.wearing.sword belt', value: 'undone' },
            { op: 'set', path: 'cast.ren.wearing.gloves', value: 'off' },
            { op: 'add', path: 'cast.ren.conditions', value: 'cut on the left forearm' },
        ],
    }]);
    assert.match(renderNear(ledger), /^Ren: Standing\. Wearing: cloak\. Clothing: sword belt undone, gloves off\. Condition: cut on the left forearm\. Has: brass key\.$/m);
});

test('the far block holds the cast, the world and what is settled', () => {
    const text = renderFar(story());
    assert.equal(text.split('\n')[0], '[Story record]');
    assert.match(text, /^Mara: Smuggler\. Looks: red hair, scar on chin\. Secretly wants \(do not reveal outright\): sell the ledger to the harbourmaster\.$/m);
    assert.match(text, /^Ivo: Fence\. Now: at sea aboard the Gull\.$/m);
    assert.match(text, /^Mara toward Ivo: old partners\.$/m);
    assert.doesNotMatch(text, /wary truce/, 'relations between present characters are in the near block');
    assert.match(text, /^Sea chart: with Ivo\.$/m);
    assert.match(text, /^Brass key: opens the harbour gate\.$/m);
    assert.match(text, /^Harbour: Port\. Ten minutes downhill from the cellar\.$/m);
    assert.match(text, /^Known to Mara; not known to Ren: the password is "low water"\.$/m);
    assert.match(text, /^Open: get through the harbour gate \(goal, Mara\)\.$/m);
    assert.match(text, /^Settled: bribe the watch \(plan\) \[failed\]\.$/m);
    assert.match(text, /^Already happened: Mara picked the cellar lock without being seen\.$/m);
    assert.match(text, /^Fact: the tide turns at midnight\.$/m);
});

test('an unnamed character is shown by its handle', () => {
    const ledger = story([{ m: 2, ops: [{ op: 'add', path: 'scene.present', value: 'sailor' }, { op: 'set', path: 'moment.chars.sailor.posture', value: 'standing' }, { op: 'set', path: 'moment.chars.sailor.at', value: 'in the doorway' }] }]);
    const text = renderNear(ledger);
    assert.match(text, /Present: Mara, Ren, the one-eyed sailor\./);
    assert.match(text, /^the one-eyed sailor: Standing, in the doorway\.$/m);
});

test('the day is stated once it matters', () => {
    const ledger = story([{ m: 2, ops: [{ op: 'advance', days: 2, time: 'dawn' }] }]);
    assert.match(renderNear(ledger), /^Scene: Cellar, by the stairs\. Day 3, dawn\. Present: Mara, Ren\.$/m);
    assert.match(renderFar(ledger), /^It is day 3 since the story began\.$/m);
});

test('an empty ledger renders nothing', () => {
    const { ledger } = fold([]);
    assert.equal(renderNear(ledger), '');
    assert.equal(renderFar(ledger), '');
});
