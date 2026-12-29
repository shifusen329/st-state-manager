// State Ledger: keeps a structured record of the story's state outside the model and
// puts it into the prompt each turn.
//
// This file is the SillyTavern side: settings, the hook that runs before a generation,
// prompt injection, the panel and the slash commands. The logic lives in src/ and has
// no SillyTavern dependencies.

import { applyBatch, isVolatilePath, locate } from './src/ledger.js';
import { NO_THINKING_BODY, extractSeed } from './src/extract.js';
import { renderFar, renderNear } from './src/render.js';
import { KEY, addManual, cardSignature, catchUp, clearStored, currentLedger, isStory } from './src/session.js';
import { createPanel } from './src/panel.js';

const MODULE = KEY;
const PROMPT_NEAR = `${MODULE}_near`;
const PROMPT_FAR = `${MODULE}_far`;
// Values of extension_prompt_types.IN_CHAT and extension_prompt_roles.SYSTEM in SillyTavern's script.js.
const IN_CHAT = 1;
const SYSTEM_ROLE = 0;
const LOG = '[State Ledger]';

/** Folder of this extension as templates want it, e.g. "third-party/st-state-manager". Works under any folder name. */
const EXTENSION_FOLDER = (() => {
    const path = decodeURIComponent(new URL('.', import.meta.url).pathname);
    const marker = '/scripts/extensions/';
    const at = path.indexOf(marker);
    return (at === -1 ? 'third-party/st-state-manager' : path.slice(at + marker.length)).replace(/\/+$/, '');
})();

const defaultSettings = Object.freeze({
    enabled: true,
    source: 'main',
    profileId: '',
    noThinking: false,
    seedFromCard: true,
    responseLength: 1200,
    nearDepth: 1,
    nearBudget: 500,
    farDepth: 4,
    farBudget: 700,
    ttl: 8,
    slowEvery: 8,
    maxMessages: 4,
    style: '',
    notify: true,
});

function getSettings() {
    const { extensionSettings } = SillyTavern.getContext();
    if (!extensionSettings[MODULE] || typeof extensionSettings[MODULE] !== 'object') extensionSettings[MODULE] = {};
    const settings = extensionSettings[MODULE];
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (!Object.hasOwn(settings, key) || typeof settings[key] !== typeof value) settings[key] = value;
    }
    return settings;
}

// ---------------------------------------------------------------------------
// State of this page
// ---------------------------------------------------------------------------

let activated = false;
let busy = false;
let stopRequested = false;
let panel = null;
/** Problems of the last reading, for the panel. */
let lastProblems = [];

function pinsOf(context) {
    return context.chatMetadata?.[MODULE]?.pins ?? {};
}

/** What was read from the character card for this chat, or null. */
function seedOf(context) {
    const seed = context.chatMetadata?.[MODULE]?.seed;
    return Array.isArray(seed?.ops) ? seed : null;
}

function readOptions(context) {
    const settings = getSettings();
    return { pins: pinsOf(context), ttl: settings.ttl, seed: seedOf(context) };
}

// ---------------------------------------------------------------------------
// The character card
// ---------------------------------------------------------------------------

/**
 * The character card of the open chat as titled sections, or null when there is none.
 * Uses the description, personality and scenario of each character and the user's persona.
 * Example dialogue is left out: it shows a style, not events. SillyTavern has already
 * replaced {{char}} and {{user}} in what it returns.
 */
