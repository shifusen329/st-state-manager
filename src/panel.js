// The ledger panel: what is being injected, every value with its source, and the
// controls to correct, pin, rebuild and clear.
//
// Everything that comes from the chat or the model is written with textContent or as
// an input value, never as HTML.

import { DISTANCES, FACINGS, RELATIONS, describeSource, displayName, flatten, isVolatilePath } from './ledger.js';
import { describePosition, estimateTokens } from './render.js';

const ASKED_RELATIONS = RELATIONS.slice(0, 10);

function el(tag, { className, text, title, attrs } = {}, children = []) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    if (title) node.title = title;
    for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, value);
    for (const child of children) if (child) node.append(child);
    return node;
}

function button(label, onClick, title) {
    const node = el('div', { className: 'menu_button interactable', text: label, title, attrs: { tabindex: '0', role: 'button' } });
    node.addEventListener('click', onClick);
    return node;
}

function icon(classes, title, onClick) {
    const node = el('i', { className: `state-ledger-icon interactable fa-solid ${classes}`, title, attrs: { tabindex: '0', role: 'button' } });
    node.addEventListener('click', onClick);
    return node;
}

function select(options, { placeholder } = {}) {
    const node = el('select', { className: 'text_pole' });
    if (placeholder !== undefined) node.append(el('option', { text: placeholder, attrs: { value: '' } }));
    for (const option of options) {
        const [value, label] = Array.isArray(option) ? option : [option, option];
        node.append(el('option', { text: label, attrs: { value } }));
    }
    return node;
}

const listToText = value => value.join('; ');
const textToList = value => value.split(/[;\n]/).map(entry => entry.trim()).filter(Boolean);

/**
 * @typedef {object} PanelApi What the panel needs from the extension
 * @property {() => object} read Current state: { ledger, upTo, pending, near, far, rejected, notes, problems, pins, card, busy }
 * @property {(path: string, value: any) => Promise<void>} setValue Corrects one value
 * @property {(path: string) => Promise<void>} removeValue Removes one value
 * @property {(path: string, value: any, pinned: boolean) => Promise<void>} setPin Pins or unpins a value
 * @property {(position: object) => Promise<void>} place Sets the position of a pair
 * @property {(a: string, b: string) => Promise<void>} unplace Forgets the position of a pair
 * @property {() => Promise<void>} readNow Reads the messages that have not been read yet
 * @property {() => Promise<void>} readCard Reads the character card, replacing what was read from it before
 * @property {(onProgress: (done: number, total: number) => void) => Promise<void>} rebuild Reads the whole chat again
 * @property {() => void} stop Stops a rebuild
 * @property {() => Promise<void>} clear Removes the ledger of this chat
 * @property {(error: Error) => void} fail Shows an error
 */

/**
 * Builds the panel.
 * @param {PanelApi} api
 * @returns {{ element: HTMLElement, refresh: () => void }}
 */
