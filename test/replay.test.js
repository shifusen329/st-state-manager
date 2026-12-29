import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('../tools/replay.mjs', import.meta.url));

const CHAT = [
    { user_name: 'Mara', character_name: 'Narrator', chat_metadata: {} },
    { name: 'Narrator', is_user: false, mes: 'Ren stands at the foot of the cellar stairs.' },
    { name: 'Mara', is_user: true, mes: 'I sit down on a crate, across from him.' },
    { name: 'Narrator', is_user: false, mes: 'Ren keeps his hand on his sword.' },
    { name: 'Mara', is_user: true, mes: 'I get up and press my back to the far wall.' },
    { name: 'Narrator', is_user: false, mes: 'Ren steps closer.' },
];

/** Answers of the stand-in model, by the index of the last message it was shown. */
const ANSWERS = {
    1: {
        new_characters: [{ id: 'mara', name: 'Mara' }, { id: 'ren', name: 'Ren' }],
        scene: { place: 'Cellar' },
        arrived: ['mara', 'ren'],
        characters: [{ id: 'mara', posture: 'sitting', at: 'on a crate' }, { id: 'ren', posture: 'standing' }],
        positions: [{ a: 'mara', relation: 'across from', b: 'ren', distance: 'a few steps' }],
        fixtures_add: ['one crate'],
    },
    3: {
        changed: 'Mara stood up and moved to the far wall.',
        scene: { spot: 'against the far wall' },
        characters: [{ id: 'mara', posture: 'standing', at: 'against the far wall' }],
        positions: [{ a: 'ren', relation: 'in front of', b: 'mara', a_facing: 'toward', distance: 'a few steps' }],
    },
};

/** What the stand-in model makes of the character card. */
const CARD_ANSWER = {
    characters: [
        { id: 'mara', name: 'Mara', role: 'smuggler', look_add: ['red hair'] },
        { id: 'ren', name: 'Ren', role: 'harbour guard', facts_add: ['served ten years in the watch'] },
    ],
    facts_add: ['The tide turns at midnight'],
};

