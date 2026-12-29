// Exercises index.js against a stand-in for SillyTavern's context.
//
// The stand-in has the members index.js uses, with the names and argument orders read
// from SillyTavern 1.20.1 (public/scripts/st-context.js, script.js, extensions.js).
// It is not SillyTavern: the settings drawer and the panel need a browser and are not
// covered here.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const KEY = 'state_ledger';

/** What the stand-in model answers, by the index of the last message it was shown. */
let script = {};
let modelCalls = [];
let modelFails = false;
let prompts = {};
let commands = {};
let handlers = {};
let confirmAnswer = 1;
let saves = { chat: 0, metadata: 0, settings: 0 };
let toasts = [];
let context;
/** What the stand-in model answers when it is given a character card. */
let cardAnswer = {};
/** Connection profiles of the stand-in, by id, in the shapes SillyTavern 1.20.1 stores them. */
let profiles = {};
const API_MAP = {
    custom: { selected: 'openai', source: 'custom' },
    openrouter: { selected: 'openai', source: 'openrouter' },
    llamacpp: { selected: 'textgenerationwebui', type: 'llamacpp' },
};

function newContext(chat) {
    return {
        chat,
        chatMetadata: {},
        extensionSettings: {},
        name1: 'Mara',
        getCurrentChatId: () => 'cellar-chat',
        eventSource: { on: (type, handler) => { handlers[type] = handler; } },
        eventTypes: { CHAT_CHANGED: 'chat_id_changed' },
        setExtensionPrompt: (key, value, position, depth, scan, role) => { prompts[key] = { value, position, depth, scan, role }; },
        generateRaw: async ({ prompt, systemPrompt, jsonSchema, responseLength }) => {
            if (modelFails) throw new Error('no connection');
            if (jsonSchema?.name === 'card_record') {
                modelCalls.push({ card: true, prompt, schema: jsonSchema.name });
                return JSON.stringify(cardAnswer);
            }
            const shown = [...prompt.split('NEWEST MESSAGES')[1].matchAll(/\[#(\d+) /g)].map(match => Number(match[1]));
            const slow = systemPrompt.includes('long-term record');
            modelCalls.push({ slow, shown, schema: jsonSchema?.name, responseLength, prompt });
            return JSON.stringify(slow ? {} : (script[shown.at(-1)] ?? {}));
        },
        ConnectionManagerRequestService: {
            sendRequest: async (profileId, messages, maxTokens, custom, overridePayload) => {
                modelCalls.push({ profileId, shown: [], roles: messages.map(message => message.role), overridePayload });
                return { content: '{}' };
            },
            getProfile: id => {
                if (!profiles[id]) throw new Error(`Profile not found (ID: ${id})`);
                return profiles[id];
            },
            validateProfile: profile => API_MAP[profile.api],
            handleDropdown: () => {},
        },
        chatCompletionSettings: { custom_include_body: '' },
        saveSettingsDebounced: () => { saves.settings++; },
        saveChat: async () => { saves.chat++; },
        saveMetadata: async () => { saves.metadata++; },
        saveMetadataDebounced: () => { saves.metadata++; },
        callGenericPopup: async () => confirmAnswer,
        POPUP_TYPE: { TEXT: 1, CONFIRM: 2 },
        POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0 },
        renderExtensionTemplateAsync: async () => '',
        SlashCommandParser: { addCommandObject: command => { commands[command.name] = command; } },
        SlashCommand: { fromProps: props => props },
        SlashCommandArgument: { fromProps: props => props },
        SlashCommandNamedArgument: { fromProps: props => props },
        ARGUMENT_TYPE: { STRING: 'string' },
        actions: { register: (id, definition) => { commands[`action:${id}`] = definition; } },
    };
}

const user = (mes, date) => ({ name: 'Mara', is_user: true, is_system: false, mes, send_date: date, extra: {} });
const story = (mes, date) => ({ name: 'Narrator', is_user: false, is_system: false, mes, send_date: date, extra: {} });

/** The prompt sees shallow copies of the messages, with `extra` shared, and none of the hidden ones. */
const promptView = (chat, { dropLast = false } = {}) => chat.filter(message => !message.is_system).slice(0, dropLast ? -1 : undefined).map(message => ({ ...message }));

const SETUP = {
    new_characters: [{ id: 'mara', name: 'Mara' }, { id: 'ren', name: 'Ren', role: 'guard' }],
    scene: { place: 'Cellar' },
    arrived: ['mara', 'ren'],
    characters: [{ id: 'mara', posture: 'sitting', at: 'on a crate' }],
    positions: [{ a: 'mara', relation: 'across from', b: 'ren', distance: 'a few steps' }],
};

// JSON is valid YAML, so the stand-in parser reads the JSON the tests give it.
globalThis.SillyTavern = { getContext: () => context, libs: { yaml: { parse: text => JSON.parse(text) } } };
globalThis.toastr = { warning: (...args) => toasts.push(['warning', ...args]), error: (...args) => toasts.push(['error', ...args]), info: () => {} };
// The settings drawer needs a browser. Reporting it as already present skips building it.
globalThis.document = { getElementById: () => ({}) };

const extension = await import('../index.js');

beforeEach(async () => {
    script = { 1: SETUP };
    modelCalls = [];
    modelFails = false;
    prompts = {};
    confirmAnswer = 1;
    saves = { chat: 0, metadata: 0, settings: 0 };
    toasts = [];
    profiles = { abc: { id: 'abc', api: 'custom' } };
    cardAnswer = {};
    context = newContext([
        story('Ren stands at the foot of the cellar stairs.', 't0'),
        user('I sit down on a crate, across from him.', 't1'),
    ]);
    await extension.onActivate();
});

const intercept = (promptChat, type = 'normal') => globalThis.stateLedgerIntercept(promptChat, 4096, () => {}, type);

test('activation registers the interceptor, the commands and the wand entry once', async () => {
    assert.equal(typeof globalThis.stateLedgerIntercept, 'function');
    assert.deepEqual(Object.keys(commands).sort(), ['action:state-ledger:open', 'ledger', 'ledger-card', 'ledger-rebuild', 'ledger-set', 'ledger-show']);
    assert.equal(commands['action:state-ledger:open'].place, 'wand');
    assert.equal(typeof handlers.chat_id_changed, 'function');
    const before = commands.ledger;
    await extension.onActivate();
    assert.equal(commands.ledger, before, 'a second activation does nothing');
});

test('a normal turn reads the new messages and injects both blocks', async () => {
    await intercept(promptView(context.chat));

    assert.deepEqual(modelCalls.map(call => [call.slow, call.shown, call.schema]), [[false, [0, 1], 'state_update'], [true, [0, 1], 'record_update']]);
    assert.equal(modelCalls[0].responseLength, 1200);
    assert.equal(await commands['ledger-show'].callback({ part: 'card' }), 'unavailable', 'this chat has no character card');

    const near = prompts.state_ledger_near;
    assert.equal(near.position, 1, 'in-chat position');
    assert.equal(near.depth, 1);
    assert.equal(near.role, 0, 'system role');
    assert.match(near.value, /^\[Current state\. This overrides earlier messages\.\]/);
    assert.match(near.value, /^Mara: Sitting, on a crate\.$/m);
    assert.match(near.value, /^Position: Mara is across from Ren\. They are a few steps apart, not touching\.$/m);

    const far = prompts.state_ledger_far;
    assert.equal(far.depth, 4);
    assert.match(far.value, /^Ren: Guard\.$/m);

    assert.ok(context.chat[1].extra[KEY].sig, 'the operations are stored on the user message');
    assert.equal(toasts.length, 0);
});

test('a swipe leaves out the reply being replaced and costs no model call', async () => {
    await intercept(promptView(context.chat));
    context.chat.push(story('Ren draws his sword.', 't2'));
    modelCalls = [];
    prompts = {};

    await intercept(promptView(context.chat, { dropLast: true }), 'swipe');
    assert.equal(modelCalls.length, 0);
    assert.match(prompts.state_ledger_near.value, /Mara: Sitting, on a crate\./);
    assert.equal(context.chat[2].extra[KEY], undefined, 'the reply that is being replaced was not read');
});

test('the next turn reads the reply and the new user message together', async () => {
    await intercept(promptView(context.chat));
    context.chat.push(story('Ren draws his sword.', 't2'), user('I stand and back to the wall.', 't3'));
    script[3] = {
        changed: 'Mara stood and backed to the wall.',
        characters: [{ id: 'mara', posture: 'standing', at: 'against the wall' }],
        items: [{ id: 'sword', name: 'sword', holder: 'ren', state: 'drawn' }],
    };
    modelCalls = [];

    await intercept(promptView(context.chat));
    assert.deepEqual(modelCalls.map(call => call.shown), [[2, 3]]);
    const near = prompts.state_ledger_near.value;
    assert.match(near, /^Just changed: Mara stood and backed to the wall\.$/m);
    assert.match(near, /^Mara: Standing, against the wall\.$/m);
    assert.match(near, /^Ren: Has: sword \(drawn\)\.$/m);
    assert.match(near, /^Position: Mara and Ren: position not established\.$/m, 'she moved and it was not restated');
});

test('notices are skipped when matching the prompt to the chat', async () => {
    context.chat.splice(1, 0, { name: 'SillyTavern System', is_system: true, mes: 'Chat branch created.', extra: {} });
    script = { 2: SETUP };
    await intercept(promptView(context.chat));
    assert.deepEqual(modelCalls[0].shown, [0, 2]);
    assert.ok(context.chat[2].extra[KEY].sig);
});

test('story messages hidden from the prompt are still read into the ledger', async () => {
    // The first two messages were hidden to save context; the prompt no longer contains them.
    context.chat[0].is_system = true;
    context.chat[1].is_system = true;
    context.chat.push(story('Ren draws his sword.', 't2'), user('I stay where I am.', 't3'));
    script = { 3: SETUP };

    await intercept(promptView(context.chat));
    assert.deepEqual(modelCalls[0].shown, [0, 1, 2, 3], 'hidden messages are part of what is read');
    assert.match(prompts.state_ledger_near.value, /Mara: Sitting, on a crate\./);
});

test('background generations and a switched-off extension call no model', async () => {
    await intercept(promptView(context.chat), 'quiet');
    assert.equal(modelCalls.length, 0);
    assert.deepEqual(prompts, {}, 'a quiet generation leaves the prompts alone');

    context.extensionSettings[KEY].enabled = false;
    await intercept(promptView(context.chat));
    assert.equal(modelCalls.length, 0);
    assert.equal(prompts.state_ledger_near.value, '', 'switched off, the blocks are emptied');
    assert.equal(prompts.state_ledger_far.value, '');
});

test('continuing a reply injects the stored state without reading', async () => {
    await intercept(promptView(context.chat));
    context.chat.push(story('Ren draws his', 't2'));
    modelCalls = [];
    await intercept(promptView(context.chat), 'continue');
    assert.equal(modelCalls.length, 0);
    assert.match(prompts.state_ledger_near.value, /Mara: Sitting/);
});

test('a model failure never stops the generation and is reported once', async () => {
    modelFails = true;
    await assert.doesNotReject(intercept(promptView(context.chat)));
    assert.equal(context.chat[1].extra[KEY], undefined, 'nothing is stored, so the turn is read again next time');
    assert.equal(prompts.state_ledger_near.value, '');
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0][0], 'warning');

    modelFails = false;
    await intercept(promptView(context.chat), 'regenerate');
    assert.match(prompts.state_ledger_near.value, /Mara: Sitting/);
});

