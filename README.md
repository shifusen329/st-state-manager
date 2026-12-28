# State Ledger

A SillyTavern extension that keeps a structured record of the story's current state outside the model and puts it into the prompt on every turn.

Smaller models lose track of things within a single chat: where everyone is, who is holding what, what was just agreed. They do this even when the fact is two messages back and well inside the context. State Ledger reads each turn, records what changed, and states the result plainly near the end of the prompt, where the model attends to it.

> **Status: early.** The ledger logic is covered by tests. The extension has not yet been run inside SillyTavern, and extraction has not yet been measured against a real model. See [Before you rely on it](#before-you-rely-on-it).

## What it tracks

The ledger has three layers, split by how fast their content changes.

| Layer | Changes | Holds |
| --- | --- | --- |
| Moment | Most turns | Posture, the spot each character occupies, contact, restraint, the position of every pair of characters relative to each other, what is happening, what is waiting for an answer |
| Scene | On a scene change | Place, spot, day and time, weather, who is present, fixtures, things that are armed or ongoing |
| World | Rarely | Cast (including unnamed characters), items and who holds them, relationships, who knows what, goals and plans, settled outcomes, places, facts |

A pose that is not stated again within a few messages is dropped, not repeated. If someone moves and their position relative to another character is not restated, that pair is shown as "position not established". A stale position would be believed; a missing one is only missing.

## What goes into the prompt

Two blocks. The first sits near the end of the prompt and is rebuilt every turn:

```
[Current state. This overrides earlier messages.]
Just changed: Ren stepped off the stairs toward Mara.
Scene: Cellar, by the stairs. Day 1, dusk. Present: Mara, Ren.
Here: one crate, a lantern, lit.
Active: tripwire across the top stair.
Mara: Sitting, on the crate. Has: knife (in her boot).
Ren: Standing. Has: brass key.
Position: Ren is in front of Mara, facing them. They are a few steps apart, not touching.
Mara toward Ren: wary truce. Agreed: no weapons drawn until the tide turns.
Waiting on: Ren asked Mara for the password; she has not answered.
```

The second sits higher up and changes rarely:

```
[Story record]
Mara: Smuggler. Looks: red hair, scar on chin.
Ivo: Fence. Now: at sea aboard the Gull.
Harbour: Port. Ten minutes downhill from the cellar.
Known to Mara; not known to Ren: the password is "low water".
Open: get through the harbour gate (goal, Mara).
Already happened: Mara picked the cellar lock without being seen.
Fact: the tide turns at midnight.
```

Both have a token limit. Position lines are never cut.

## How it stays current

- **Before every generation**, the extension reads the messages the ledger has not seen, normally the previous reply and the message you just sent, and updates the ledger. Reading your message first matters: most state changes are in it, and the reply that gets them wrong is the very next one.
- **One extra model call per turn.** A second call updates the story record on a scene change and every few turns.
- **Swipes and regenerations cost nothing**: the turn before the reply is already read.
- **Hidden messages still count.** If you hide old messages to save context, what they established stays in the ledger, and a rebuild reads them too. This is where the ledger helps most: it carries what the model can no longer see. SillyTavern's own notices and `/comment` messages are ignored.
- **Edits and deletes are picked up on their own.** What was read is stored on the messages with a fingerprint of their text; when the text changes, that stretch is read again.
- **The model never rewrites the ledger.** It fills in a form saying what changed. Code turns that into operations, checks every one, and refuses what does not fit, such as an unknown character or contact between two people recorded as across the room from each other.

## Installation

In SillyTavern, open **Extensions → Install extension** and paste:

```
https://github.com/shifusen329/st-state-manager
```

Requires SillyTavern 1.20.0 or later.

## Usage

Open **Extensions → State Ledger** for the settings. The ledger itself opens from the **Open ledger** button there, from the wand menu, or with `/ledger`.

In the panel you can:

- see both blocks exactly as they go into the prompt;
- correct any value. A correction to the World layer is pinned, so later reading cannot undo it. Poses and scene values are corrected but not pinned, because they are meant to change;
- set or forget the position of a pair;
- read new messages now, rebuild the ledger from the whole chat, or clear it.

For a chat that already has history, the ledger starts from the last few messages. Use **Rebuild from whole chat** to read all of it; that takes one model call per turn.

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Model that reads the chat | The current chat model | Or a connection profile. A separate model avoids reprocessing the whole prompt on local backends that keep a single cache. |
| Turn off thinking for this model | Off | Connection profiles only. See [Thinking models](#thinking-models). |
| Current state: depth | 1 | Messages from the end of the chat |
| Current state: token limit | 500 | 0 for none |
| Story record: depth | 4 | |
| Story record: token limit | 700 | 0 for none |
| Forget a pose after this many messages | 8 | 0 keeps poses until they change |
| Update the story record every N turns | 8 | Also happens on every scene change |
| Most messages read in one go | 4 | Caps the cost of the first turn on a long chat |

### Thinking models

Reading the chat is form-filling. A model that thinks first spends time and tokens on it and gains nothing, so thinking is best switched off for the model that reads.

With a connection profile chosen as the reading model, tick **Turn off thinking for this model**. The ledger's requests then carry these body fields, and nothing else you send through that profile is affected:

```yaml
chat_template_kwargs:
  enable_thinking: false
  reasoning_effort: off
```

Chat templates disagree on the name of the switch, so both are sent; a template ignores the one it does not know.

- **Where it works:** Chat Completion profiles whose backend passes `chat_template_kwargs` to the template, such as llama.cpp, vLLM and TabbyAPI. Leave it off for services that reject unknown fields.
- **Your profile's own additional parameters are kept.** These fields are added after them.
- **Not with "The current chat model".** SillyTavern gives an extension no way to add body fields to a request made through the current connection. Create a profile for the same model and choose that.
- **Not with Text Completion profiles.** They send a finished prompt, so there is no chat template for the fields to reach.

### Slash commands

| Command | Does |
| --- | --- |
| `/ledger` | Opens the panel |
| `/ledger-show part=near\|far\|json` | Returns that part of the ledger as text |
| `/ledger-set path=cast.mara.role smuggler captain` | Corrects one value |
| `/ledger-rebuild` | Reads the whole chat again; asks first |

Paths look like `cast.<id>.role`, `moment.chars.<id>.posture`, `items.<id>.holder`, `relations.<a>><b>.stance`, `scene.time`. The panel lists the path of every value.

## What it does not fix

Repetition, the model writing your character's actions, and leaked template tokens are not state, and a ledger does not help with them. A fixed line about narration ("Narrate in second person") can be added in the settings.

## Before you rely on it

Whether this helps depends on whether your model can fill in the form correctly. Check that with the replay tool, which runs a saved chat through extraction turn by turn against any OpenAI-compatible endpoint and prints what would have been injected:

```
node tools/replay.mjs "path/to/chat.jsonl" --endpoint http://localhost:11434/v1 --model your-model --show 63
```

It reports how many operations the ledger refused and how many answers it could not read. `--dry` prints the prompts without calling a model, `--no-thinking` sends the same fields as the setting above, and `--help` lists the options.

Expectations can be checked automatically with `--fixtures file.json`:

```json
[
    {
        "file": "part of the chat's file name",
        "name": "moved to the wall",
        "at": 63,
        "near": ["wall"],
        "not_near": ["on the bed"],
        "far": [],
        "ledger": { "moment.chars.mara.posture": "^standing$" }
    }
]
```

`at` is a message number; the check runs on what would be injected before the reply to it. Entries are regular expressions, matched without regard to case.

Chat logs are private. Keep them out of the repository; `reference/` is ignored by git for this purpose.

## Development

```
npm test
```

runs the tests with Node's built-in runner. There are no dependencies.

| Path | Holds |
| --- | --- |
| `src/ledger.js` | The state, the operations and the rules |
| `src/render.js` | The two prompt blocks |
| `src/extract.js` | The forms, the prompts and the conversion to operations |
| `src/session.js` | Where operations are stored in a chat, and how a chat is brought up to date |
| `src/panel.js` | The panel |
| `index.js` | The SillyTavern side |
| `tools/replay.mjs` | The replay tool |

`src/` has no SillyTavern dependencies, which is what lets the replay tool and the tests run the same code as the extension.

## Data

- Operations are stored in each chat's messages, under `extra.state_ledger`.
- Pins are stored in the chat's metadata.
- Settings are stored with SillyTavern's extension settings.

**Clean extension data** removes the settings and what is stored in the chat that is open. It cannot reach your other chats; open one and use **Clear this chat** in the panel to remove its ledger.

## License

[MIT](LICENSE)
