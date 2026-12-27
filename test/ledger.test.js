import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBatch, emptyLedger, findPosition, flatten, fold, positionFrom, resolveId, reversePosition, slug } from '../src/ledger.js';

/** Two characters in a room, as the first batch of a chat. */
function opening() {
    return {
        m: 1,
        by: 'user',
        ops: [
            { op: 'new', kind: 'cast', id: 'mara', fields: { name: 'Mara', role: 'smuggler', look: ['red hair'] } },
            { op: 'new', kind: 'cast', id: 'ren', fields: { name: 'Ren', role: 'guard' } },
            { op: 'scene', place: 'Cellar', spot: 'by the stairs', present: ['mara', 'ren'] },
        ],
    };
}

test('slug makes stable ids', () => {
    assert.equal(slug('One-Eyed Sailor'), 'one_eyed_sailor');
    assert.equal(slug("Mara's  knife"), 'maras_knife');
    assert.equal(slug('Éowyn'), 'eowyn');
});

test('names, handles and aliases reach the same record', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'new', kind: 'cast', id: 'sailor', fields: { handle: 'one-eyed sailor', aliases: ['Black Jack', 'scar face'] } }] },
    ]);
    assert.equal(resolveId(ledger, 'cast', 'Mara'), 'mara');
    assert.equal(resolveId(ledger, 'cast', 'One-Eyed Sailor'), 'sailor');
    assert.equal(resolveId(ledger, 'cast', 'black jack'), 'sailor');
    assert.equal(resolveId(ledger, 'cast', 'nobody'), '');
});

test('a second "new" for a known name updates instead of duplicating', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'new', kind: 'cast', id: 'Mara the smuggler', fields: { name: 'Mara', look: ['scar on chin'] } }] },
    ]);
    assert.deepEqual(Object.keys(ledger.cast), ['mara', 'ren']);
    assert.deepEqual(ledger.cast.mara.look, ['red hair', 'scar on chin']);
});

test('unknown ids, paths and types are rejected and reported', () => {
    const { ledger, rejected } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'cast.nobody.role', value: 'ghost' },
                { op: 'set', path: 'cast.mara.shoe_size', value: '7' },
                { op: 'set', path: 'scene.day', value: 'soon' },
                { op: 'add', path: 'scene.present', value: 'nobody' },
                { op: 'teleport', path: 'x' },
                { op: 'set', path: 'cast.mara.role', value: 'captain' },
            ],
        },
    ]);
    assert.equal(rejected.length, 5);
    assert.equal(ledger.cast.mara.role, 'captain');
    assert.ok(rejected.every(entry => entry.m === 2 && entry.reason));
});

test('place records one position per pair and replaces it', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'place', a: 'mara', relation: 'across from', b: 'ren', distance: 'a few steps' }] },
        { m: 3, ops: [{ op: 'place', a: 'ren', relation: 'behind', b: 'mara', facing: 'toward', b_facing: 'away', distance: 'touching' }] },
    ]);
    assert.equal(ledger.moment.positions.length, 1);
    const record = findPosition(ledger, 'mara', 'ren');
    assert.equal(record.a, 'ren');
    assert.equal(record.relation, 'behind');
});

test('the reverse view of a position is derived, not stored', () => {
    const record = { a: 'ren', b: 'mara', relation: 'behind', facing: 'toward', b_facing: 'away', distance: 'touching', m: 3 };
    const reversed = reversePosition(record);
    assert.equal(reversed.a, 'mara');
    assert.equal(reversed.relation, 'in front of');
    assert.equal(reversed.facing, 'away');
    assert.equal(reversed.b_facing, 'toward');
    assert.equal(reversed.distance, 'touching');
    assert.equal(positionFrom(record, 'mara').relation, 'in front of');
    assert.equal(positionFrom(record, 'ren').relation, 'behind');
    for (const [relation, inverse] of [['on top of', 'underneath'], ['astride', 'straddled by'], ['in the lap of', 'holding in lap'], ['carrying', 'carried by'], ['beside', 'beside']]) {
        assert.equal(reversePosition({ a: 'x', b: 'y', relation }).relation, inverse);
        assert.equal(reversePosition(reversePosition({ a: 'x', b: 'y', relation })).relation, relation);
    }
});

