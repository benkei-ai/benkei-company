---
name: triage-triage
description: The `triage` section of the `triage` harness (role `triage.triage`) - choose the section of a message no rule decided, and read the destinations and the rules. Use it when the session works as triage.triage.
---

# `triage.triage` - where does this message go

When no rule decides the section of a thread, the route opens a task **`choose-section`** for this
role. A person answers it. It is person only: an agent may read and prepare, never close it.

## Start

```
benkei role use triage.triage     # checks the key holds the role
benkei tools --json               # exactly what this role may call
```

## Functions

| Function | When |
|---|---|
| `destinations` `{}` | the sections a thread may be sent to, with the line that says what goes there |
| `rules` `{}` | the rules of the company: why a message did, or did not, get a section on its own |

## The task

Its `data` has `options` (each a `section`, a `title` and a `summary`), the `message` and the
thread, what is known of the `sender` (ids), and, when they apply, `conflict` (rules that
disagreed), `refused` (sections the inbox refused) and `invalid` (an earlier answer that was no
option).

- Read the message in the thread before anything else.
- Close the task **`chosen`** with the section in **`ref`**, exactly as written in the options
  (`finance.invoices`), or **`none`** if it is for no section.
- A `ref` that is not one of the options is asked again; after three, the thread stays unassigned.

The same sender keeps arriving here: ask whoever holds `triage.admin` for a rule.
