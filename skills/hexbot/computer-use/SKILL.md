---
name: computer-use
description: "Work on a computer's desktop, the bots' shared one first: look, act, look again; hand over when stuck."
version: 3.1.0
author: Hexbot
license: MIT
---

# Computer Use

With Computer Use on, you have a `computer_use` tool. The Computers block in
your prompt lists the computers you work on and which has a desktop you may
use; name one
in `computer`, or leave it out for the first. Most often it is `vm`, the
computer your bots share: a Linux desktop (Ubuntu with Xfce, Firefox and a
terminal) in a [Cua](https://cua.ai) sandbox. It is not the user's computer
and not your workspace. Files you make there stay there unless you move them.

On the user's own computers (`host`, or `device:…`) the screen is theirs:

- In your private chat, if the user names a paired computer whose desktop
  is missing from your Computers list, check `hexbot_devices` with
  `action="list"`. If it shares a screen, request a screenshot with that
  exact `device:…` ID. Hexbot asks the user for access. A one-time
  approval covers only that read. Stop on denial and never switch to
  a different computer.
- The first time you act in an app, the user is asked to allow it, for the
  conversation or always. Say what you are about to do before you start, and
  stop if they don't allow it.
- Terminal apps and Hexbot never take your input, and `shell` and `open`
  are refused there. Run commands with bash and `computer` set to that
  computer instead; launch an app by name rather than opening a file.
- Clicks, scrolls and drags need a `coordinate`. Without a window ID,
  typing and keys go to the focused window and take no coordinate.
  Click the field first. Apps with a
  terminal of their own such as Docker Desktop, editors and IDEs such as
  VS Code, coding agents such as Claude or Codex, script and automation
  apps such as Script Editor or Automator, launchers, remote desktops and
  a browser's developer tools take no input: edit files and run commands
  with bash.
- System shortcuts are refused there: the Windows or Super key (which Cmd
  is on a computer that isn't a Mac), Spotlight, run boxes and Task
  Manager's keys. On Windows and Linux, copy and paste use Ctrl; open apps
  with launch by name.
- Take a screenshot of that computer before pointing at it, and again after
  its screen changes.
- Type text without line breaks, then press Return as its own key.
- Never open Hexbot or Hex Connect, in any app or browser.
- A user's computer is online only while Hexbot is open there. If the tool
  says it is offline, tell the user rather than retrying.
- Leave their windows as you found them, and never type a password you were
  not given.

## Windows and displays on a Mac

Use `windows` on the chosen Mac to find window and display IDs and their
positions. Take a `screenshot` with one ID and repeat that ID on each
action. After a change, take a fresh screenshot or use `capture_after=true`.

- With `window_id`, a covered window stays in the background. Use
  `coordinate` in its screenshot to `click` a button, `type` at a text
  field's selection or `scroll` one page, where Accessibility supports it.
  Never send unscoped keys or clicks as a fallback. If the user wants to
  keep working in front, ask before raising the window.
- Use `raise_window` with `window_id` to bring it forward. To reposition it,
  use `move_window` with `window_id` and the new top left in `coordinate`.
  Only this action uses global screen points from `windows`. Displays to
  the left or above the main one can have negative positions.
- With `display_id`, use pointer actions in that display's screenshot.
  To drag a visible window, start `drag` on a clear part of its title bar
  and set `to_coordinate` on the same display. Check the result.

## The bots' computer

Every bot shares it with the others and with the user, and it keeps
whatever anyone left open: Firefox tabs, windows, selected text, a page
halfway down. What is on the screen when you start is usually earlier
work, not someone using the computer now, so it is never a reason to wait,
skip a task or report the computer as busy. Bots take turns one action at
a time: while another bot acts, the daemon makes your action wait its
turn, so you never have to check whether the computer is free. The screen
can still change between your actions, so look before each step.

Do your work in a new tab or window of your own (ctrl+t in Firefox), and
leave the tabs and windows already there as they are unless the user asks.
Don't close, reload or type into another bot's page. The user can watch the
screen live in the Computer tab, where each bot's cursor shows its face,
and can click and type there while you work, so the screen can change under
you then too. They can also pause the bots. While paused, your actions are
refused: wait until they resume, then look again before you continue.

## The loop

1. **Look.** `computer_use(action="screenshot")`. Coordinates in every other
   action are pixels in the latest screenshot (its long edge is at most
   1200 px), so take a new one whenever the screen may have changed.
2. **Act.** One step: `click`, `double_click`, `right_click`, `type`, `key`,
   `scroll`, `drag`, `move`.
3. **Check.** Look again, or pass `capture_after=true` to get the screenshot
   with the action's result.

```
computer_use(action="open", url="https://example.com")
computer_use(action="screenshot")
computer_use(action="click", coordinate=[612, 340], capture_after=true)
computer_use(action="type", text="hello")
computer_use(action="key", keys="enter")
computer_use(action="key", keys="ctrl+l")
computer_use(action="scroll", direction="down", amount=5, coordinate=[600, 400])
computer_use(action="drag", coordinate=[100, 200], to_coordinate=[400, 200])
```

Typing goes to the focused window. Click the field first, and check that it
has focus before you type anything long.

## Shortcuts worth taking

- `open` with a URL or a file path opens it in the right app.
- `launch` starts an app by name, such as `firefox` or `xfce4-terminal`.
- `windows` lists open windows when the screen is cluttered.
- `shell` runs a command on that computer (30 s limit): install a package,
  download a file, read what a page saved. It is faster than driving a
  terminal window, and it never touches the user's computer.
- `wait` pauses up to 30 seconds while a page loads.

## When to stop and ask

- A sign-in, a payment, a CAPTCHA, or anything the user's rules say to ask
  about: tell the user what you need. They can do it on the screen while you
  wait, pausing the bots if they want it to themselves.
- The same step fails twice: say what you see instead of trying a third time.
- The computer is off or still starting: the first start downloads it, which
  can take a few minutes. Wait, then look again.