function cardSections() {
    const context = SillyTavern.getContext();
    const sections = [];
    const add = (title, text) => {
        const body = String(text ?? '').trim();
        if (body && !sections.some(section => section.text === body)) sections.push({ title, text: body });
    };
    const fieldsOf = chid => context.getCharacterCardFields({ chid: Number(chid) });
    let persona = '';

    if (context.groupId) {
        const group = context.groups?.find(entry => entry.id === context.groupId);
        const members = (group?.members ?? [])
            .map(avatar => context.characters.findIndex(character => character.avatar === avatar))
            .filter(index => index >= 0);
        if (!members.length) return null;

        if (group.generation_mode) {
            // The group joins its members' cards: one call returns all of them together.
            const fields = fieldsOf(members[0]);
            const names = members.map(index => context.characters[index].name).join(', ');
            add(`Characters: ${names}`, fields.description);
            add('Personalities', fields.personality);
            add('Scenario', fields.scenario);
            persona = fields.persona;
        } else {
            for (const index of members) {
                const fields = fieldsOf(index);
                const name = context.characters[index].name;
                add(`Character: ${name}`, fields.description);
                add(`Personality of ${name}`, fields.personality);
                add('Scenario', fields.scenario);
                persona ||= fields.persona;
            }
        }
    } else {
        const chid = context.characterId;
        const character = chid === undefined || chid === null ? null : context.characters?.[chid];
        if (!character) return null;
        const fields = fieldsOf(chid);
        const name = character.name || context.name2 || 'the character';
        add(`Character: ${name}`, fields.description);
        add(`Personality of ${name}`, fields.personality);
        add('Scenario', fields.scenario);
        persona = fields.persona;
    }

    add(`The player's character: ${context.name1 || 'the player'}`, persona);
    return sections.length ? { sections } : null;
}

/** The card, after making sure SillyTavern has loaded the characters in full. */
async function loadCard() {
    const context = SillyTavern.getContext();
    try {
        if (context.groupId) await context.unshallowGroupMembers?.(context.groupId);
        else if (context.characterId !== undefined && context.characterId !== null) await context.unshallowCharacter?.(context.characterId);
    } catch (error) {
        console.debug(LOG, 'Characters could not be loaded in full; using what is there.', error);
    }
    try {
        return cardSections();
    } catch (error) {
        // Without the card the story is still read; only the seed is missing.
        console.warn(LOG, 'The character card could not be read.', error);
        return null;
    }
}

function saveSeed(seed) {
    const context = SillyTavern.getContext();
    context.chatMetadata[MODULE] ??= {};
    context.chatMetadata[MODULE].seed = seed;
    context.saveMetadataDebounced?.();
}

/** Whether the card has been read for this chat: 'read', 'changed', 'none', or 'unavailable' when there is no card. */
function cardStatus() {
    const context = SillyTavern.getContext();
    const seed = seedOf(context);
    let card = null;
    try {
        card = cardSections();
    } catch (error) {
        console.debug(LOG, 'The character card could not be read.', error);
    }
    if (!seed) return card ? 'none' : 'unavailable';
    return card && cardSignature(card) !== seed.sig ? 'changed' : 'read';
}

/** Reads the card now and replaces what was read from it before. For the panel's button. */
async function readCardNow() {
    if (busy) throw new Error('The chat is already being read.');
    const context = SillyTavern.getContext();
    const chatId = context.getCurrentChatId?.();
    const card = await loadCard();
    if (!card) throw new Error('This chat has no character card to read.');

    busy = true;
    try {
        const result = await extractSeed({ card, generate });
        if (SillyTavern.getContext().getCurrentChatId?.() !== chatId) return;
        if (result.problems.length) throw new Error(result.problems[0]);
        saveSeed({ v: 1, sig: cardSignature(card), ops: result.ops });
        await context.saveMetadata();
    } finally {
        busy = false;
    }
}

/** Index of the last message that belongs to the story; -1 when there is none. */
function lastStoryIndex(chat) {
    for (let i = chat.length - 1; i >= 0; i--) {
        if (isStory(chat[i])) return i;
    }
    return -1;
}

/**
 * Index, in the real chat, of the last message that goes into the prompt.
 * The prompt works on copies, and on a swipe it leaves out the reply being replaced.
 */