test('a broken context cannot make the interceptor throw', async () => {
    context.setExtensionPrompt = () => { throw new Error('boom'); };
    await assert.doesNotReject(intercept(promptView(context.chat)));
    await assert.doesNotReject(intercept([], 'normal'));
});

test('a connection profile is used when one is chosen', async () => {
    context.extensionSettings[KEY] = { source: 'profile', profileId: 'abc' };
    await intercept(promptView(context.chat));
    assert.deepEqual(modelCalls[0], { profileId: 'abc', shown: [], roles: ['system', 'user'], overridePayload: {} });
});

const NO_THINKING = { chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'off' } };
const useProfile = (id, extra = {}) => { context.extensionSettings[KEY] = { source: 'profile', profileId: id, noThinking: true, ...extra }; };

test('thinking is switched off on a Custom profile, keeping the profile\'s own parameters', async () => {
    profiles.abc = { id: 'abc', api: 'custom', 'custom-connection': { version: 1, settings: { custom_include_body: '{"top_k": 40, "chat_template_kwargs": {"add_bos": true}}' } } };
    useProfile('abc');
    await intercept(promptView(context.chat));

    const override = modelCalls[0].overridePayload;
    assert.deepEqual(Object.keys(override), ['custom_include_body']);
    // A list of mappings, merged in order on the server: the profile's first, the ledger's last.
    assert.deepEqual(JSON.parse(override.custom_include_body), [{ top_k: 40, chat_template_kwargs: { add_bos: true } }, NO_THINKING]);
    assert.equal(modelCalls.length, 2, 'both the fast and the slow request carry it');
    assert.deepEqual(modelCalls[1].overridePayload, override);
});

