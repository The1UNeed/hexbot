---
layout: ../../layouts/Docs.astro
title: Providers and billing
description: Configure model providers and understand model charges.
---

Hexbot runs the agent. Model providers run the models. You bring provider credentials and the provider bills your account for usage. Hexbot does not include model tokens or pay those charges.

## Add a provider

Open Settings, Providers and choose a provider.

- **Subscription** providers, including ChatGPT or Codex, SuperGrok, and Nous Portal, sign you in through your browser. Follow the provider's sign-in page and enter the displayed code if it asks for one.
- **API key** providers take a key from your account with them. Hexbot saves the key for the daemon. A saved key does not guarantee that your account can use every model in the list; send a short test message after choosing one.
- **OpenAI-compatible server** adds a server you run or rent, such as Ollama, LM Studio, vLLM or llama.cpp. See [Local and self-hosted servers](#local-and-self-hosted-servers).
- Externally managed providers may require credentials configuration on the daemon computer. Follow the setup message shown for that provider.

Credentials belong to the daemon deployment, not to one bot. Every bot on that daemon may use any configured provider. Setup walks you through the first provider and then lets you add more before it asks for a default.

## Default and fallback models

In setup or **Settings → Providers**, choose a **default model** for new bots. You can also choose its **Reasoning** level and turn on **Fast mode** if the model offers it. Fast mode costs more. On the phone, tap the model to see the reasoning levels.

New bots on that model start with those choices, including your primary bot during setup. You can override them when you create a bot. Existing bots keep their settings. Choosing a different default model resets reasoning to the model's usual level and turns off Fast mode.

The optional **fallback** is the model every bot switches to when its own provider is down or rate limited.

When a model request fails partway through a reply, even after the provider's own retries, the bot carries on once with the same model from where it was, without repeating finished steps. If that fails too, or the plan's usage limit was reached or the sign-in refused, the fallback model takes over. Without a fallback, the reply stops and shows the error.

Treat provider keys like passwords. Do not paste them into a chat, a bot persona, or a project file. Hexbot stores credentials in the daemon's private configuration. Replacing a provider key applies to open chats from their next provider request.

## Choose a model

Each bot has a provider and model. The picker lists only providers you have set up, with a short curated list on top. For OpenAI Codex, OpenRouter and local servers it shows the models the provider offers right now; other providers use the catalog that ships with Hexbot. A chat can also carry a temporary model override.

Each bot also has a reasoning level in its Model settings. The list shows only the levels the chosen model supports, for example Low, High and Max for GLM-5.3 Flash. Higher levels think longer before answering and use more tokens. The default is Medium, or the next level up the model supports. Choose it when you create a bot, so the bot's chat starts at that level.

Some models also have a **Fast mode** switch in the same settings: Claude Opus 5.5 on Anthropic, and the ChatGPT models that offer a Fast tier. The same model answers faster and costs more for each token, twice the standard price on Claude Opus 5.5, or more of your ChatGPT plan. It applies to the bot's chat, its rooms and the threads it starts there. Scheduled jobs and the heartbeat keep the standard speed. A model without fast mode shows no switch, and a fallback model runs at its standard speed.

A new model, level or speed applies from the next message, in the chat and in rooms still on the previous one, or on no model of their own because the bot had none when they started. The first reply after a switch rereads the conversation without the provider's prompt cache, so it costs more than usual.

LM Studio lists the models available at its local `/v1/models` endpoint when you open its model picker. Start LM Studio's server before choosing a model. If discovery fails, the daemon's current configured model stays in the list.

## Local and self-hosted servers

Any server with an OpenAI-style API can run your bots: Ollama, LM Studio, vLLM, llama.cpp, LocalAI, or a hosted service that offers one. Start the server and load a model first.

1. Open Settings, Providers, and choose **OpenAI-compatible server**. Setup offers the same row.
2. Give it a name, such as Ollama. The name is how it appears in model pickers.
3. Enter its address as the daemon's computer reaches it. `localhost` means the daemon's computer, even when your app runs elsewhere. Ollama's is `http://127.0.0.1:11434/v1`. If you leave out `/v1`, Hexbot tries it for you.
4. Enter an API key only if the server needs one.
5. Choose **Test** to see the models it lists, then **Add server**.

Saving asks the server for its models, so a server that cannot answer is never saved. The server then shows under Your providers, and every bot can choose its models; the picker asks the server for its current list. You can add as many servers as you like. Each shows whether it answers when you open Providers. Open one to change its name, address, key or context window, or to remove it. Removing a server clears a default or fallback model on it, and bots on it stop answering until you choose another model for them.

The key is kept in the daemon's `.env`, never in `config.yaml`, and is only sent to the address it was saved for: when you move a server to another address, enter its key again. Use HTTPS for a server beyond a network you trust. Local models need the capabilities your task uses, such as tool calling or image input.

Hexbot accepts HTTPS certificates from public authorities. A server on your own network often makes its own instead, and the daemon does not use the certificates your computer trusts. **Test** then stops before it sends your key or anything else, and shows the certificate's SHA-256 fingerprint. If it matches the one your server shows, choose **Trust this certificate**, then save. Hexbot trusts that one certificate, for that address, in every bot. If the server later shows another, bots stop using it until you test it and trust the new one. When the server moves to a certificate from a public authority, open it and choose **Forget certificate**.

Bots send images to a model when the server's model list says it takes them, as llama.cpp does for a model loaded with its vision projector. On llama.cpp, Hexbot also asks each loaded model which reasoning levels its chat template offers, with one-token requests, when you save the server and when a model picker first sees the model. The bot's Model settings then list only those levels, and Off turns thinking off. Other servers keep their own default unless `supports_reasoning` below says otherwise.

### Context window

Tell Hexbot the model's context window when it cannot find out itself. When a chat's context fills, the daemon summarises its oldest part, starting at 75% of the window or later. The reserve defaults to 16,384 tokens and the recent context kept defaults to 20,000 tokens; both are capped at a quarter of the model's window. A model the daemon does not know is assumed to have 32,768 tokens, so a larger model would be summarised far earlier than it needs to be.

Enter the window in the server's **Context window** field. It applies to every model on that server. A `model_overrides` entry for one model, below, takes precedence. The field tells Hexbot the window; it does not change the server's. Ollama loads models with its own default window, which its OpenAI-compatible API cannot change: set `OLLAMA_CONTEXT_LENGTH` where Ollama runs, or a model's `num_ctx` in its Modelfile, and enter the same number here.

### Servers in config.yaml

Servers can also be written into the daemon's `config.yaml`, under `custom_providers`, and changed in Settings like any other. The older single endpoint still works too. Merge these fields into the existing configuration rather than replacing the whole file:

```yaml
model:
  provider: custom
  base_url: http://127.0.0.1:11434/v1
  default: your-loaded-model
  context_length: 32768
```

Replace `your-loaded-model` with an actual model name on that server. `context_length` is sent to that endpoint as `num_ctx` and used for every model there, including fallback models. Refresh provider settings after configuration changes; the chat uses them from your next message.

For a model whose window differs from the rest of its server, use `model_overrides` under the server's id: the part before the slash in a model's `provider/model` value, such as `studio` for `studio/your-loaded-model`, or `custom` for the single endpoint above:

```yaml
model_overrides:
  studio:
    your-loaded-model:
      context_window: 131072
      max_output_tokens: 8192
```

`model_overrides.<provider>.<model>` also accepts `supports_reasoning` and `supports_vision`. A `_default` entry under a provider applies to every model of that provider the daemon has no metadata for. On the custom endpoint, `model.context_length` takes precedence over these window overrides. Project files are never read for this: a `.pi` directory in the workspace does not change how a chat is summarised.

LM Studio's default endpoint is `http://127.0.0.1:1234/v1`. Start its server and load a model before selecting it in Hexbot. Use the LM Studio provider for its model discovery.

Model names, prices, context limits, and availability can change. Check the provider's own pricing page before using an unfamiliar model or enabling long unattended tasks.

## Model credentials and connectors

A model provider generates replies. Web search, Google's and Microsoft's services, Notion, GitHub, and X search are separate [connectors](/docs/tools-and-skills/) with their own credentials and per-bot switches. If a bot can reply but cannot use one of those tools, check its Connectors settings instead of replacing the model key.

## Understand charges

Providers commonly charge for input and output tokens. Tool results, conversation history, memory, and long files can increase input size. A bot that calls many tools may make several model requests for one visible answer.

Hexbot does not add a fee to provider requests. Your provider dashboard is the source of truth for invoices and quotas.

Rooms, private teammate exchanges, delegated subtasks, scheduled jobs, and dreaming can all make additional model requests. Settings, Usage charts token counts and estimated costs over the last day, week, month or quarter, or all time, split by bot, by model, or by where they went (chats, rooms, conversations between bots, scheduled jobs, subagents, heartbeats and dreaming), with your prompt cache hit rate; estimates may differ from provider invoices. Room limits and a daily budget for each bot cap what rooms spend.

## If a provider fails

- Confirm the selected model is available to your account and its quota has not been exhausted.
- For subscription providers, sign in again if the provider reports expired or revoked access.
- For a local server, confirm it is running and reachable from the daemon computer.
- Check the fallback choice when a provider is down or rate limited. It needs its own valid credentials.
- Check tool-specific errors in Connectors when the model itself still replies.

## Remove access

Clear a provider key, or sign out of a subscription provider, in settings to stop new requests through that provider, including requests from open chats. Bots configured for it will need another model before they can reply.