function lastPromptIndex(chat, promptChat, type) {
    const tail = promptChat.at(-1);
    if (tail) {
        for (let i = chat.length - 1; i >= 0; i--) {
            const sameObject = chat[i] === tail || (tail.extra && chat[i].extra === tail.extra);
            const sameMessage = chat[i].send_date === tail.send_date && chat[i].name === tail.name && Boolean(chat[i].is_user) === Boolean(tail.is_user);
            if (sameObject || (tail.send_date && sameMessage)) return i;
        }
    }
    const last = lastStoryIndex(chat);
    return type === 'swipe' ? lastStoryIndex(chat.slice(0, Math.max(0, last))) : last;
}

// ---------------------------------------------------------------------------
// Reading the chat
// ---------------------------------------------------------------------------

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Adds body fields to what a profile already sends as its own additional parameters.
 * SillyTavern takes these as YAML: one mapping, or a list of mappings merged in order.
 * JSON is valid YAML, so the result is written as a JSON list with ours last.
 */
function includeBodyWith(existing, extra) {
    let own = [];
    if (typeof existing === 'string' && existing.trim()) {
        try {
            const parsed = SillyTavern.libs.yaml.parse(existing);
            own = (Array.isArray(parsed) ? parsed : [parsed]).filter(isPlainObject);
        } catch (error) {
            console.warn(LOG, 'The profile\'s own additional parameters could not be read and are left out of ledger requests.', error);
        }
    }
    return JSON.stringify([...own, extra]);
}

/**
 * What to override on a connection profile's request so that the model does not think.
 * Only a request through a profile can carry extra body fields; one through the current
 * chat model cannot. Text Completion gets nothing: it sends a finished prompt, so there
 * is no chat template for these fields to reach.
 */
function profileOverrides(profileId) {
    const settings = getSettings();
    if (!settings.noThinking) return {};
    const context = SillyTavern.getContext();
    const service = context.ConnectionManagerRequestService;
    const profile = service.getProfile(profileId);
    const api = service.validateProfile(profile);
    if (api.selected !== 'openai') return {};

    if (api.source === 'custom') {
        // A newer profile carries its Custom connection; an older one falls back on the current settings.
        const existing = profile['custom-connection']?.settings?.custom_include_body ?? context.chatCompletionSettings?.custom_include_body;
        return { custom_include_body: includeBodyWith(existing, NO_THINKING_BODY) };
    }

    let saved = {};
    try {
        const parsed = JSON.parse(profile['additional-parameters'] || '{}');
        if (isPlainObject(parsed)) saved = parsed;
    } catch {
        // Nothing usable was saved.
    }
    return { additional_parameters: { ...saved, include_body: includeBodyWith(saved.include_body, NO_THINKING_BODY) } };
}

/** Sends one extraction request to the model chosen in the settings. */
async function generate({ system, prompt, schema, name }) {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    const responseLength = settings.responseLength >= 100 ? settings.responseLength : defaultSettings.responseLength;

    if (settings.source === 'profile' && settings.profileId) {
        const result = await context.ConnectionManagerRequestService.sendRequest(
            settings.profileId,
            [{ role: 'system', content: system }, { role: 'user', content: prompt }],
            responseLength,
            { stream: false, extractData: true, includePreset: true, includeInstruct: true },
            profileOverrides(settings.profileId),
        );
        return typeof result === 'string' ? result : (result?.content ?? '');
    }

    // The schema reaches Chat Completion sources. Text Completion ignores it, and the form in the prompt has to do.
    return context.generateRaw({
        prompt,
        systemPrompt: system,
        responseLength,
        trimNames: false,
        jsonSchema: { name, value: schema, strict: false, returnInvalid: true },
    });
}

function inject(ledger) {
    const { setExtensionPrompt } = SillyTavern.getContext();
    const settings = getSettings();
    const near = renderNear(ledger, { budget: settings.nearBudget, style: settings.style });
    const far = renderFar(ledger, { budget: settings.farBudget });
    setExtensionPrompt(PROMPT_NEAR, near, IN_CHAT, settings.nearDepth, false, SYSTEM_ROLE);
    setExtensionPrompt(PROMPT_FAR, far, IN_CHAT, settings.farDepth, false, SYSTEM_ROLE);
    return { near, far };
}