test('a Custom profile without parameters of its own sends just the two fields', async () => {
    useProfile('abc');
    await intercept(promptView(context.chat));
    assert.deepEqual(JSON.parse(modelCalls[0].overridePayload.custom_include_body), [NO_THINKING]);

    // An older profile has no connection of its own; the current settings stand in for it.
    modelCalls = [];
    context.chat[1].extra = {};
    context.chatCompletionSettings.custom_include_body = '{"seed": 7}';
    await intercept(promptView(context.chat));
    assert.deepEqual(JSON.parse(modelCalls[0].overridePayload.custom_include_body), [{ seed: 7 }, NO_THINKING]);
});

test('other Chat Completion sources get it through their additional parameters', async () => {
    profiles.router = { id: 'router', api: 'openrouter', 'additional-parameters': '{"include_body": "{\\"seed\\": 7}", "exclude_body": "top_k"}' };
    useProfile('router');
    await intercept(promptView(context.chat));

    const { additional_parameters: parameters, ...rest } = modelCalls[0].overridePayload;
    assert.deepEqual(rest, {});
    assert.equal(parameters.exclude_body, 'top_k', 'what the profile removes is still removed');
    assert.deepEqual(JSON.parse(parameters.include_body), [{ seed: 7 }, NO_THINKING]);
});

