# rig-claude-plugin

A Claude Code plugin that shows [rig](https://github.com/AindriuB/rig)'s tasks
and workflow in a pane beside the chat. rig keeps tasks, findings and notes for
a branch-per-task workflow; this plugin, `rig-tasks`, draws them so you can see
where the work stands without running commands.

The pane is read-only. It runs `rig` with `--json` and redraws every 20
seconds, after any Bash command that runs `rig`, and when you press `r`.

## Views

- **Tasks** (`1`): the task tree from `rig task list --tree`, each task coloured
  by the kind of state it is in, with open findings, its PR and what it waits
  on. Tasks waiting on a person are pinned at the top. Finished tasks are
  hidden until you press `f`.
- **Next** (`2`): what `rig next` says is ready, split into work waiting on you
  and work ready for agents, with the moves each task can take.
- **Workflow** (`3`): every state with its task count, who acts and what
  happens next, and every move with its conditions.
- **Task** (`4`): one task in full: its states so far, the moves it can make
  and what blocks them, dependencies and children, description, acceptance
  criteria, owned files, findings and history.

Click any task name to open it.

## Install

You need `rig` on your `PATH`. At the prompt of a Claude Code terminal session:

```
/plugin install rig-tasks --marketplace AindriuB/rig-claude-plugin
```

Answer `y` to add the marketplace, then choose a scope. From a shell:

```bash
claude plugin install rig-tasks --marketplace AindriuB/rig-claude-plugin
```

In the desktop app, where `/plugin` does not run: click + next to the prompt
box, then Plugins, Add marketplace with `AindriuB/rig-claude-plugin`, then
Add plugin.

## Use

The pane opens by itself when the session's folder holds rig tasks. Otherwise:

- `/rig-tasks [path]` opens the pane, optionally pointed at another repository.
- `/rig-task <task>` opens one task by id, short id or slug.

## Develop

```bash
claude plugin validate .
claude plugin test .
```

To run it from this folder in a session: `claude --plugin-dir .`

## License

Apache License 2.0. See [LICENSE](LICENSE).