function clearPrompts() {
    const { setExtensionPrompt } = SillyTavern.getContext();
    setExtensionPrompt(PROMPT_NEAR, '', IN_CHAT, 0, false, SYSTEM_ROLE);
    setExtensionPrompt(PROMPT_FAR, '', IN_CHAT, 0, false, SYSTEM_ROLE);
}

/** Brings the ledger up to date with the chat, up to one message. */
async function readChat(upTo, overrides = {}) {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    // The card is only needed while nothing has been read from it yet.
    const card = settings.seedFromCard && !seedOf(context) ? await loadCard() : null;
    const result = await catchUp(context.chat, upTo, {
        generate,
        userName: context.name1 ?? '',
        ...readOptions(context),
        slowEvery: settings.slowEvery,
        maxMessages: settings.maxMessages,
        card,
        saveSeed,
        ...overrides,
    });
    lastProblems = result.problems;
    if (result.problems.length) {
        console.warn(LOG, 'Reading the chat had problems:', result.problems);
        if (settings.notify) {
            toastr.warning('The newest messages could not be read into the ledger. The prompt carries the state from before them.', 'State Ledger', { preventDuplicates: true });
        }
    }
    return result;
}

/**
 * Runs before every generation. Reads what the ledger has not seen yet, most
 * importantly the message the user just sent, then puts the state into the prompt.
 * A failure here must never stop the generation.
 */
async function intercept(promptChat, _contextSize, _abort, type) {
    try {
        const settings = getSettings();
        if (!settings.enabled) {
            clearPrompts();
            return;
        }
        // Background generations of other extensions keep whatever was injected last.
        if (type === 'quiet') return;

        const context = SillyTavern.getContext();
        const upTo = lastPromptIndex(context.chat, promptChat, type);
        if (upTo < 0) {
            clearPrompts();
            return;
        }

        // A continued reply is still being written, and a rebuild already holds the model.
        const readNow = !busy && type !== 'continue';
        const state = readNow ? await readChat(upTo) : currentLedger(context.chat, upTo, readOptions(context));
        inject(state.ledger);
        panel?.refresh();
    } catch (error) {
        console.error(LOG, 'Could not prepare the state for this generation.', error);
    }
}

// ---------------------------------------------------------------------------
// Corrections by hand
// ---------------------------------------------------------------------------

/** Checks operations against the ledger as it stands, then stores them on the last message. */
async function applyManual(ops) {
    const context = SillyTavern.getContext();
    const index = lastStoryIndex(context.chat);
    if (index < 0) throw new Error('This chat has no messages yet.');

    const trial = structuredClone(currentLedger(context.chat, index, readOptions(context)).ledger);
    const report = applyBatch(trial, { m: index, manual: ops });
    if (report.rejected.length) throw new Error(report.rejected[0].reason);

    addManual(context.chat, index, ops);
    await context.saveChat();
    return trial;
}

async function writePins(change) {
    const context = SillyTavern.getContext();
    context.chatMetadata[MODULE] ??= {};
    context.chatMetadata[MODULE].pins ??= {};
    change(context.chatMetadata[MODULE].pins);
    await context.saveMetadata();
}

/** Sets one value by hand. A path to a record that does not exist yet creates the record. */
async function setValue(path, value) {
    const context = SillyTavern.getContext();
    const index = lastStoryIndex(context.chat);
    if (index < 0) throw new Error('This chat has no messages yet.');
    const { ledger } = currentLedger(context.chat, index, readOptions(context));

    const target = locate(ledger, path);
    // Typed into a text box, a list arrives as one string with semicolons between the entries.
    const isList = ['list', 'castlist', 'wholist'].includes(target.type);
    if (isList && typeof value === 'string') value = value.split(/[;\n]/).map(entry => entry.trim()).filter(Boolean);

    let ops = [{ op: 'set', path, value }];
    const parts = String(path).split('.').map(part => part.trim());
    if (target.error && /^unknown .* id/.test(target.error) && parts.length === 3) {
        ops = [{ op: 'new', kind: parts[0], id: parts[1], fields: { [parts[2]]: value } }];
    } else if (target.error) {
        throw new Error(target.error);
    }

    const after = await applyManual(ops);

    // What rarely changes is pinned, so the next reading cannot undo the correction.
    const stored = locate(after, path);
    if (!stored.error && !stored.record && !isVolatilePath(stored.path)) {
        const current = stored.parent()[stored.key];
        await writePins(pins => {
            if (current === undefined) delete pins[stored.path];
            else pins[stored.path] = current;
        });
    }
}