test('a Text Completion profile is sent nothing extra, and the switch defaults to off', async () => {
    profiles.local = { id: 'local', api: 'llamacpp' };
    useProfile('local');
    await intercept(promptView(context.chat));
    assert.deepEqual(modelCalls[0].overridePayload, {});

    modelCalls = [];
    context.chat[1].extra = {};
    context.extensionSettings[KEY] = { source: 'profile', profileId: 'abc' };
    await intercept(promptView(context.chat));
    assert.equal(context.extensionSettings[KEY].noThinking, false);
    assert.deepEqual(modelCalls[0].overridePayload, {});
});

test('parameters of the profile that cannot be read do not stop the request', async () => {
    profiles.abc = { id: 'abc', api: 'custom', 'custom-connection': { version: 1, settings: { custom_include_body: 'top_k: [unclosed' } } };
    useProfile('abc');
    const warn = console.warn;
    console.warn = () => {};
    try {
        await intercept(promptView(context.chat));
    } finally {
        console.warn = warn;
    }
    assert.deepEqual(JSON.parse(modelCalls[0].overridePayload.custom_include_body), [NO_THINKING]);
    assert.match(prompts.state_ledger_near.value, /^$/, 'the stand-in answered with an empty form');
    assert.equal(toasts.length, 0);
});

test('the current chat model cannot carry the fields, so nothing changes there', async () => {
    context.extensionSettings[KEY] = { source: 'main', noThinking: true };
    await intercept(promptView(context.chat));
    assert.equal(modelCalls[0].schema, 'state_update');
    assert.equal(modelCalls[0].overridePayload, undefined, 'the request went through generateRaw');
});

test('settings gain new keys without losing saved ones', async () => {
    context.extensionSettings[KEY] = { nearDepth: 3, ttl: 'soon' };
    await intercept(promptView(context.chat));
    const settings = context.extensionSettings[KEY];
    assert.equal(settings.nearDepth, 3);
    assert.equal(settings.ttl, 8, 'a value of the wrong type falls back to the default');
    assert.equal(settings.enabled, true);
    assert.equal(prompts.state_ledger_near.depth, 3);
});