test('relation, facing and distance accept common wording and reject the rest', () => {
    const { ledger, rejected } = fold([
        opening(),
        { m: 2, ops: [{ op: 'place', a: 'mara', relation: 'next to', b: 'ren', facing: 'towards', distance: 'close' }] },
    ]);
    const record = findPosition(ledger, 'mara', 'ren');
    assert.deepEqual([record.relation, record.facing, record.distance], ['beside', 'toward', 'within reach']);
    assert.equal(rejected.length, 0);

    const second = fold([opening(), { m: 2, ops: [{ op: 'place', a: 'mara', relation: 'orbiting', b: 'ren' }] }]);
    assert.equal(second.ledger.moment.positions.length, 0);
    assert.equal(second.rejected.length, 1);
});

test('a touching relation cannot be recorded at a distance', () => {
    const { ledger, notes } = fold([
        opening(),
        { m: 2, ops: [{ op: 'place', a: 'mara', relation: 'astride', b: 'ren', distance: 'across the room' }] },
    ]);
    assert.equal(findPosition(ledger, 'mara', 'ren').distance, 'touching');
    assert.equal(notes.length, 1);
});

test('a position needs both characters in the scene', () => {
    const { rejected } = fold([
        opening(),
        { m: 2, ops: [{ op: 'new', kind: 'cast', id: 'ivo', fields: { name: 'Ivo' } }, { op: 'place', a: 'mara', relation: 'beside', b: 'ivo' }] },
    ]);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason, /present/);
});

test('a pair position is dropped when one of the two moves and it is not stated again', () => {
    const batches = [
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' },
                { op: 'set', path: 'moment.chars.mara.at', value: 'on a crate' },
                { op: 'place', a: 'mara', relation: 'across from', b: 'ren', distance: 'a few steps' },
            ],
        },
    ];
    const moved = fold([...batches, { m: 3, ops: [{ op: 'set', path: 'moment.chars.mara.at', value: 'at the door' }] }]);
    assert.equal(moved.ledger.moment.positions.length, 0);
    assert.equal(moved.notes.length, 1);

    const restated = fold([...batches, {
        m: 3,
        ops: [
            { op: 'set', path: 'moment.chars.mara.at', value: 'at the door' },
            { op: 'place', a: 'mara', relation: 'behind', b: 'ren', distance: 'a few steps' },
        ],
    }]);
    assert.equal(findPosition(restated.ledger, 'mara', 'ren').relation, 'behind');

    const same = fold([...batches, { m: 3, ops: [{ op: 'set', path: 'moment.chars.mara.posture', value: 'Sitting' }] }]);
    assert.equal(same.ledger.moment.positions.length, 1, 'restating the same posture is not a move');
});

test('contact at "across the room" stated in the same batch is rejected', () => {
    const { ledger, rejected } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'place', a: 'ren', relation: 'across from', b: 'mara', distance: 'across the room' },
                { op: 'set', path: 'moment.chars.ren.contact', value: "gripping Mara's wrist" },
            ],
        },
    ]);
    assert.equal(ledger.moment.chars.ren, undefined);
    assert.equal(rejected.length, 1);
    assert.match(rejected[0].reason, /distance/);
    assert.equal(findPosition(ledger, 'mara', 'ren').distance, 'across the room');
});