async function removeValue(path) {
    await writePins(pins => {
        delete pins[path];
    });
    await applyManual([{ op: 'remove', path }]);
}

async function setPin(path, value, pinned) {
    await writePins(pins => {
        if (pinned) pins[path] = value;
        else delete pins[path];
    });
}

async function rebuild(onProgress = () => {}) {
    if (busy) throw new Error('The chat is already being read.');
    const context = SillyTavern.getContext();
    const chat = context.chat;
    const turns = [];
    // Messages hidden from the prompt are read too: they are still part of the story.
    for (let i = 0; i < chat.length; i++) if (chat[i].is_user && isStory(chat[i])) turns.push(i);
    if (!turns.length) throw new Error('This chat has no messages of yours to read from.');

    const answer = await context.callGenericPopup(
        `Read the whole chat again? This takes ${turns.length} or more model calls, one per turn. Your own corrections and pins are kept.`,
        context.POPUP_TYPE.CONFIRM,
    );
    if (answer !== context.POPUP_RESULT.AFFIRMATIVE) return;

    // SillyTavern reuses one chat array for every chat, so a switch is seen by the chat id, not the array.
    const chatId = context.getCurrentChatId?.();
    const sameChat = () => SillyTavern.getContext().getCurrentChatId?.() === chatId;

    busy = true;
    stopRequested = false;
    let failures = 0;
    try {
        clearStored(chat, { keepManual: true });
        // The card is read again with the first turn.
        if (getSettings().seedFromCard && context.chatMetadata[MODULE]) delete context.chatMetadata[MODULE].seed;
        for (const [count, turn] of turns.entries()) {
            if (stopRequested || !sameChat()) break;
            await readChat(turn, { maxMessages: Infinity, maxStretches: 1 });
            if (!sameChat()) break;
            failures = Array.isArray(chat[turn]?.extra?.[MODULE]?.ops) ? 0 : failures + 1;
            if (failures >= 3) throw new Error('The model failed three turns in a row. Reading stopped; what was read so far is kept.');
            onProgress(count + 1, turns.length);
        }
    } finally {
        busy = false;
        if (sameChat()) {
            await context.saveChat();
            await context.saveMetadata();
        }
    }
}

async function readNow() {
    if (busy) throw new Error('The chat is already being read.');
    const context = SillyTavern.getContext();
    const upTo = lastStoryIndex(context.chat);
    if (upTo < 0) throw new Error('This chat has no messages yet.');
    busy = true;
    try {
        await readChat(upTo, { maxStretches: 4 });
        await context.saveChat();
    } finally {
        busy = false;
    }
}

