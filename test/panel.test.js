// Runs the panel against a small stand-in for the DOM. It checks that the panel builds
// from a real ledger and that its controls reach the right calls. It does not check
// how the panel looks or behaves in a browser.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold } from '../src/ledger.js';
import { renderFar, renderNear } from '../src/render.js';

class FakeNode {
    constructor(tag) {
        this.tag = tag;
        this.children = [];
        this.attrs = {};
        this.listeners = {};
        this.className = '';
        this.textContent = '';
        this.title = '';
        this.selectedIndex = 0;
        this._value = '';
    }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    addEventListener(type, handler) { this.listeners[type] = handler; }
    // Like the DOM, anything that is not a node is written as text, null included.
    append(...nodes) { this.children.push(...nodes.map(node => (node instanceof FakeNode ? node : String(node)))); }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
    get value() { return this.tag === 'select' ? (this.children[this.selectedIndex]?.attrs.value ?? '') : this._value; }
    set value(value) { this._value = String(value); }
    /** All descendants, depth first. */
    all() { return this.children.flatMap(child => (child instanceof FakeNode ? [child, ...child.all()] : [])); }
    text() { return [this.textContent, ...this.children.map(child => (child instanceof FakeNode ? child.text() : child))].join(' '); }
}

globalThis.document = { createElement: tag => new FakeNode(tag) };
const { createPanel } = await import('../src/panel.js');

function ledgerOf() {
    return fold([{
        m: 1,
        ops: [
            { op: 'new', kind: 'cast', id: 'mara', fields: { name: 'Mara', role: 'smuggler', look: ['red hair', 'scar on chin'] } },
            { op: 'new', kind: 'cast', id: 'ren', fields: { name: 'Ren' } },
            { op: 'scene', place: 'Cellar', present: ['mara', 'ren'] },
            { op: 'set', path: 'moment.chars.mara.posture', value: 'sitting' },
            { op: 'place', a: 'ren', relation: 'behind', b: 'mara', distance: 'touching' },
            { op: 'set', path: 'cast.nobody.role', value: 'x' },
        ],
    }]);
}

function setup(overrides = {}) {
    const calls = [];
    const { ledger, rejected, notes } = ledgerOf();
    const state = {
        ledger, rejected, notes, upTo: 1, pending: 0, problems: [], pins: { 'cast.mara.role': 'smuggler' }, card: 'unavailable', busy: false,
        near: renderNear(ledger), far: renderFar(ledger), ...overrides,
    };
    const record = name => async (...args) => { calls.push([name, ...args]); };
    const api = {
        read: () => state,
        setValue: record('setValue'), removeValue: record('removeValue'), setPin: record('setPin'), place: record('place'), unplace: record('unplace'),
        readNow: record('readNow'), readCard: record('readCard'), rebuild: record('rebuild'), clear: record('clear'),
        stop: () => calls.push(['stop']),
        fail: error => calls.push(['fail', error.message]),
    };
    const panel = createPanel(api);
    return { panel, calls, state };
}

const rowFor = (panel, path) => panel.element.all().find(node => node.tag === 'tr' && node.children[0]?.textContent === path);
const buttonNamed = (panel, label) => panel.element.all().find(node => node.className.includes('menu_button') && node.textContent === label);

test('the panel shows the injected blocks, the positions and every value', () => {
    const { panel } = setup();
    const text = panel.element.text();
    assert.doesNotMatch(text, /\bnull\b|undefined/);
    assert.match(text, /Read up to message 1\./);
    assert.match(text, /\[Current state\. This overrides earlier messages\.\]/);
    assert.match(text, /\[Story record\]/);
    assert.match(text, /Ren is behind Mara\. They are touching\./);
    assert.match(text, /Reading notes \(1\)/);
    assert.match(text, /refused .*cast\.nobody\.role/);

    const role = rowFor(panel, 'cast.mara.role');
    assert.equal(role.children[1].children[0].value, 'smuggler');
    assert.equal(role.children[2].textContent, 'read at message 1');
    assert.equal(rowFor(panel, 'cast.mara.look').children[1].children[0].value, 'red hair; scar on chin');
    assert.equal(rowFor(panel, 'scene.day').children[1].children[0].attrs.type, 'number');
});

test('editing a value sends the right type', async () => {
    const { panel, calls } = setup();

    const look = rowFor(panel, 'cast.mara.look').children[1].children[0];
    look.value = 'red hair; eyepatch';
    await look.listeners.change();
    assert.deepEqual(calls.pop(), ['setValue', 'cast.mara.look', ['red hair', 'eyepatch']]);

    const day = rowFor(panel, 'scene.day').children[1].children[0];
    day.value = '3';
    await day.listeners.change();
    assert.deepEqual(calls.pop(), ['setValue', 'scene.day', 3]);

    day.value = '';
    await day.listeners.change();
    assert.deepEqual(calls.pop(), ['fail', 'That needs to be a number.']);
});

