#!/usr/bin/env node
// Replays a saved SillyTavern chat through extraction, turn by turn, against a model
// behind an OpenAI-compatible endpoint, and shows what would have been injected.
//
// This answers the question the whole design rests on: can the model you actually use
// keep the ledger right? Run it before trusting the extension on a new model.
//
//   node tools/replay.mjs "reference/My chat.jsonl" --model my-model --show 63
//
// Chat logs are private. Nothing here writes them anywhere; output goes to the terminal.

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { NO_THINKING_BODY, extractSeed } from '../src/extract.js';
import { renderFar, renderNear } from '../src/render.js';
import { KEY, cardSignature, catchUp, isStory, signature } from '../src/session.js';

const HELP = `Usage: node tools/replay.mjs <chat.jsonl> [options]

  --endpoint <url>     OpenAI-compatible base URL (default http://localhost:11434/v1)
  --model <name>       Model to ask. Required unless --dry.
  --key <key>          API key, if the endpoint wants one. Or set REPLAY_API_KEY.
  --from <n>           Start reading at message n with an empty ledger (default 0)
  --to <n>             Stop after the turn that ends at or before message n (default: end of chat)
  --show <n,n,...>     Print the injected blocks for the turns ending at these messages (default: the last turn)
  --every              Print the injected blocks after every turn
  --json               Also print the ledger as JSON where blocks are printed
  --fixtures <file>    JSON file of expectations to check (see README)
  --slow-every <n>     Run the long-term pass every n turns (default 8, 0 = scene changes only)
  --ttl <n>            Messages a Moment value stays believable (default 8, 0 = forever)
  --near-budget <n>    Token budget of the near block (default 500, 0 = none)
  --far-budget <n>     Token budget of the far block (default 700, 0 = none)
  --max-tokens <n>     Length limit of one model answer (default 1200)
  --temperature <n>    Sampling temperature (default 0)
  --no-schema          Do not send a JSON schema; rely on the prompt alone
  --card <file>        Character card as JSON. Read into the ledger before the first turn.
  --persona <text>     Description of the player's character, read together with the card
  --no-thinking        Send chat_template_kwargs that switch off thinking (enable_thinking: false, reasoning_effort: off)
  --dry                Print the first prompts and stop. Calls no model.
  --quiet              Print only the summary and fixture results
`;

function parseArgs(argv) {
    const options = {
        endpoint: 'http://localhost:11434/v1', model: '', key: process.env.REPLAY_API_KEY ?? '', from: 0, to: Infinity, show: [],
        every: false, json: false, fixtures: '', slowEvery: 8, ttl: 8, nearBudget: 500, farBudget: 700, maxTokens: 1200,
        temperature: 0, schema: true, thinking: true, dry: false, quiet: false, file: '', card: '', persona: '',
    };
    const numbers = { '--from': 'from', '--to': 'to', '--slow-every': 'slowEvery', '--ttl': 'ttl', '--near-budget': 'nearBudget', '--far-budget': 'farBudget', '--max-tokens': 'maxTokens', '--temperature': 'temperature' };
    const strings = { '--endpoint': 'endpoint', '--model': 'model', '--key': 'key', '--fixtures': 'fixtures', '--card': 'card', '--persona': 'persona' };
    const flags = { '--every': ['every', true], '--json': ['json', true], '--no-schema': ['schema', false], '--no-thinking': ['thinking', false], '--dry': ['dry', true], '--quiet': ['quiet', true] };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') return null;
        if (Object.hasOwn(numbers, arg)) {
            const value = Number(argv[++i]);
            if (!Number.isFinite(value)) throw new Error(`${arg} needs a number`);
            options[numbers[arg]] = value;
        } else if (Object.hasOwn(strings, arg)) {
            if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`);
            options[strings[arg]] = argv[++i];
        } else if (Object.hasOwn(flags, arg)) {
            options[flags[arg][0]] = flags[arg][1];
        } else if (arg === '--show') {
            options.show = String(argv[++i] ?? '').split(',').map(Number).filter(Number.isFinite);
        } else if (arg.startsWith('--')) {
            throw new Error(`Unknown option ${arg}`);
        } else if (!options.file) {
            options.file = arg;
        } else {
            throw new Error(`Unexpected argument "${arg}"`);
        }
    }
    if (!options.file) throw new Error('Give the path of a chat .jsonl file.');
    if (!options.model && !options.dry) throw new Error('Give --model, or use --dry to see the prompts without calling a model.');
    return options;
}

async function loadChat(path) {
    const lines = (await readFile(path, 'utf8')).split(/\r?\n/).filter(line => line.trim());
    const rows = lines.map((line, index) => {
        try {
            return JSON.parse(line);
        } catch {
            throw new Error(`Line ${index + 1} of ${path} is not JSON.`);
        }
    });
    // The first line of a SillyTavern chat file is its header, not a message.
    const header = rows.length && !Object.hasOwn(rows[0], 'mes') ? rows.shift() : {};
    // `extra.type` is kept because it tells a hidden story message from one of SillyTavern's own notices.
    const chat = rows.map(row => ({
        name: row.name, is_user: Boolean(row.is_user), is_system: Boolean(row.is_system), mes: row.mes ?? '',
        extra: row.extra?.type ? { type: row.extra.type } : {},
    }));
    return { chat, userName: header.user_name ?? '', characterName: header.character_name ?? '' };
}

/**
 * Reads a SillyTavern character card saved as JSON into the sections extraction wants.
 * Accepts the V2 and V3 layout (fields under `data`) and the older flat one.
 */
async function loadCard(path, { persona, userName, characterName }) {
    let raw;
    try {
        raw = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
        throw new Error(`The card ${path} could not be read as JSON: ${error.message}`);
    }
    const data = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
    const name = String(data?.name || characterName || 'the character');
    const player = userName || 'the player';
    // SillyTavern replaces these placeholders before the text reaches a model.
    const fill = text => String(text ?? '').replace(/\{\{char\}\}/gi, name).replace(/\{\{user\}\}/gi, player).trim();

    const sections = [
        { title: `Character: ${name}`, text: fill(data?.description) },
        { title: `Personality of ${name}`, text: fill(data?.personality) },
        { title: 'Scenario', text: fill(data?.scenario) },
        { title: `The player's character: ${player}`, text: fill(persona) },
    ].filter(section => section.text);
    if (!sections.length) throw new Error(`The card ${path} has no description, personality or scenario.`);
    return { sections };
}