test('new contact drops an older position that says they are apart', () => {
    const { ledger, rejected, notes } = fold([
        opening(),
        { m: 2, ops: [{ op: 'place', a: 'ren', relation: 'across from', b: 'mara', distance: 'a few steps' }] },
        { m: 3, ops: [{ op: 'set', path: 'moment.chars.ren.restraint', value: 'wrists held by Mara' }] },
    ]);
    assert.equal(ledger.moment.chars.ren.restraint, 'wrists held by Mara');
    assert.equal(ledger.moment.positions.length, 0);
    assert.equal(rejected.length, 0);
    assert.equal(notes.length, 1);
});

test('placing two characters apart clears an older hold between them', () => {
    const { ledger } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'place', a: 'ren', relation: 'behind', b: 'mara', distance: 'touching' },
                { op: 'set', path: 'moment.chars.ren.contact', value: "hand on Mara's shoulder" },
                { op: 'set', path: 'moment.chars.ren.posture', value: 'standing' },
            ],
        },
        { m: 3, ops: [{ op: 'place', a: 'ren', relation: 'across from', b: 'mara', distance: 'across the room' }] },
    ]);
    assert.equal(ledger.moment.chars.ren.contact, undefined);
    assert.equal(ledger.moment.chars.ren.posture, 'standing');
});

test('a scene change clears the moment and keeps the world', () => {
    const { ledger } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' },
                { op: 'set', path: 'moment.activity', value: 'arguing over the price' },
                { op: 'place', a: 'mara', relation: 'beside', b: 'ren', distance: 'within reach' },
                { op: 'add', path: 'scene.fixtures', value: ['one crate', 'a lantern'] },
            ],
        },
        { m: 3, ops: [{ op: 'scene', place: 'Harbour', spot: 'end of the pier' }] },
    ]);
    assert.deepEqual(ledger.moment.chars, {});
    assert.deepEqual(ledger.moment.positions, []);
    assert.equal(ledger.moment.activity, '');
    assert.equal(ledger.scene.place, 'harbour');
    assert.equal(ledger.scene.spot, 'end of the pier');
    assert.deepEqual(ledger.scene.present, ['mara', 'ren']);
    assert.deepEqual(ledger.places.cellar.fixtures, ['one crate', 'a lantern'], 'fixtures stay with the place');
    assert.equal(ledger.cast.mara.role, 'smuggler');
});

test('changing only the spot keeps the moment', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' }] },
        { m: 3, ops: [{ op: 'scene', place: 'cellar', spot: 'against the far wall' }] },
    ]);
    assert.equal(ledger.scene.spot, 'against the far wall');
    assert.equal(ledger.moment.chars.mara.posture, 'sitting');
});

test('leaving the scene removes that character\'s positions and pose', () => {
    const { ledger } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'moment.chars.ren.posture', value: 'standing' },
                { op: 'place', a: 'mara', relation: 'beside', b: 'ren', distance: 'within reach' },
            ],
        },
        { m: 3, ops: [{ op: 'remove', path: 'scene.present', value: 'Ren' }] },
    ]);
    assert.deepEqual(ledger.scene.present, ['mara']);
    assert.equal(ledger.moment.positions.length, 0);
    assert.equal(ledger.moment.chars.ren, undefined);
});

