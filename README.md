# Benkei company folder

A company folder: one per company, for working with [Benkei](https://benkei.tech) from Claude Code.

```bash
git clone https://github.com/benkei-ai/benkei-company acme    # one folder per company
cd acme
benkei claude                                                  # the first time it asks for the address and the key
```

- **The key stays in this folder**, in `.env` (git ignores it, mode 600). `benkei` here never
  uses a key from another folder, the shell or `~/.config/benkei`: two folders, two companies.
- **`benkei claude`** starts Claude Code with the plugin of this folder (`plugin/`): the `benkei`
  skill, one skill per harness and a pane on the right with who the key is.
- **`git pull`** updates the instructions, the skills and the plugin.
- **`CLAUDE.local.md`** holds instructions for this company only; it is not pushed.

`benkei` (the command line) must be on the `PATH`.

## Files

| Path | What |
|---|---|
| `benkei-harness.json` | marks the folder as a company folder |
| `CLAUDE.md` | the instructions every company shares |
| `plugin/` | the Claude Code plugin `benkei` (generated from the Benkei repository) |
| `.env` | the address and the key of the company (not in git) |
