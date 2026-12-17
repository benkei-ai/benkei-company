---
name: health
description: Work with the `health` harness of one person through the `benkei` command line - read the day (trainings, habits, weight, meals), the week against the goal and the plan, keep the exercise library, mark what was trained set by set, log pains, ratings, runs, weight, meals and habits, and run the processes that prepare a day's training, log what was done and write the weekly review. Use when the person asks what to train today, says what they trained or that something hurts, asks how the week went, wants to log their weight, a meal or a habit, or wants to change their goal, instructions or exercises. Private data of one person; it sends nothing out.
---

# The `health` harness

`health` keeps **one person's** trainings, exercise library, weight, meals and habits. This skill covers
**only what is specific to the harness**. The key, `whoami`, `--json`, exit codes and the rule *confirm before
you write* are in the skill **`benkei`** (`plugin/skills/benkei/SKILL.md`): read it first, at least its
"Harnesses", "Processes" and "Exit codes" sections. Nothing here overrides it.

**Which company you work for is decided by the key of the session, not by this skill.** The harness is
installed only in the person's own company, never in a business company.

**The data is private.** Only the owner of the profile reads it: any other person gets `NOT_THE_OWNER`,
even with a role of the harness. No other harness gets anything. Never copy it into memory, documents, mail or
another harness, and never show it to anyone but the owner.

## Start

```
benkei whoami --json          # roles must include health.owner; note the company
benkei harness use health         # without it the functions below do not exist
```

`cannot reach the gate` (exit 3): the host is stopped. Tell the person; do not start it.

Every function is `benkei harness call <function> '<json>' --json`. Dates are `YYYY-MM-DD`; "today" is in the
profile's time zone. Quantities are read **without guessing**: `"3x12"`, `"20 reps"`, `"45s"`, `"2 min"`,
`"10/leg"` are fine; `"8-12"`, `"AMRAP"` are refused (`INVALID_QUANTITY`): ask the person for one number.
Times are minutes, `"mm:ss"` or `"h:mm:ss"`.

## Functions

Reads (no confirmation needed):

| Function | Input | Gives |
|---|---|---|
| `profile-get` | `{}` | owner and time zone |
| `day` | `{date?}` | trainings, habits, weight and meals of a date (today by default) |
| `week` | `{date?}` | the week of that date against the goal, with the last four weeks |
| `plan` | `{date?}` | the text to read before proposing a day: instructions, goal, library with next amounts, last trainings |
| `goal-get`, `instructions-get` | `{}` | the weekly goal (defaults until set); the person's instructions |
| `exercises` | `{category?, includeArchived?}` | the library (arms, shoulders, legs, core, mobility, cardio) |
| `exercise-history` | `{exercise, limit?}` | the last times an exercise (library id or name) was done |
| `weight-list` | `{from?, to?}` | weights, the last 90 days by default |
| `draft-get` | `{execution}` | the draft of a `prepare-training` run, and its answer |
| `week-note-get` | `{week}` | the note of a weekly review (any day of the week or `YYYY-Www`) |

Writes **inside Benkei only** (say what you will run and wait for a yes):

| Function | Input | Effect |
|---|---|---|
| `goal-set` | `{arms?, shoulders?, legs?, core?, km?, mobilityMin?, setsPerDay?, runsPerWeek?}` | changes only what is given |
| `instructions-set` | `{text}` | the person's instructions; an empty text goes back to the defaults |
| `training-save` | `{training:{date, title?, status?, kind?, exercises:[...], pains?, notes?, feeling?, durationMin?}, id?}` | **replaces** the training of that id (the date by default): read it with `day` first |
| `add-set` | `{date, exercises:[{libraryId, variant?, reps?, durationMin?, distanceKm?, kg?}]}` | the next set of the day, from the library |
| `mark` / `mark-several` | `{training, exercise, done, series?}` / `{training, exercises:[...], done}` | done or not, or up to a series; a whole set at once |
| `pain` | `{training, zone, level (0-10), exercise?, note?}` | appends a pain |
| `rate` | `{training, exercise, rating: too-little\|right\|too-much, comment?}` | a rating |
| `result` | `{training, exercise, durationMin?, distanceKm?, elevationM?, actual?}` | what was really done; marks it done |
| `run` | `{date, km}` | the km of the day's run; `0` unmarks it |
| `exercise-save` | `{id?, name, category, unit?, notes?, active?, next?, perSide?, variant?}` | adds or changes a library exercise |
| `weight-log` | `{date?, kg?, fatPct?, musclePct?, waistCm?, notes?}` | merged with what that day had |
| `meal-log` | `{date?, moment, description, kcal?, proteinG?, carbsG?, fatG?, notes?}` | a meal |
| `habit-save`, `habit-mark` | `{id?, name, hours:[...], active?, since?, until?, notes?}` / `{habit, hour, done, date?}` | a habit; a mark of one hour |
| `habit-to-exercise` | `{habit, category?, apply?}` | the habit ends yesterday and becomes a library exercise |
| `habits-seed` | `{apply?}` | seeds creatine and protein (15:00) |
| `convert-to-sets`, `normalize-quantities`, `exercises-populate`, `exercises-unify` | `{apply?}` | fixes over old data |

`habit-to-exercise`, `habits-seed` and the four fixes **rehearse unless `apply: true`**: run them without
`apply` first, show what they would change, and only after a yes run them with `"apply":true`.

Person only (you cannot run them; see below):