test('advance moves the calendar and a new day clears the moment', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' }, { op: 'advance', time: 'dusk' }] },
    ]);
    assert.equal(ledger.scene.day, 1);
    assert.equal(ledger.scene.time, 'dusk');
    assert.equal(ledger.moment.chars.mara.posture, 'sitting');

    const later = fold([
        opening(),
        { m: 2, ops: [{ op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' }] },
        { m: 3, ops: [{ op: 'advance', days: 3, time: 'morning' }] },
    ]);
    assert.equal(later.ledger.scene.day, 4);
    assert.deepEqual(later.ledger.moment.chars, {});
});

test('move tracks the holder and remembers who an item was taken from', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'new', kind: 'item', id: 'knife', fields: { name: 'knife', holder: 'Mara', where: 'in her boot' } }] },
        { m: 3, ops: [{ op: 'move', item: 'knife', holder: 'cellar', where: 'on the floor' }] },
    ]);
    assert.equal(ledger.items.knife.holder, 'cellar');
    assert.equal(ledger.items.knife.where, 'on the floor');
    assert.equal(ledger.items.knife.owner, 'mara');

    const back = fold([
        opening(),
        { m: 2, ops: [{ op: 'new', kind: 'item', id: 'knife', fields: { name: 'knife', holder: 'mara', where: 'in her boot' } }] },
        { m: 3, ops: [{ op: 'move', item: 'knife', holder: 'ren' }] },
        { m: 4, ops: [{ op: 'move', item: 'knife', holder: 'mara' }] },
    ]);
    assert.equal(back.ledger.items.knife.holder, 'mara');
    assert.equal(back.ledger.items.knife.owner, undefined);
    assert.equal(back.ledger.items.knife.where, undefined, 'the old "where" described the old holder');
});

test('garment states are normalised', () => {
    const { ledger, rejected } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'cast.mara.wearing.Leather Coat', value: 'unbuttoned' },
                { op: 'set', path: 'cast.mara.wearing.boots', value: 'removed' },
                { op: 'set', path: 'cast.mara.wearing.hat', value: 'jaunty' },
            ],
        },
    ]);
    assert.deepEqual(ledger.cast.mara.wearing, { leather_coat: 'undone', boots: 'off' });
    assert.equal(rejected.length, 1);
});

test('relations are directed and need two known characters', () => {
    const { ledger, rejected } = fold([
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'relations.Mara>Ren.stance', value: 'wary truce' },
                { op: 'add', path: 'relations.mara>ren.agreements', value: 'no harm until morning' },
                { op: 'set', path: 'relations.mara>nobody.stance', value: 'x' },
            ],
        },
    ]);
    assert.deepEqual(ledger.relations['mara>ren'], { stance: 'wary truce', agreements: ['no harm until morning'] });
    assert.equal(ledger.relations['ren>mara'], undefined);
    assert.equal(rejected.length, 1);
});

test('"changed" and "pending" last one batch', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'set', path: 'moment.changed', value: 'Ren drew his sword' }, { op: 'set', path: 'moment.pending', value: 'Ren asked for the password' }] },
        { m: 3, ops: [{ op: 'set', path: 'moment.activity', value: 'standoff' }] },
    ]);
    assert.equal(ledger.moment.changed, '');
    assert.equal(ledger.moment.pending, '');
    assert.equal(ledger.moment.activity, 'standoff');
});