function startModel() {
    const requests = [];
    const server = createServer((request, response) => {
        let body = '';
        request.on('data', chunk => { body += chunk; });
        request.on('end', () => {
            const parsed = JSON.parse(body);
            requests.push({ url: request.url, authorization: request.headers.authorization, body: parsed });
            const prompt = parsed.messages[1].content;
            const isCard = prompt.startsWith('CHARACTER CARD');
            const shown = isCard ? [] : [...prompt.split('NEWEST MESSAGES')[1].matchAll(/\[#(\d+) /g)].map(match => Number(match[1]));
            const isSlow = !isCard && parsed.messages[0].content.includes('long-term record for an ongoing story');
            const answer = isCard ? CARD_ANSWER : isSlow ? {} : (ANSWERS[shown.at(-1)] ?? {});
            response.writeHead(200, { 'Content-Type': 'application/json' });
            // Wrapped in prose and a code fence, the way small models tend to answer.
            response.end(JSON.stringify({
                choices: [{ message: { content: `Here is the form:\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`` } }],
                usage: { prompt_tokens: 100, completion_tokens: 20 },
            }));
        });
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

function run(args) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [TOOL, ...args], { env: { ...process.env, REPLAY_API_KEY: '' } });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('close', code => resolve({ code, stdout, stderr }));
    });
}

async function withFiles(callback) {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-replay-'));
    try {
        const chatPath = join(dir, 'Cellar chat.jsonl');
        await writeFile(chatPath, CHAT.map(row => JSON.stringify(row)).join('\n'));
        return await callback({ dir, chatPath });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test('replay reads a chat turn by turn and shows what would be injected', async () => {
    const model = await startModel();
    try {
        await withFiles(async ({ dir, chatPath }) => {
            const fixturesPath = join(dir, 'fixtures.json');
            await writeFile(fixturesPath, JSON.stringify([
                { file: 'cellar', name: 'at the wall, not on the crate', at: 3, near: ['against the far wall', 'Ren is in front of Mara'], not_near: ['on a crate'], ledger: { 'moment.chars.mara.posture': '^standing$' } },
                { file: 'cellar', name: 'expected to fail', at: 3, near: ['dragon'] },
                { file: 'some other chat', name: 'not for this file', at: 1, near: ['x'] },
            ]));

            const result = await run([chatPath, '--endpoint', model.url, '--model', 'stand-in', '--key', 'secret', '--fixtures', fixturesPath, '--show', '3']);

            assert.equal(result.stderr, '');
            assert.match(result.stdout, /Reading 2 turn\(s\), messages 0-3, with stand-in\./);
            assert.match(result.stdout, /#1: \d+ operation\(s\), long-term pass/);
            assert.match(result.stdout, /injected before the reply to message 3/);
            assert.match(result.stdout, /^Just changed: Mara stood up and moved to the far wall\.$/m);
            assert.match(result.stdout, /^Scene: Cellar, against the far wall\. Present: Mara, Ren\.$/m);
            assert.match(result.stdout, /^Position: Ren is in front of Mara, facing them\. They are a few steps apart, not touching\.$/m);
            assert.match(result.stdout, /^PASS {2}at the wall, not on the crate \(message 3\)$/m);
            assert.match(result.stdout, /^FAIL {2}expected to fail \(message 3\)$/m);
            assert.match(result.stdout, /near block should match \/dragon\/i/);
            assert.match(result.stdout, /Fixtures: 1 passed, 1 failed, 0 not reached\./);
            assert.match(result.stdout, /3 model call\(s\)/);
            assert.equal(result.code, 1, 'a failed fixture makes the run fail');

            assert.equal(model.requests.length, 3);
            assert.equal(model.requests[0].url, '/v1/chat/completions');
            assert.equal(model.requests[0].authorization, 'Bearer secret');
            assert.equal(model.requests[0].body.model, 'stand-in');
            assert.equal(model.requests[0].body.response_format.type, 'json_schema');
            assert.equal(model.requests[0].body.temperature, 0);
        });
    } finally {
        model.server.close();
    }
});

test('replay can start part-way, skip the schema and stay quiet', async () => {
    const model = await startModel();
    try {
        await withFiles(async ({ chatPath }) => {
            const result = await run([chatPath, '--endpoint', model.url, '--model', 'stand-in', '--from', '2', '--no-schema', '--quiet', '--slow-every', '0']);
            assert.equal(result.code, 0);
            assert.match(result.stdout, /Summary: 1 turn\(s\), 1 model call\(s\)/);
            assert.equal(model.requests.length, 1);
            assert.equal(model.requests[0].body.response_format, undefined);
            assert.equal(model.requests[0].body.chat_template_kwargs, undefined, 'thinking is left alone unless asked');
            assert.equal(model.requests[0].authorization, undefined);
            const prompt = model.requests[0].body.messages[1].content;
            assert.match(prompt, /NEWEST MESSAGES[^\n]*\n\[#2 STORY/);
            assert.doesNotMatch(prompt.split('NEWEST MESSAGES')[1], /\[#1 /, 'messages before --from are not read');
        });
    } finally {
        model.server.close();
    }
});

test('--no-thinking sends the fields that switch thinking off, on every request', async () => {
    const model = await startModel();
    try {
        await withFiles(async ({ chatPath }) => {
            const result = await run([chatPath, '--endpoint', model.url, '--model', 'stand-in', '--no-thinking', '--to', '1', '--quiet']);
            assert.equal(result.code, 0);
            assert.equal(model.requests.length, 2);
            for (const request of model.requests) {
                assert.deepEqual(request.body.chat_template_kwargs, { enable_thinking: false, reasoning_effort: 'off' });
                assert.equal(request.body.response_format.type, 'json_schema', 'the schema is still sent');
            }
        });
    } finally {
        model.server.close();
    }
});

test('a dry run prints the prompts and calls no model', async () => {
    await withFiles(async ({ chatPath }) => {
        const result = await run([chatPath, '--dry']);
        assert.equal(result.code, 0);
        assert.match(result.stdout, /===== state_update: SYSTEM =====/);
        assert.match(result.stdout, /===== record_update: PROMPT =====/);
        assert.match(result.stdout, /\[#1 USER, playing Mara\]/);
        assert.match(result.stdout, /Dry run: 2 prompt\(s\) for the first turn \(message 1\)\. No model was called\./);
    });
});

test('replay explains bad input instead of crashing', async () => {
    const missing = await run([]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Give the path of a chat/);

    await withFiles(async ({ chatPath }) => {
        const noModel = await run([chatPath]);
        assert.equal(noModel.code, 2);
        assert.match(noModel.stderr, /Give --model/);

        // Nothing listens on this port, so the call fails and the turn is reported, not thrown.
        const unreachable = await run([chatPath, '--endpoint', 'http://127.0.0.1:1/v1', '--model', 'x']);
        assert.equal(unreachable.code, 1);
        assert.match(unreachable.stdout, /#1: FAILED\./);
        assert.match(unreachable.stdout, /2 failed turn\(s\)/);
    });

    const help = await run(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: node tools\/replay\.mjs/);
});

/** A character card as SillyTavern exports it, placeholders included. */
const CARD_FILE = {
    spec: 'chara_card_v2',
    data: {
        name: 'Ren',
        description: '{{char}} is a harbour guard. {{char}} does not trust {{user}}.',
        personality: 'Gruff.',
        scenario: '{{user}} and {{char}} meet in a cellar.',
        first_mes: 'This is the greeting and is read as a message, not as part of the card.',
        mes_example: '<START>\n{{char}}: Example dialogue.',
    },
};

test('--card reads the character card before the first turn', async () => {
    const model = await startModel();
    try {
        await withFiles(async ({ dir, chatPath }) => {
            const cardPath = join(dir, 'ren.json');
            await writeFile(cardPath, JSON.stringify(CARD_FILE));

            const result = await run([chatPath, '--endpoint', model.url, '--model', 'stand-in', '--card', cardPath, '--persona', '{{user}} is a smuggler.', '--to', '1']);
            assert.equal(result.code, 0);
            assert.equal(result.stderr, '');

            assert.equal(model.requests.length, 3, 'card, opening messages, story record');
            const card = model.requests[0].body.messages[1].content;
            assert.match(card, /^CHARACTER CARD\n\[Character: Ren\]\nRen is a harbour guard\. Ren does not trust Mara\./);
            assert.match(card, /\[Scenario\]\nMara and Ren meet in a cellar\./);
            assert.match(card, /\[The player's character: Mara\]\nMara is a smuggler\./);
            assert.doesNotMatch(card, /\{\{|greeting|Example dialogue/);
            assert.match(model.requests[0].body.messages[0].content, /story that is about to begin/);

            assert.match(result.stdout, /^Character card: \d+ operation\(s\)\.$/m);
            assert.match(result.stdout, /^Ren: Harbour guard\. served ten years in the watch\.$/m);
            assert.match(result.stdout, /^Fact: The tide turns at midnight\.$/m);
            assert.match(result.stdout, /^Mara: Smuggler\. Looks: red hair\.$/m);
        });
    } finally {
        model.server.close();
    }
});

test('--card also applies when the replay starts part-way, and shows in a dry run', async () => {
    const model = await startModel();
    try {
        await withFiles(async ({ dir, chatPath }) => {
            const cardPath = join(dir, 'ren.json');
            // The older flat layout, without a `data` object.
            await writeFile(cardPath, JSON.stringify({ name: 'Ren', description: 'Ren is a harbour guard.' }));

            const partWay = await run([chatPath, '--endpoint', model.url, '--model', 'stand-in', '--card', cardPath, '--from', '2', '--slow-every', '0', '--quiet']);
            assert.equal(partWay.code, 0);
            assert.match(model.requests[0].body.messages[1].content, /^CHARACTER CARD\n\[Character: Ren\]\nRen is a harbour guard\./);
            assert.equal(model.requests.length, 2);

            const dry = await run([chatPath, '--card', cardPath, '--dry']);
            assert.equal(dry.code, 0);
            assert.ok(dry.stdout.indexOf('===== card_record: SYSTEM =====') < dry.stdout.indexOf('===== state_update: SYSTEM ====='), 'the card prompt comes first');
            assert.match(dry.stdout, /Dry run: 3 prompt\(s\)/);

            const missing = await run([chatPath, '--card', join(dir, 'nope.json'), '--dry']);
            assert.equal(missing.code, 2);
            assert.match(missing.stderr, /could not be read as JSON/);

            const emptyPath = join(dir, 'empty.json');
            await writeFile(emptyPath, JSON.stringify({ data: { name: 'Ren', first_mes: 'Hello.' } }));
            const empty = await run([chatPath, '--card', emptyPath, '--dry']);
            assert.equal(empty.code, 2);
            assert.match(empty.stderr, /has no description, personality or scenario/);
        });
    } finally {
        model.server.close();
    }
});