async function clearChat() {
    const context = SillyTavern.getContext();
    const answer = await context.callGenericPopup(
        'Remove the ledger of this chat? This deletes what was read from the messages and the character card, your corrections and your pins. The messages themselves are not touched.',
        context.POPUP_TYPE.CONFIRM,
    );
    if (answer !== context.POPUP_RESULT.AFFIRMATIVE) return;
    clearStored(context.chat);
    delete context.chatMetadata[MODULE];
    lastProblems = [];
    clearPrompts();
    await context.saveChat();
    await context.saveMetadata();
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/** Everything the panel shows, computed from what is stored. Calls no model. */
function snapshot() {
    const context = SillyTavern.getContext();
    const settings = getSettings();
    const upTo = lastStoryIndex(context.chat);
    const state = currentLedger(context.chat, Math.max(upTo, 0), readOptions(context));
    return {
        ledger: state.ledger,
        upTo,
        pending: upTo < 0 ? 0 : state.pending.length,
        near: renderNear(state.ledger, { budget: settings.nearBudget, style: settings.style }),
        far: renderFar(state.ledger, { budget: settings.farBudget }),
        rejected: state.rejected,
        notes: state.notes,
        problems: lastProblems,
        pins: pinsOf(context),
        card: cardStatus(),
        busy,
    };
}

async function openPanel() {
    const context = SillyTavern.getContext();
    panel = createPanel({
        read: snapshot,
        setValue,
        removeValue,
        setPin,
        place: position => applyManual([{ op: 'place', ...position }]),
        unplace: (a, b) => applyManual([{ op: 'unplace', a, b }]),
        readNow,
        readCard: readCardNow,
        rebuild,
        stop: () => {
            stopRequested = true;
        },
        clear: clearChat,
        fail: error => toastr.error(error.message, 'State Ledger'),
    });
    try {
        await context.callGenericPopup($(panel.element), context.POPUP_TYPE.TEXT, '', {
            wide: true, large: true, allowVerticalScrolling: true, leftAlign: true, okButton: 'Close',
        });
    } finally {
        panel = null;
    }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function addSettings() {
    const context = SillyTavern.getContext();
    if (document.getElementById('state_ledger_enabled')) return;
    const html = await context.renderExtensionTemplateAsync(EXTENSION_FOLDER, 'settings');
    $('#extensions_settings').append(html);

    const settings = getSettings();
    const save = () => context.saveSettingsDebounced();

    const checkbox = (id, key) => {
        $(`#${id}`).prop('checked', settings[key]).on('input', event => {
            settings[key] = Boolean($(event.target).prop('checked'));
            if (key === 'enabled' && !settings.enabled) clearPrompts();
            save();
        });
    };
    const number = (id, key) => {
        $(`#${id}`).val(settings[key]).on('input', event => {
            const value = Number($(event.target).val());
            if (Number.isFinite(value) && value >= 0) {
                settings[key] = value;
                save();
            }
        });
    };

    checkbox('state_ledger_enabled', 'enabled');
    checkbox('state_ledger_notify', 'notify');
    checkbox('state_ledger_no_thinking', 'noThinking');
    checkbox('state_ledger_seed', 'seedFromCard');
    number('state_ledger_response_length', 'responseLength');
    number('state_ledger_near_depth', 'nearDepth');
    number('state_ledger_near_budget', 'nearBudget');
    number('state_ledger_far_depth', 'farDepth');
    number('state_ledger_far_budget', 'farBudget');
    number('state_ledger_ttl', 'ttl');
    number('state_ledger_slow_every', 'slowEvery');
    number('state_ledger_max_messages', 'maxMessages');

    $('#state_ledger_style').val(settings.style).on('input', event => {
        settings.style = String($(event.target).val());
        save();
    });

    const showProfile = () => $('#state_ledger_profile_block').toggle(settings.source === 'profile');
    $('#state_ledger_source').val(settings.source).on('change', event => {
        settings.source = String($(event.target).val()) === 'profile' ? 'profile' : 'main';
        showProfile();
        save();
    });
    showProfile();

    try {
        context.ConnectionManagerRequestService.handleDropdown('#state_ledger_profile', settings.profileId, profile => {
            settings.profileId = profile?.id ?? '';
            save();
        });
    } catch (error) {
        // Connection Manager is switched off: only the chat model can be used.
        console.debug(LOG, 'Connection profiles are not available.', error);
        $('#state_ledger_source option[value="profile"]').prop('disabled', true);
        if (settings.source === 'profile') {
            settings.source = 'main';
            $('#state_ledger_source').val('main');
            showProfile();
        }
    }

    $('#state_ledger_open').on('click', () => openPanel());
}

// ---------------------------------------------------------------------------
// Slash commands
// ---------------------------------------------------------------------------

function addCommands() {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, SlashCommandNamedArgument, ARGUMENT_TYPE } = SillyTavern.getContext();

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ledger',
        callback: async () => {
            openPanel();
            return '';
        },
        helpString: 'Opens the State Ledger panel.',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ledger-show',
        callback: async namedArgs => {
            const state = snapshot();
            const part = String(namedArgs.part ?? 'near');
            if (part === 'json') return JSON.stringify(state.ledger);
            if (part === 'card') return state.card;
            return part === 'far' ? state.far : state.near;
        },
        returns: 'the chosen part of the ledger as text',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'part',
                description: 'near: the current state. far: the story record. json: the whole ledger. card: whether the character card was read (read, changed, none or unavailable).',
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'near',
                enumList: ['near', 'far', 'json', 'card'],
            }),
        ],
        helpString: 'Returns what the State Ledger holds for this chat. Example: <code>/ledger-show part=far | /echo</code>',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ledger-set',
        callback: async (namedArgs, value) => {
            const path = String(namedArgs.path ?? '').trim();
            if (!path) throw new Error('Give a path, for example path=cast.mara.role');
            const text = String(value ?? '').trim();
            await setValue(path, text);
            panel?.refresh();
            return text;
        },
        returns: 'the value that was set',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'path',
                description: 'Which value to set, for example cast.mara.role or moment.chars.mara.posture',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: true,
            }),
        ],
        unnamedArgumentList: [
            SlashCommandArgument.fromProps({ description: 'The value. Separate list entries with semicolons.', typeList: [ARGUMENT_TYPE.STRING], isRequired: true }),
        ],
        helpString: 'Corrects one value of the State Ledger by hand. Example: <code>/ledger-set path=cast.mara.role smuggler captain</code>',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ledger-card',
        callback: async () => {
            await readCardNow();
            panel?.refresh();
            return '';
        },
        helpString: 'Reads the character card into the State Ledger now, replacing what was read from the card before. One model call.',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'ledger-rebuild',
        callback: async () => {
            await rebuild();
            panel?.refresh();
            return '';
        },
        helpString: 'Reads the whole chat into the State Ledger again, one model call per turn. Asks before it starts.',
    }));
}