test('/ledger-show returns what is stored', async () => {
    await intercept(promptView(context.chat));
    assert.match(await commands['ledger-show'].callback({}), /^\[Current state/);
    assert.match(await commands['ledger-show'].callback({ part: 'far' }), /^\[Story record\]/);
    assert.equal(JSON.parse(await commands['ledger-show'].callback({ part: 'json' })).cast.ren.role, 'guard');
});

test('/ledger-set corrects a value, pins what rarely changes and survives the next reading', async () => {
    await intercept(promptView(context.chat));

    await commands['ledger-set'].callback({ path: 'cast.ren.role' }, 'deserter');
    assert.deepEqual(context.chatMetadata[KEY].pins, { 'cast.ren.role': 'deserter' });
    assert.ok(saves.chat >= 1 && saves.metadata >= 1);

    await commands['ledger-set'].callback({ path: 'moment.chars.ren.posture' }, 'kneeling');
    assert.equal(Object.keys(context.chatMetadata[KEY].pins).length, 1, 'a pose is corrected but not pinned');

    await commands['ledger-set'].callback({ path: 'cast.ren.look' }, 'broken nose; grey cloak');
    assert.deepEqual(context.chatMetadata[KEY].pins['cast.ren.look'], ['broken nose', 'grey cloak']);

    context.chat.push(story('Ren nods.', 't2'), user('I wait.', 't3'));
    script[3] = { new_characters: [{ id: 'ren', name: 'Ren', role: 'captain of the guard' }], characters: [{ id: 'ren', posture: 'standing' }] };
    await intercept(promptView(context.chat));

    const ledger = JSON.parse(await commands['ledger-show'].callback({ part: 'json' }));
    assert.equal(ledger.cast.ren.role, 'deserter', 'the pinned value held');
    assert.equal(ledger.moment.chars.ren.posture, 'standing', 'the unpinned pose followed the story');
});

test('/ledger-set creates a record that does not exist and refuses nonsense', async () => {
    await intercept(promptView(context.chat));
    await commands['ledger-set'].callback({ path: 'cast.ivo.name' }, 'Ivo');
    assert.equal(JSON.parse(await commands['ledger-show'].callback({ part: 'json' })).cast.ivo.name, 'Ivo');

    await assert.rejects(commands['ledger-set'].callback({ path: 'weather.today' }, 'rain'), /unknown section/);
    await assert.rejects(commands['ledger-set'].callback({ path: 'scene.day' }, 'soon'), /number/);
    await assert.rejects(commands['ledger-set'].callback({}, 'x'), /Give a path/);
});

test('/ledger-rebuild reads every turn again, keeps corrections and asks first', async () => {
    context.chat.push(story('Ren draws his sword.', 't2'), user('I stand up.', 't3'));
    script[3] = { characters: [{ id: 'mara', posture: 'standing' }] };
    await intercept(promptView(context.chat));
    await commands['ledger-set'].callback({ path: 'cast.ren.role' }, 'deserter');
    modelCalls = [];

    confirmAnswer = 0;
    await commands['ledger-rebuild'].callback();
    assert.equal(modelCalls.length, 0, 'declined: nothing is read');

    confirmAnswer = 1;
    await commands['ledger-rebuild'].callback();
    assert.deepEqual(modelCalls.filter(call => !call.slow).map(call => call.shown), [[0, 1], [2, 3]], 'one reading per turn');

    const ledger = JSON.parse(await commands['ledger-show'].callback({ part: 'json' }));
    assert.equal(ledger.moment.chars.mara.posture, 'standing');
    assert.equal(ledger.cast.ren.role, 'deserter');
    assert.equal(context.chat[3].extra[KEY].manual.length, 1, 'the correction is still on its message');
});

test('switching chats empties the injected blocks', async () => {
    await intercept(promptView(context.chat));
    assert.notEqual(prompts.state_ledger_near.value, '');
    handlers.chat_id_changed();
    assert.equal(prompts.state_ledger_near.value, '');
    assert.equal(prompts.state_ledger_far.value, '');
});

test('"Clean extension data" removes the settings and what the open chat stored', async () => {
    await intercept(promptView(context.chat));
    await commands['ledger-set'].callback({ path: 'cast.ren.role' }, 'deserter');

    await extension.onClean();
    assert.equal(context.extensionSettings[KEY], undefined);
    assert.equal(context.chatMetadata[KEY], undefined);
    assert.ok(context.chat.every(message => !Object.hasOwn(message.extra, KEY)));
    assert.equal(prompts.state_ledger_near.value, '');
});

// ---------------------------------------------------------------------------
// The character card
// ---------------------------------------------------------------------------

/** Card fields by character index, as getCharacterCardFields returns them: placeholders already replaced. */
let cardFields = {};
let unshallowed = [];

const IN_CELLAR = { scene: { place: 'Cellar' }, arrived: ['mara', 'ren'] };

function giveCharacter() {
    unshallowed = [];
    cardFields = {
        0: {
            description: 'Ren is a harbour guard with a broken nose.',
            personality: 'Gruff and tired.',
            scenario: 'A cellar under the harbour, shortly before midnight.',
            persona: 'Mara is a smuggler with red hair.',
            mesExamples: '<START>\nRen: This is example dialogue and must never be sent.',
            creatorNotes: 'Notes for whoever downloads the card.',
        },
    };
    Object.assign(context, {
        characterId: '0',
        name2: 'Ren',
        characters: [{ name: 'Ren', avatar: 'ren.png' }, { name: 'Ivo', avatar: 'ivo.png' }],
        groups: [],
        groupId: null,
        getCharacterCardFields: ({ chid }) => cardFields[chid] ?? {},
        unshallowCharacter: async chid => { unshallowed.push(['character', chid]); },
        unshallowGroupMembers: async id => { unshallowed.push(['group', id]); },
    });
    cardAnswer = {
        characters: [
            { id: 'mara', name: 'Mara', role: 'smuggler', look_add: ['red hair'] },
            { id: 'ren', name: 'Ren', role: 'harbour guard', look_add: ['broken nose'] },
        ],
        facts_add: ['The story starts shortly before midnight'],
    };
    script = { 1: IN_CELLAR };
}

const cardCalls = () => modelCalls.filter(call => call.card);
const cardState = () => commands['ledger-show'].callback({ part: 'card' });

test('the first turn of a chat reads the card, then the opening messages', async () => {
    giveCharacter();
    assert.equal(await cardState(), 'none');
    await intercept(promptView(context.chat));

    assert.deepEqual(modelCalls.map(call => call.schema), ['card_record', 'state_update', 'record_update']);
    const { prompt } = modelCalls[0];
    assert.match(prompt, /\[Character: Ren\]\nRen is a harbour guard with a broken nose\./);
    assert.match(prompt, /\[Personality of Ren\]\nGruff and tired\./);
    assert.match(prompt, /\[Scenario\]\nA cellar under the harbour/);
    assert.match(prompt, /\[The player's character: Mara\]\nMara is a smuggler with red hair\./);
    assert.doesNotMatch(prompt, /example dialogue|Notes for whoever/, 'examples and creator notes stay out');
    assert.deepEqual(unshallowed, [['character', '0']], 'the character was loaded in full first');
    assert.match(modelCalls[1].prompt, /"id": "ren"/, 'the opening messages are read with the cast already known');

    const seed = context.chatMetadata[KEY].seed;
    assert.equal(seed.v, 1);
    assert.ok(seed.sig && seed.ops.length);
    assert.ok(saves.metadata >= 1);
    assert.equal(await cardState(), 'read');

    assert.match(prompts.state_ledger_near.value, /Present: Mara, Ren\./);
    assert.match(prompts.state_ledger_far.value, /^Ren: Harbour guard\. Looks: broken nose\.$/m);
    assert.match(prompts.state_ledger_far.value, /^Fact: The story starts shortly before midnight\.$/m);
    assert.equal(toasts.length, 0);
});

test('later turns leave the card alone, even after it was edited', async () => {
    giveCharacter();
    await intercept(promptView(context.chat));
    const seedBefore = context.chatMetadata[KEY].seed;
    modelCalls = [];

    context.chat.push(story('Ren nods.', 't2'), user('I wait.', 't3'));
    await intercept(promptView(context.chat));
    assert.equal(cardCalls().length, 0);

    cardFields[0].description += ' He walks with a limp.';
    assert.equal(await cardState(), 'changed');
    context.chat.push(story('Ren shifts his weight.', 't4'), user('I watch him.', 't5'));
    await intercept(promptView(context.chat));
    assert.equal(cardCalls().length, 0, 'an edited card is reported, not re-read');
    assert.equal(context.chatMetadata[KEY].seed, seedBefore);
    assert.match(prompts.state_ledger_far.value, /Ren: Harbour guard/, 'what was read from the card is still injected');
});

test('/ledger-card reads the card again and replaces what was read from it', async () => {
    giveCharacter();
    await intercept(promptView(context.chat));
    cardFields[0].description += ' He walks with a limp.';
    cardAnswer.characters[1].look_add = ['broken nose', 'a limp'];
    modelCalls = [];

    await commands['ledger-card'].callback();
    assert.equal(cardCalls().length, 1);
    assert.match(cardCalls()[0].prompt, /He walks with a limp\./);
    assert.equal(await cardState(), 'read');
    assert.deepEqual(JSON.parse(await commands['ledger-show'].callback({ part: 'json' })).cast.ren.look, ['broken nose', 'a limp']);

    // An answer that cannot be read leaves the earlier seed in place.
    const kept = context.chatMetadata[KEY].seed;
    cardAnswer = null;
    await assert.rejects(commands['ledger-card'].callback(), /readable form for the character card/);
    assert.equal(context.chatMetadata[KEY].seed, kept);
});

test('with the setting off the card is not read at the start, only on request', async () => {
    giveCharacter();
    context.extensionSettings[KEY] = { seedFromCard: false };
    script = { 1: SETUP };
    await intercept(promptView(context.chat));
    assert.equal(cardCalls().length, 0);
    assert.equal(context.chatMetadata[KEY]?.seed, undefined);
    assert.equal(await cardState(), 'none');

    await commands['ledger-card'].callback();
    assert.equal(cardCalls().length, 1);
    assert.equal(await cardState(), 'read');
});

test('a rebuild reads the card again; with the setting off it keeps the one it has', async () => {
    giveCharacter();
    await intercept(promptView(context.chat));
    const first = context.chatMetadata[KEY].seed;
    modelCalls = [];

    await commands['ledger-rebuild'].callback();
    assert.deepEqual(modelCalls.map(call => call.schema), ['card_record', 'state_update', 'record_update']);
    assert.notEqual(context.chatMetadata[KEY].seed, first);
    assert.deepEqual(context.chatMetadata[KEY].seed, first, 'the same card gives the same seed');

    context.extensionSettings[KEY].seedFromCard = false;
    const kept = context.chatMetadata[KEY].seed;
    modelCalls = [];
    await commands['ledger-rebuild'].callback();
    assert.equal(cardCalls().length, 0);
    assert.equal(context.chatMetadata[KEY].seed, kept);
    assert.match(await commands['ledger-show'].callback({ part: 'far' }), /Ren: Harbour guard/);
});

test('a group chat reads the card of every member', async () => {
    giveCharacter();
    cardFields[1] = { description: 'Ivo is a fence with a grey beard.', personality: 'Patient.', scenario: cardFields[0].scenario, persona: cardFields[0].persona };
    context.groupId = 'crew';
    context.groups = [{ id: 'crew', members: ['ren.png', 'ivo.png', 'gone.png'], generation_mode: 0 }];
    await intercept(promptView(context.chat));

    const { prompt } = cardCalls()[0];
    assert.match(prompt, /\[Character: Ren\]\nRen is a harbour guard/);
    assert.match(prompt, /\[Character: Ivo\]\nIvo is a fence with a grey beard\./);
    assert.match(prompt, /\[Personality of Ivo\]\nPatient\./);
    assert.equal(prompt.match(/\[Scenario\]/g).length, 1, 'a scenario the members share is sent once');
    assert.equal(prompt.match(/\[The player's character: Mara\]/g).length, 1);
    assert.deepEqual(unshallowed, [['group', 'crew']]);
});

test('a group that joins its cards is read through one joined card', async () => {
    giveCharacter();
    cardFields[0] = { description: 'Ren is a harbour guard.\nIvo is a fence.', personality: '', scenario: 'The crew meets in the cellar.', persona: 'Mara is a smuggler.' };
    cardFields[1] = { description: 'must not be asked for' };
    context.groupId = 'crew';
    context.groups = [{ id: 'crew', members: ['ren.png', 'ivo.png'], generation_mode: 1 }];
    await intercept(promptView(context.chat));

    const { prompt } = cardCalls()[0];
    assert.match(prompt, /\[Characters: Ren, Ivo\]\nRen is a harbour guard\.\nIvo is a fence\./);
    assert.doesNotMatch(prompt, /must not be asked for|\[Personalities\]/);
});

test('a card that fails to load never stops the generation', async () => {
    giveCharacter();
    context.getCharacterCardFields = () => { throw new Error('card not loaded'); };
    script = { 1: SETUP };
    const warn = console.warn;
    console.warn = () => {};
    try {
        await assert.doesNotReject(intercept(promptView(context.chat)));
    } finally {
        console.warn = warn;
    }
    assert.equal(cardCalls().length, 0);
    assert.match(prompts.state_ledger_near.value, /Mara: Sitting, on a crate\./, 'the story was still read and injected');
    assert.equal(await cardState(), 'unavailable');
});