test('moment values expire when they are not stated again', () => {
    const batches = [
        opening(),
        {
            m: 2,
            ops: [
                { op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' },
                { op: 'place', a: 'mara', relation: 'beside', b: 'ren', distance: 'within reach' },
            ],
        },
        { m: 12, ops: [{ op: 'set', path: 'moment.chars.ren.posture', value: 'standing' }] },
    ];
    const kept = fold(batches, { ttl: 0 });
    assert.equal(kept.ledger.moment.chars.mara.posture, 'sitting');

    const expired = fold(batches, { ttl: 8 });
    assert.equal(expired.ledger.moment.chars.mara, undefined);
    assert.equal(expired.ledger.moment.positions.length, 0);
    assert.equal(expired.ledger.moment.chars.ren.posture, 'standing');
    assert.equal(expired.ledger.cast.mara.role, 'smuggler', 'the world layer does not expire');
});

test('pinned values survive extraction, before and after the pin', () => {
    const batches = [
        opening(),
        { m: 2, ops: [{ op: 'set', path: 'cast.mara.role', value: 'pirate queen' }] },
    ];
    const { ledger, rejected, notes } = fold(batches, { pins: { 'cast.mara.role': 'smuggler captain' } });
    assert.equal(ledger.cast.mara.role, 'smuggler captain');
    // The later `set` is refused outright; the role inside the opening `new` is skipped with a note.
    assert.deepEqual(rejected.map(entry => entry.reason), ['pinned by the user']);
    assert.ok(notes.some(note => /cast\.mara\.role: pinned by the user/.test(note.text)));
    assert.deepEqual(ledger.cast.mara.look, ['red hair'], 'the rest of the record is unaffected');
});

test('manual operations are applied after extraction and are not bound by pins', () => {
    const { ledger, rejected } = fold([
        opening(),
        {
            m: 2,
            ops: [{ op: 'set', path: 'cast.ren.role', value: 'captain of the guard' }],
            manual: [{ op: 'set', path: 'cast.ren.role', value: 'deserter' }],
        },
    ], { pins: { 'cast.ren.role': 'deserter' } });
    assert.equal(ledger.cast.ren.role, 'deserter');
    assert.equal(ledger.src['cast.ren.role'].by, 'manual');
    assert.equal(rejected.length, 1);
});

test('the ledger follows the chat: dropping a batch is a swipe or a delete', () => {
    const first = opening();
    const second = { m: 2, ops: [{ op: 'new', kind: 'item', id: 'key', fields: { name: 'brass key', holder: 'ren' } }] };
    const third = { m: 3, ops: [{ op: 'move', item: 'key', holder: 'mara' }, { op: 'set', path: 'cast.ren.status', value: 'unconscious' }] };
    const thirdAgain = { m: 3, ops: [{ op: 'add', path: 'outcomes', value: 'Ren refused to hand over the key' }] };

    assert.equal(fold([first, second, third]).ledger.items.key.holder, 'mara');

    const swiped = fold([first, second, thirdAgain]).ledger;
    assert.equal(swiped.items.key.holder, 'ren');
    assert.equal(swiped.cast.ren.status, undefined);
    assert.deepEqual(swiped.outcomes, ['Ren refused to hand over the key']);

    const deleted = fold([first, third]);
    assert.equal(deleted.ledger.items.key, undefined);
    assert.equal(deleted.rejected.length, 1, 'the move of an item that no longer exists is reported');
    assert.equal(deleted.ledger.cast.ren.status, 'unconscious');
});

test('lists do not grow without bound and ignore duplicates', () => {
    const ops = [];
    for (let i = 0; i < 80; i++) ops.push({ op: 'add', path: 'outcomes', value: `event ${i}` });
    ops.push({ op: 'add', path: 'outcomes', value: 'EVENT 79' });
    const { ledger } = fold([{ m: 1, ops }]);
    assert.equal(ledger.outcomes.length, 60);
    assert.equal(ledger.outcomes.at(-1), 'event 79');
});

test('applyBatch reports what it refused without throwing on malformed input', () => {
    const ledger = emptyLedger();
    const report = applyBatch(ledger, { m: 1, ops: [null, 'set', { op: 'set' }, { op: 'place' }, { op: 'new' }, { op: 'move' }, { op: 'scene' }, { op: 'advance' }, { op: 'set', path: 'cast..', value: {} }] });
    assert.equal(report.rejected.length, 9);
});

test('flatten lists every value with its path', () => {
    const { ledger } = fold([
        opening(),
        { m: 2, ops: [{ op: 'set', path: 'cast.mara.wearing.coat', value: 'on' }, { op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' }] },
    ]);
    const rows = flatten(ledger);
    const paths = rows.map(row => row.path);
    assert.ok(paths.includes('cast.mara.name'));
    assert.ok(paths.includes('cast.mara.wearing.coat'));
    assert.ok(paths.includes('moment.chars.mara.posture'));
    assert.ok(paths.includes('scene.present'));
    assert.equal(rows.find(row => row.path === 'cast.mara.look').kind, 'list');
    assert.equal(rows.find(row => row.path === 'scene.day').kind, 'number');
    assert.equal(rows.find(row => row.path === 'cast.mara.role').src.m, 1);
});
