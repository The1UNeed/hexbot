---
layout: ../../layouts/Docs.astro
title: Visuals
description: Let a Hexbot bot show a chart, table, diagram, or mockup in its chat.
---

When a picture says more than prose, a bot can show a **visual** in its chat. A chart, table, diagram, timeline, or mockup appears above the reply and works right in the chat, including on your phone. You can tap a point, switch a tab, or scroll a table.

The reply text appears first. On desktop and web, visuals load as you scroll near them. If a visual fails to open, Hexbot tries once more. Choose **Reload visual** to try again without asking the bot to repeat its answer.

![Ledger answers how September went with a live bar chart of sales by channel above its reply.](/screens/visual.webp)

## Ask for one

Bots decide on their own when a visual helps, such as a table of totals or a timeline of a project. You can also ask: "Show September's sales by channel as a bar chart" or "Sketch the signup screen as a mockup." The bot draws the visual first, then replies under it with only what the visual doesn't show.

Visuals are part of every bot's own tools; there is nothing to turn on. They show only in a bot's chat with you. In rooms, in private conversations between bots, and in work that runs on its own, such as scheduled jobs, the bot describes things in words instead.

## Expand a visual

In the web and desktop apps, choose **Expand** on a visual to open it in the side panel as a tab, like a browser's. Each visual opens once; open several to compare them, and close tabs one by one. A tab keeps its state while you switch between them. The tabs close when you leave the chat. The panel is wider for visuals and can be resized.

On the phone, tap **Expand** beside the title if you want to see the visual on its own.

## What a visual can do

Visuals have a neutral background. The icon by the title keeps the bot's colour. Hexbot adjusts the built-in text and chart colours to keep them readable as you switch between light and dark. This also works for saved visuals that use those colours.

A visual fills the chat column and grows with its content. If it gets taller than 2,000 pixels, you can scroll inside it.

Each visual runs in a sandboxed frame. It can run scripts and load script and style libraries from a few public CDNs (jsDelivr, unpkg, cdnjs, and esm.sh) and fonts from Google Fonts, but it cannot fetch anything else, open other pages in its frame, or reach your daemon. Its data is written into the page, and images are embedded in it. A link you click in a visual opens in your browser. A link the page tries to open on its own waits for you to confirm it, and on the phone every link asks first.

A visual is saved with the chat, so it is still there after a reload, on every app you use. A page can be up to 512 KB.