function makeGenerate(options, stats) {
    return async ({ system, prompt, schema, name }) => {
        const body = {
            model: options.model,
            messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
            temperature: options.temperature,
            max_tokens: options.maxTokens,
            stream: false,
        };
        if (options.schema) body.response_format = { type: 'json_schema', json_schema: { name, schema, strict: false } };
        if (!options.thinking) Object.assign(body, structuredClone(NO_THINKING_BODY));

        const started = Date.now();
        const response = await fetch(`${options.endpoint.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(options.key ? { Authorization: `Bearer ${options.key}` } : {}) },
            body: JSON.stringify(body),
        });
        stats.ms += Date.now() - started;
        stats.calls++;
        if (!response.ok) throw new Error(`the endpoint answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
        const data = await response.json();
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') throw new Error('the endpoint returned no message content');
        stats.promptTokens += data?.usage?.prompt_tokens ?? 0;
        stats.answerTokens += data?.usage?.completion_tokens ?? 0;
        return content;
    };
}

/** Reads a value out of the ledger by a dotted path, for fixtures. */
function lookup(ledger, path) {
    return path.split('.').reduce((value, key) => (value === undefined || value === null ? undefined : value[key]), ledger);
}

function checkFixture(fixture, { near, far, ledger }) {
    const failures = [];
    const patterns = value => (Array.isArray(value) ? value : value ? [value] : []).map(source => new RegExp(source, 'i'));
    for (const pattern of patterns(fixture.near)) if (!pattern.test(near)) failures.push(`near block should match ${pattern}`);
    for (const pattern of patterns(fixture.not_near)) if (pattern.test(near)) failures.push(`near block should not match ${pattern}`);
    for (const pattern of patterns(fixture.far)) if (!pattern.test(far)) failures.push(`far block should match ${pattern}`);
    for (const pattern of patterns(fixture.not_far)) if (pattern.test(far)) failures.push(`far block should not match ${pattern}`);
    for (const [path, source] of Object.entries(fixture.ledger ?? {})) {
        const value = lookup(ledger, path);
        const text = value === undefined ? '' : (typeof value === 'string' ? value : JSON.stringify(value));
        if (!new RegExp(source, 'i').test(text)) failures.push(`${path} should match /${source}/i, is ${text ? JSON.stringify(text) : 'not set'}`);
    }
    return failures;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!options) {
        console.log(HELP);
        return 0;
    }

    const { chat, userName: headerName, characterName } = await loadChat(options.file);
    // Older chat files carry a placeholder in the header; the name on the player's messages is the real one.
    const userName = chat.find(message => message.is_user && message.name)?.name || headerName;
    const card = options.card ? await loadCard(options.card, { persona: options.persona, userName, characterName }) : null;
    let seed = null;
    if (!chat.length) throw new Error('The chat has no messages.');

    let fixtures = [];
    if (options.fixtures) {
        const all = JSON.parse(await readFile(options.fixtures, 'utf8'));
        const name = basename(options.file).toLowerCase();
        fixtures = all.filter(fixture => !fixture.file || name.includes(String(fixture.file).toLowerCase()));
    }

    const from = Math.max(0, Math.min(options.from, chat.length - 1));
    let to = Math.min(options.to, chat.length - 1);
    if (options.to === Infinity && fixtures.length) to = Math.min(to, Math.max(...fixtures.map(fixture => fixture.at)));

    // Everything before --from is marked as read with nothing found, so reading starts there.
    if (from > 0) chat[from - 1].extra[KEY] = { v: 1, sig: signature(chat, 0, from - 1), ops: [] };

    // A turn ends at each of the player's messages: that is when the extension reads.
    const turns = [];
    for (let i = from; i <= to; i++) if (chat[i].is_user && isStory(chat[i])) turns.push(i);
    if (!turns.length) throw new Error(`No player messages between ${from} and ${to}.`);

    const turnFor = index => turns.findLast(turn => turn <= index);
    const showAt = new Set((options.show.length ? options.show : [turns.at(-1)]).map(turnFor).filter(turn => turn !== undefined));
    const fixturesAt = new Map();
    for (const fixture of fixtures) {
        const turn = turnFor(fixture.at);
        if (turn === undefined) continue;
        fixturesAt.set(turn, [...(fixturesAt.get(turn) ?? []), fixture]);
    }

    const stats = { calls: 0, ms: 0, promptTokens: 0, answerTokens: 0 };
    const log = options.quiet ? () => {} : console.log;
    let generate = makeGenerate(options, stats);

    if (options.dry) {
        let printed = 0;
        generate = async ({ system, prompt, name }) => {
            printed++;
            console.log(`===== ${name}: SYSTEM =====\n${system}\n\n===== ${name}: PROMPT =====\n${prompt}\n`);
            return '{}';
        };
        if (card) await extractSeed({ card, generate });
        await catchUp(chat, turns[0], { generate, userName, slowEvery: options.slowEvery, ttl: options.ttl, maxMessages: Infinity });
        console.log(`Dry run: ${printed} prompt(s) for the first turn (message ${turns[0]}). No model was called.`);
        return 0;
    }

    log(`Chat: ${basename(options.file)} (${chat.length} messages). Reading ${turns.length} turn(s), messages ${from}-${turns.at(-1)}, with ${options.model}.`);

    // The card is read first, whatever message the replay starts from: it was asked for.
    if (card) {
        try {
            const result = await extractSeed({ card, generate });
            if (result.problems.length) {
                log(`Character card: ${result.problems.join(' ')}`);
            } else {
                seed = { v: 1, sig: cardSignature(card), ops: result.ops };
                log(`Character card: ${result.ops.length} operation(s).`);
            }
        } catch (error) {
            log(`Character card: FAILED. ${error.message}`);
        }
    }

    const totals = { rejected: 0, problems: 0, notes: 0, ops: 0, failedTurns: 0 };
    let passed = 0;
    let failed = 0;

    for (const turn of turns) {
        const result = await catchUp(chat, turn, {
            generate, userName, slowEvery: options.slowEvery, ttl: options.ttl, maxMessages: Infinity, maxStretches: 1, seed,
        });
        const stored = chat[turn].extra[KEY];
        if (!stored?.ops) {
            totals.failedTurns++;
            log(`#${turn}: FAILED. ${result.problems.join(' ')}`);
            continue;
        }
        totals.ops += stored.ops.length;
        totals.problems += result.problems.length;
        const rejected = result.rejected.filter(entry => entry.m === turn);
        const notes = result.notes.filter(entry => entry.m === turn);
        totals.rejected += rejected.length;
        totals.notes += notes.length;

        log(`#${turn}: ${stored.ops.length} operation(s)${stored.slow ? ', long-term pass' : ''}${rejected.length ? `, ${rejected.length} refused` : ''}${result.problems.length ? `, ${result.problems.length} problem(s)` : ''}`);
        for (const entry of rejected) log(`    refused: ${JSON.stringify(entry.op)} (${entry.reason})`);
        for (const entry of notes) log(`    note: ${entry.text}`);
        for (const problem of result.problems) log(`    problem: ${problem}`);

        const near = renderNear(result.ledger, { budget: options.nearBudget });
        const far = renderFar(result.ledger, { budget: options.farBudget });

        if (options.every || showAt.has(turn)) {
            console.log(`\n----- injected before the reply to message ${turn} -----\n${near || '(near block empty)'}\n\n${far || '(far block empty)'}\n`);
            if (options.json) console.log(JSON.stringify(result.ledger, null, 2), '\n');
        }

        for (const fixture of fixturesAt.get(turn) ?? []) {
            const failures = checkFixture(fixture, { near, far, ledger: result.ledger });
            if (failures.length) failed++; else passed++;
            console.log(`${failures.length ? 'FAIL' : 'PASS'}  ${fixture.name ?? `fixture at ${fixture.at}`} (message ${turn})`);
            for (const failure of failures) console.log(`      ${failure}`);
        }
    }

    console.log(`\nSummary: ${turns.length} turn(s), ${stats.calls} model call(s), ${(stats.ms / 1000).toFixed(1)}s in the model` +
        `${stats.promptTokens ? `, ${stats.promptTokens} prompt + ${stats.answerTokens} answer tokens` : ''}.`);
    console.log(`         ${totals.ops} operation(s), ${totals.rejected} refused by the ledger, ${totals.notes} rule note(s), ${totals.problems} unreadable answer(s), ${totals.failedTurns} failed turn(s).`);
    if (fixtures.length) console.log(`         Fixtures: ${passed} passed, ${failed} failed, ${fixtures.length - passed - failed} not reached.`);

    return failed || totals.failedTurns ? 1 : 0;
}

main().then(code => {
    process.exitCode = code;
}).catch(error => {
    console.error(`replay: ${error.message}`);
    process.exitCode = 2;
});