// ---------------------------------------------------------------------------
// Lifecycle hooks, named in manifest.json
// ---------------------------------------------------------------------------

export async function onActivate() {
    if (activated) return;
    activated = true;

    const context = SillyTavern.getContext();
    getSettings();
    globalThis.stateLedgerIntercept = intercept;

    context.eventSource.on(context.eventTypes.CHAT_CHANGED, () => {
        // The state of the chat that was just left must not reach the next one.
        lastProblems = [];
        stopRequested = true;
        clearPrompts();
        panel?.refresh();
    });

    try {
        await addSettings();
    } catch (error) {
        console.error(LOG, 'The settings could not be shown.', error);
    }
    try {
        addCommands();
    } catch (error) {
        console.error(LOG, 'The slash commands could not be added.', error);
    }
    try {
        // The wand-menu entry needs SillyTavern 1.20.0. The settings button and /ledger open the panel too.
        context.actions?.register('state-ledger:open', { place: 'wand', label: 'State Ledger', icon: 'fa-book-open', run: () => openPanel() });
    } catch (error) {
        console.debug(LOG, 'The wand menu entry could not be added.', error);
    }
}

export function onDisable() {
    clearPrompts();
}

/** "Clean extension data": removes the settings and what is stored in the chat that is open. */
export async function onClean() {
    const context = SillyTavern.getContext();
    delete context.extensionSettings[MODULE];
    context.saveSettingsDebounced();
    clearPrompts();
    if (Array.isArray(context.chat) && context.chat.length) {
        const removed = clearStored(context.chat);
        const hadMetadata = Object.hasOwn(context.chatMetadata ?? {}, MODULE);
        delete context.chatMetadata[MODULE];
        if (removed) await context.saveChat();
        if (hadMetadata) await context.saveMetadata();
    }
}