test('pin and remove act on the row they belong to; poses cannot be pinned', async () => {
    const { panel, calls } = setup();

    const roleTools = rowFor(panel, 'cast.mara.role').children[3].children;
    assert.equal(roleTools.length, 2);
    assert.match(roleTools[0].className, /fa-thumbtack state-ledger-on/, 'a pinned value shows as pinned');
    await roleTools[0].listeners.click();
    assert.deepEqual(calls.pop(), ['setPin', 'cast.mara.role', 'smuggler', false]);
    await roleTools[1].listeners.click();
    assert.deepEqual(calls.pop(), ['removeValue', 'cast.mara.role']);

    const nameTools = rowFor(panel, 'cast.ren.name').children[3].children;
    assert.doesNotMatch(nameTools[0].className, /state-ledger-on/);
    await nameTools[0].listeners.click();
    assert.deepEqual(calls.pop(), ['setPin', 'cast.ren.name', 'Ren', true]);

    const poseTools = rowFor(panel, 'moment.chars.mara.posture').children[3].children;
    assert.equal(poseTools.length, 1, 'only remove');
    assert.match(poseTools[0].className, /fa-trash-can/);
});

test('positions can be set and forgotten', async () => {
    const { panel, calls } = setup();
    const form = panel.element.all().find(node => node.className === 'state-ledger-place');
    const [a, relation, b, facing, distance, set] = form.children;
    assert.equal(a.value, 'mara');
    assert.equal(b.value, 'ren', 'the second character is preselected');
    relation.selectedIndex = 2;
    distance.selectedIndex = 1;
    await set.listeners.click();
    assert.deepEqual(calls.pop(), ['place', { a: 'mara', relation: 'behind', b: 'ren', facing: '', distance: 'touching' }]);
    assert.equal(facing.value, '');

    const trash = panel.element.all().find(node => node.title === 'Forget this position');
    await trash.listeners.click();
    assert.deepEqual(calls.pop(), ['unplace', 'ren', 'mara']);
});

test('the add form needs a path', async () => {
    const { panel, calls } = setup();
    const form = panel.element.all().find(node => node.className === 'state-ledger-add');
    const [path, value, add] = form.children;
    await add.listeners.click();
    assert.match(calls.pop()[1], /Give a path/);
    path.value = ' cast.ivo.name ';
    value.value = 'Ivo';
    await add.listeners.click();
    assert.deepEqual(calls.pop(), ['setValue', 'cast.ivo.name', 'Ivo']);
});

test('the action buttons call through, and a busy panel offers only Stop', async () => {
    const { panel, calls } = setup();
    await buttonNamed(panel, 'Read new messages').listeners.click();
    assert.deepEqual(calls.pop(), ['readNow']);
    await buttonNamed(panel, 'Rebuild from whole chat').listeners.click();
    assert.equal(calls.pop()[0], 'rebuild');
    await buttonNamed(panel, 'Clear this chat').listeners.click();
    assert.deepEqual(calls.pop(), ['clear']);

    const busy = setup({ busy: true });
    assert.equal(buttonNamed(busy.panel, 'Rebuild from whole chat'), undefined);
    buttonNamed(busy.panel, 'Stop').listeners.click();
    assert.deepEqual(busy.calls.pop(), ['stop']);
    assert.match(busy.panel.element.text(), /Reading the chat\.\.\./);
});

test('an empty chat and a failing read are shown in words', () => {
    const { ledger } = fold([]);
    const empty = setup({ ledger, upTo: -1, near: '', far: '', rejected: [], notes: [], pins: {} });
    const text = empty.panel.element.text();
    assert.match(text, /This chat has no messages yet\./);
    assert.match(text, /Nothing recorded yet\./);
    assert.match(text, /No positions recorded\./);
    assert.doesNotMatch(text, /Reading notes/);

    const broken = createPanel({ read: () => { throw new Error('chat not loaded'); } });
    assert.match(broken.element.text(), /could not be shown: chat not loaded/);
});

test('the panel says whether the character card was read and offers to read it', async () => {
    const none = setup({ card: 'none' });
    assert.match(none.panel.element.text(), /Read up to message 1\. Character card: not read\./);
    await buttonNamed(none.panel, 'Read character card').listeners.click();
    assert.deepEqual(none.calls.pop(), ['readCard']);

    const read = setup({ card: 'read' });
    assert.match(read.panel.element.text(), /Character card: read\./);
    assert.ok(buttonNamed(read.panel, 'Read character card again'));
    assert.equal(buttonNamed(read.panel, 'Read character card'), undefined);

    const changed = setup({ card: 'changed' });
    assert.match(changed.panel.element.text(), /Character card: changed since it was read\./);
    await buttonNamed(changed.panel, 'Read character card again').listeners.click();
    assert.deepEqual(changed.calls.pop(), ['readCard']);

    const unavailable = setup({ card: 'unavailable' });
    assert.doesNotMatch(unavailable.panel.element.text(), /Character card/);
    assert.doesNotMatch(unavailable.panel.element.text(), /\bnull\b/);
    assert.ok(buttonNamed(unavailable.panel, 'Read new messages'), 'the other buttons are still there');
});

test('values that came from the card say so', () => {
    const { ledger } = fold([{ m: -1, by: 'card', ops: [{ op: 'new', kind: 'cast', id: 'ren', fields: { name: 'Ren', role: 'harbour guard' } }] }]);
    const fromCard = setup({ ledger, rejected: [], notes: [], pins: {} });
    assert.equal(rowFor(fromCard.panel, 'cast.ren.role').children[2].textContent, 'from the character card');
});