| Function | Why |
|---|---|
| `profile-set` `{timeZone?}` (`Europe/Madrid` or `UTC`) | the first person who calls it becomes the owner; an agent gets `NOT_THE_OWNER` |
| `training-confirm` `{execution, answer: confirm\|reject, training?, note?}` | the person's step of `prepare-training`; an agent gets `PERSON_ONLY` |

For these, write the exact line for the person to run **in their own terminal, never from Claude Code**
(the host refuses inside a Claude Code session):

```
benkei-host admin --as <person> --company <company> harness health <function> --file <path>
```

After a yes you may write the JSON input into `<path>`; show it to the person.

## Processes (routes)

Three strict routes, each one a task of the harness. **There are no `...-start` functions**: a route is
started with `benkei routes start health <route> --input '<json>'`, which a person does today (a key gets
`FORBIDDEN`). Give the person the line. You may then follow it with `benkei routes get <id>` and
`benkei routes advance <id>` (`benkei harness use health` first), as the base skill says.

| Route | Input | Steps (run by routes, not by you) | Ends |
|---|---|---|---|
| `prepare-training` | `{date?, proposal?}` | `training-propose` -> **`training-confirm`, person only** -> `training-commit` | `saved`, `rejected`, `nothing-to-propose` |
| `log-training` | `{date?, report?, entries:[{exercise, done?, series?, reps?, durationMin?, distanceKm?, elevationM?, kg?, actual?, rating?, comment?}], pains?:[{zone, level, exercise?, note?}]}` | `training-log` -> `training-log-summary` | `logged`, with a summary |
| `weekly-review` | `{week?}` (the last full week by default) | `week-collect` -> `week-note` | `reviewed`, with the note |

- **The person's step.** `prepare-training` opens the task `confirm-training` for the role `health.owner`
  and waits. Say that it is open and who holds it, show the draft (`draft-get {"execution":"<id>"}`), and
  never close it. The person answers with `training-confirm` (line above) and closes the task; then the
  route can be advanced. Advancing before an answer fails with `NOT_ANSWERED`: wait.
- A `proposal` you bring may use **only exercises of the library** (`LIBRARY_EXERCISE_NOT_FOUND`
  otherwise). Without one, the harness proposes by its rules (least recent first, a group worked yesterday
  rests, an exercise with pain 4 or more in the last 7 days is left out).
- For `log-training` **you** turn the person's free text into `entries` and `pains`; put their words in
  `report`. Show the entries before giving the start line.

## Errors and what to do

| Code | What you do |
|---|---|
| `NOT_THE_OWNER` | The caller is not the owner. Stop; do not look for another way to the data |
| `NO_PROFILE` | Nobody ran `profile-set`: give the person the line for it |
| `PERSON_ONLY` | Only the person: give them the `benkei-host admin` line |
| `TRAINING_CHANGED`, `CONFLICT` | Something changed in between: read again (`day`) and repeat once |
| `INVALID_QUANTITY`, `INVALID_TIME` | Ask the person for a plain number or time; never guess one |
| `INVALID_*` (date, week, hour, rating, pain, category, ...) | Fix the input |
| `TRAINING_NOT_FOUND`, `EXERCISE_NOT_FOUND`, `SERIES_NOT_FOUND`, `LIBRARY_EXERCISE_NOT_FOUND`, `HABIT_NOT_FOUND` | Check the id with `day` or `exercises` |
| `HOUR_NOT_DUE` | That habit is not due at that hour: check its `hours` |
| `DRAFT_NOT_FOUND`, `DRAFT_ANSWERED`, `NOT_ANSWERED`, `BAD_STATE` | Look at the run with `benkei routes get <id>`; tell the person |
| `NOTE_NOT_FOUND` | No review for that week yet |

## Recipes

- **"What do I train today?"** -> `plan` and `day` -> give the person the line to start `prepare-training`
  (with your `proposal` if they asked for one) -> show the draft -> they confirm or edit with
  `training-confirm` and close `confirm-training` -> `benkei routes advance <id>` -> `day`.
- **"Two rounds of squats, ran 5.8 km in 33:10, knee a bit sore"** -> `day` to find the exercises ->
  build `entries` and `pains` -> show them -> the person starts `log-training` -> read its summary.
  For one quick mark, `mark`, `result` or `pain` after a yes is enough.
- **"How did the week go?"** -> `week`, or `week-note-get` if a review exists; for a new note, the person
  starts `weekly-review`.
- **"I weigh 78.4 today"** -> after a yes, `weight-log {"kg":78.4}`.
- **"Took the creatine"** -> `day` for the habit and hour -> after a yes, `habit-mark`.
- **"Run 20 km a week from now on"** -> `goal-get` -> after a yes, `goal-set {"km":20}`.

## What it cannot do

- It sends nothing out and reads no free text with a model: the language is yours, the harness takes
  structured input.
- It does not give medical advice. A pain is recorded, not diagnosed; for a serious one, say to see a
  professional.
- No one but the owner can read the data, and it cannot be handed to another owner.
- Time zones other than `Europe/Madrid` and `UTC`; screens; the import of the old `salud` data (not built).

## Never

Show or copy the person's health data to anyone else or any other place; guess a quantity; close the
`confirm-training` task or answer a draft for the person; run `benkei-host` yourself; print a secret file;
create agents, keys or identities; run `cargo`, Docker or the host; touch production. Full rules: the
skill `benkei` and the workspace `CLAUDE.md`.