export function createPanel(api) {
    const element = el('div', { className: 'state-ledger-panel' });

    const attempt = async action => {
        try {
            await action();
        } catch (error) {
            api.fail(error);
        }
        refresh();
    };

    function actionsRow(state) {
        const row = el('div', { className: 'state-ledger-actions' });
        if (state.busy) {
            row.append(button('Stop', () => api.stop(), 'Stop reading after the current turn'));
            return row;
        }
        row.append(...[
            button('Refresh', () => refresh()),
            button('Read new messages', () => attempt(() => api.readNow()), 'Read the messages that are not in the ledger yet. Uses the model.'),
            state.card === 'unavailable' ? null : button(
                state.card === 'none' ? 'Read character card' : 'Read character card again',
                () => attempt(() => api.readCard()),
                'Record what the character card establishes about the characters and the world. One model call. It replaces what was read from the card before, not what was read from the story.',
            ),
            button('Rebuild from whole chat', () => attempt(() => api.rebuild((done, total) => {
                status.textContent = `Reading turn ${done} of ${total}...`;
            })), 'Read every turn of this chat again, one model call per turn. Your own corrections are kept.'),
            button('Clear this chat', () => attempt(() => api.clear()), 'Remove the ledger of this chat, including your corrections and pins'),
        ].filter(Boolean));
        return row;
    }

    function valueInput(row, pinned) {
        const input = el('input', { className: 'text_pole', attrs: { type: row.kind === 'number' ? 'number' : 'text' } });
        input.value = row.kind === 'list' ? listToText(row.value) : String(row.value);
        if (row.kind === 'list') input.title = 'Separate entries with a semicolon';
        input.addEventListener('change', () => attempt(async () => {
            const raw = input.value.trim();
            const value = row.kind === 'list' ? textToList(raw) : (row.kind === 'number' ? Number(raw) : raw);
            if (row.kind === 'number' && (raw === '' || !Number.isFinite(value))) throw new Error('That needs to be a number.');
            await api.setValue(row.path, value);
        }));
        if (pinned) input.title = `${input.title ? `${input.title}. ` : ''}Pinned: reading the chat will not change this.`;
        return input;
    }

    function valuesTable(state) {
        const table = el('table', { className: 'state-ledger-table' });
        const body = el('tbody');
        table.append(body);
        let section = '';

        // A ledger that has read nothing still counts the days; that alone is not worth a table.
        const rows = flatten(state.ledger);
        const nothingRead = rows.every(row => row.path === 'scene.day');

        for (const row of nothingRead ? [] : rows) {
            if (row.section !== section) {
                section = row.section;
                body.append(el('tr', { className: 'state-ledger-section' }, [el('th', { text: section, attrs: { colspan: '4' } })]));
            }
            const pinned = Object.hasOwn(state.pins, row.path);
            const tools = el('td', { className: 'state-ledger-tools' });
            if (!isVolatilePath(row.path)) {
                tools.append(icon(`fa-thumbtack${pinned ? ' state-ledger-on' : ''}`, pinned ? 'Pinned. Click to let reading the chat change this again.' : 'Pin: keep this value whatever the chat says later.',
                    () => attempt(() => api.setPin(row.path, row.value, !pinned))));
            }
            tools.append(icon('fa-trash-can', 'Remove this value', () => attempt(() => api.removeValue(row.path))));

            body.append(el('tr', {}, [
                el('td', { className: 'state-ledger-path', text: row.path }),
                el('td', {}, [valueInput(row, pinned)]),
                el('td', { className: 'state-ledger-from', text: describeSource(row.src) }),
                tools,
            ]));
        }

        if (!body.children.length) body.append(el('tr', {}, [el('td', { text: 'Nothing recorded yet. Send a message, or use "Read new messages".' })]));
        return table;
    }

    function addForm() {
        const path = el('input', { className: 'text_pole', attrs: { type: 'text', placeholder: 'cast.mara.role' } });
        const value = el('input', { className: 'text_pole', attrs: { type: 'text', placeholder: 'Value. For a list, separate entries with a semicolon.' } });
        const add = button('Add', () => attempt(async () => {
            if (!path.value.trim()) throw new Error('Give a path, for example cast.mara.role');
            await api.setValue(path.value.trim(), value.value.trim());
        }));
        return el('div', { className: 'state-ledger-add' }, [path, value, add]);
    }

    function positionsBlock(state) {
        const { ledger } = state;
        const block = el('div');
        const table = el('table', { className: 'state-ledger-table' });
        const body = el('tbody');
        table.append(body);

        for (const record of ledger.moment.positions) {
            body.append(el('tr', {}, [
                el('td', { text: describePosition(ledger, record) }),
                el('td', { className: 'state-ledger-from', text: `message ${record.m}` }),
                el('td', { className: 'state-ledger-tools' }, [
                    icon('fa-trash-can', 'Forget this position', () => attempt(() => api.unplace(record.a, record.b))),
                ]),
            ]));
        }
        if (!ledger.moment.positions.length) body.append(el('tr', {}, [el('td', { text: 'No positions recorded.' })]));
        block.append(table);

        const present = ledger.scene.present.map(id => [id, displayName(ledger, 'cast', id)]);
        if (present.length >= 2) {
            const a = select(present);
            const relation = select(ASKED_RELATIONS, { placeholder: '(relation)' });
            const b = select(present);
            b.selectedIndex = 1;
            const facing = select(FACINGS, { placeholder: '(facing)' });
            const distance = select(DISTANCES, { placeholder: '(distance)' });
            const set = button('Set position', () => attempt(() => api.place({
                a: a.value, relation: relation.value, b: b.value, facing: facing.value, distance: distance.value,
            })));
            block.append(el('div', { className: 'state-ledger-place' }, [a, relation, b, facing, distance, set]));
        }
        return block;
    }

    function problemsBlock(state) {
        const entries = [
            ...state.problems.map(text => text),
            ...state.rejected.slice(-30).map(entry => `Message ${entry.m}: refused ${JSON.stringify(entry.op)} (${entry.reason})`),
            ...state.notes.slice(-30).map(entry => `Message ${entry.m}: ${entry.text}`),
        ];
        if (!entries.length) return null;
        const details = el('details', { className: 'state-ledger-problems' }, [
            el('summary', { text: `Reading notes (${entries.length})` }),
        ]);
        const list = el('ul');
        for (const entry of entries) list.append(el('li', { text: entry }));
        details.append(list);
        return details;
    }

    const status = el('div', { className: 'state-ledger-status' });

    function refresh() {
        let state;
        try {
            state = api.read();
        } catch (error) {
            element.replaceChildren(el('div', { text: `The ledger could not be shown: ${error.message}` }));
            return;
        }

        if (state.upTo < 0) {
            status.textContent = 'This chat has no messages yet.';
        } else if (state.busy) {
            status.textContent = 'Reading the chat...';
        } else {
            status.textContent = `Read up to message ${state.upTo}.${state.pending ? ` ${state.pending} stretch(es) not read yet.` : ''}`;
        }
        const card = {
            read: ' Character card: read.',
            changed: ' Character card: changed since it was read.',
            none: ' Character card: not read.',
        }[state.card];
        if (card && !state.busy) status.textContent += card;

        // The DOM writes a null child as the text "null", so absent blocks are filtered out.
        element.replaceChildren(...[
            el('h3', { text: 'State Ledger' }),
            status,
            actionsRow(state),
            el('h4', { text: `Current state, as it goes into the prompt (about ${estimateTokens(state.near)} tokens)` }),
            el('pre', { className: 'state-ledger-block', text: state.near || '(empty)' }),
            el('h4', { text: `Story record, as it goes into the prompt (about ${estimateTokens(state.far)} tokens)` }),
            el('pre', { className: 'state-ledger-block', text: state.far || '(empty)' }),
            el('h4', { text: 'Positions' }),
            positionsBlock(state),
            el('h4', { text: 'All values' }),
            valuesTable(state),
            el('h4', { text: 'Add or correct a value' }),
            addForm(),
            problemsBlock(state),
        ].filter(Boolean));
    }

    refresh();
    return { element, refresh };
}
