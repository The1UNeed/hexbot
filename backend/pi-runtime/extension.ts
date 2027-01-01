/** Hexbot's frozen session tools and approval bridge. Pi owns the agent loop. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, lstatSync, readlinkSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname, basename, relative, sep, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createBashTool, createReadTool, createWriteTool, createEditTool, createGrepTool, createFindTool, createLsTool, createLocalBashOperations } from '@earendil-works/pi-coding-agent';
import {credentialPolicy, fold, isolatedCommand, isolationAvailable, policyRegex, policyRoots, userHomes, managedRuntimeRoots, outsidePaths, requireSupportedExecution, WINDOWS_ISOLATION_UNAVAILABLE, privateKeyName, probeIsolation, readDenied, secretFileName, gitDirectory, SCAN_REASON, SCAN_FILE_REASON, within, workspaceProtected, type WorkspaceScan, lockedGit, scanFailureReason} from './isolation.ts';
import {commandPolicy, unreadable} from './command-policy.ts';
import { registerAcp } from './acp.ts';
import { trustServer } from './server-certificate.ts';
import { lazyStream } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';

/** A request in fast mode: Anthropic's `speed`, ChatGPT's priority tier (its Fast). Other APIs are unchanged. */
export function fastPayload(api: string | undefined, payload: any): any {
  if (api === 'anthropic-messages') return {...payload, speed: 'fast'};
  if (api === 'openai-codex-responses') return {...payload, service_tier: 'priority'};
  return payload;
}

/** A chat this large is summarised before a reply that would reread all of it uncached. */
export const COLD_CHAT_TOKENS = 100_000;
// Saving an uncached read is optional. Bound the wait when the chat fits.
export const COLD_CHAT_SUMMARY_MS = 20_000;
const COLD_CHAT_INSTRUCTIONS = 'Keep the entire summary under 400 words, including any previous summary. Prioritise open requests, user constraints, decisions, blockers and the precise references needed to continue. Merge duplicates and drop obsolete details, logs and completed work that no longer matters.';
/**
 * Failures the same model hits again at once: a used-up plan or quota, a
 * sign-in the provider refused, or Hexbot stopping the request. A run that
 * fails this way goes straight to the fallback model.
 */
const PERSISTENT_PROVIDER_ERROR = /usage ?limit|quota|billing|credit balance|insufficient|unauthori[sz]ed|forbidden|authentication|api key|sign in again|\b40[123]\b|(?:provider request|provider authentication|turn was) interrupted/i;
/** For models whose cache lifetime Pi does not know, longer than providers keep one by default. */
const UNKNOWN_CACHE_SECONDS = 24 * 60 * 60;

/**
 * Whether `model`'s provider cache of this conversation has expired since it
 * was last used. Each model has its own, so a fallback's reply leaves this
 * one's as old as it was. A model not used here yet goes by the latest request
 * of any, so choosing one mid-conversation does not summarise it. Takes every
 * entry, not the branch: a recalled message's request used the cache too. A
 * failed or stopped request counts only if the provider had read the prompt.
 * Hexbot never asks for Pi's long retention.
 */
export function cacheExpired(entries: any[], model: any, now = Date.now()): boolean {
  let used = 0;
  let any = 0;
  // Whether the latest model switch or reply was this model's. Pi keeps warm
  // only the model in use, and may save that under the provider's own name.
  let current = false;
  for (const entry of entries) {
    let at = 0;
    if (entry.type === 'model_change') current = entry.provider === model?.provider && entry.modelId === model?.id;
    else if (entry.type === 'usage' && entry.kind === 'cache_warm') at = Date.parse(entry.timestamp);
    else if (entry.type === 'message' && entry.message.role === 'assistant') {
      const {stopReason, usage, timestamp, provider, model: id} = entry.message;
      const read = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
      if (read > 0 || !['error', 'aborted'].includes(stopReason)) at = timestamp;
      current = provider === model?.provider && id === model?.id;
    }
    any = Math.max(any, at);
    if (current) used = Math.max(used, at);
  }
  const last = used || any;
  return last > 0 && now - last > (model?.promptCache?.short ?? UNKNOWN_CACHE_SECONDS) * 1000;
}

export const FILE_TRANSPORT_LIMIT = 1024 * 1024;
const FILE_SIZE_ERROR = 'Restricted write/edit exceeds the 1 MiB transport limit (about 767 KiB of file data). Use a command for larger files.';
export function fileRequestTitle(args: any): string {
  const title = '__HEXBOT_TOOL__' + JSON.stringify({name:'hexbot_pi_file', args});
  // Exactly rpc-mode.js's input record; undefined placeholder/timeout disappear.
  const record = {type:'extension_ui_request', id:randomUUID(), method:'input', title};
  if (Buffer.byteLength(JSON.stringify(record),'utf8') > FILE_TRANSPORT_LIMIT) throw new Error(FILE_SIZE_ERROR);
  return title;
}
function fileOperations(ctx: any, callId: string, tool: string, target: string, snapshot: any, create = false) {
  let opened: {bytes: Buffer, parent: string[], version: string} | undefined;
  const checked = (path: string) => { if (path !== target) throw new Error('The file changed after it was checked. Try again.'); };
  const request = async (operation: string, extra: any = {}) => {
    const title = fileRequestTitle({operation, path:target, callId, snapshot, ...extra});
    // Do not forward AbortSignal: RPC must settle before Pi releases its file
    // mutation queue. Its pinned tools check cancellation after every await.
    const raw = await ctx.ui.input(title);
    if (!raw) throw new Error('File action interrupted');
    const reply = JSON.parse(raw);
    if (reply.error) throw new Error(reply.error);
    if (!reply.result) throw new Error('The private file bridge is unavailable.');
    return reply.result;
  };
  return {
    // Parent creation belongs inside the single anchored Rust transaction.
    mkdir: async () => {},
    access: async (path: string) => {
      checked(path);
      const result = await request('edit_open');
      if (typeof result.content !== 'string' || typeof result.version !== 'string' || !/^[0-9a-f]{64}$/.test(result.version) || !Array.isArray(result.parent) || result.parent.length !== 2 || !result.parent.every((value: any) => typeof value === 'string' && /^\d+$/.test(value))) throw new Error('Invalid private file reply');
      const bytes = Buffer.from(result.content,'base64');
      if (bytes.toString('base64') !== result.content) throw new Error('Invalid private file reply');
      opened = {bytes, parent:result.parent, version:result.version};
    },
    readFile: async (path: string) => {
      checked(path);
      if (!opened) throw new Error('The private file bridge is unavailable.');
      return opened.bytes;
    },
    writeFile: async (path: string, content: string) => {
      checked(path);
      if (tool === 'edit' && !opened) throw new Error('The private file bridge is unavailable.');
      const parent = opened?.parent, version = opened?.version;
      opened = undefined;
      // The daemon refuses the edit if the file changed since it was opened.
      const result = await request(tool === 'edit' ? 'edit_commit' : 'write', {content:Buffer.from(content,'utf8').toString('base64'), ...(create ? {create} : {}), ...(parent ? {parent, opened:version} : {})});
      if (result.success !== true) throw new Error('Invalid private file reply');
    },
  };
}

/**
 * What a bot-to-bot thread frozen before `clarify` took `to` is told once,
 * after the message, so the cached prefix stays: its questions for the bot
 * that messaged it go in its reply, not on a card that notifies the user.
 * Null where `peer` is no bot, the thread's `clarify` takes `to`, or `entries`
 * (what the model still reads) already hold the note.
 */
export function peerNote(peer: unknown, tools: any[], entries: () => any[]): string | null {
  if (typeof peer !== 'string' || !peer) return null;
  const clarify = Array.isArray(tools) ? tools.find(tool => tool?.name === 'clarify') : undefined;
  if (!clarify || clarify.parameters?.properties?.to) return null;
  // Read only for an old bot thread: a chat's history is not walked on every turn.
  if (entries().some(entry => entry?.type === 'custom_message' && entry.customType === 'hexbot_peer')) return null;
  return `When you need something from @${peer}, the bot that messages you here, ask it in your reply and end your turn: it answers in this conversation. Use clarify only for what the user alone can answer, as it shows the user a card and notifies them.`;
}

/** A call that shows the user a card in the chat: a question, a draft, a sign-in or a plugin. */
function showsCard(tool: string, input: any): boolean {
  const action = input?.action;
  return tool === 'clarify'
    || ((tool === 'hexbot_mail' || tool === 'hexbot_messages') && action === 'draft')
    || ((tool === 'hexbot_vault' || tool === 'hexbot_passwords') && action === 'ask')
    || (tool === 'hexbot_vault' && action === 'ssh')
    || (tool === 'hexbot_plugins' && (['install', 'enable', 'setup', 'remove'].includes(action)
      || (action === 'disable' && Boolean(input.bot || input.bots || input.all_bots))));
}

export default function hexbot(pi: any) {
  probeIsolation();
  const config = JSON.parse(readFileSync(process.env.HEXBOT_SESSION_CONFIG!, 'utf8'));
  let currentContext: any;
  pi.on('session_start', async (_event: any, ctx: any) => {
    currentContext = ctx;
    // --tools also filters deferred registrations in Pi 1.0.1. Select the
    // frozen declarations here so later MCP registrations remain callable.
    if (!Array.isArray(config.restricted) && config.mcpServers?.length) {
      pi.setActiveTools([...config.tools.map((tool: any) => tool.name), ...wrapped, 'codemode']);
    }
  });
  registerAcp(pi, config, async (name: string, args: any) => {
    if (!currentContext) throw new Error('Pi session context is unavailable');
    const raw = await currentContext.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name, args}));
    if (!raw) throw new Error('Provider request interrupted');
    const reply = JSON.parse(raw);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  });
  // Pi resolves auth before its header hook, and Codex then rebuilds Authorization.
  // Pass the daemon's current token into the native stream itself. Refresh tokens
  // stay in the daemon; the transcript and native transport options pass through.
  const nativeProviders = builtinProviders();
  for (const [provider, api] of [
    ['openai-codex', 'openai-codex-responses'],
    ['anthropic', 'anthropic-messages'],
    ['xai', 'openai-responses'],
  ]) {
    const native = nativeProviders.find((item: any) => item.id === provider)!;
    pi.registerProvider(provider, {api, streamSimple(model: any, context: any, options: any = {}) {
      return lazyStream(model, async () => {
        // A run stopped before it began still gets here; it needs no sign-in.
        if (options.signal?.aborted) throw new Error('The turn was interrupted');
        if (provider === 'xai') {
          const auth = JSON.parse(readFileSync(process.env.PI_CODING_AGENT_DIR + '/auth.json', 'utf8'));
          if (auth.xai?.type !== 'oauth') return native.streamSimple(model, context, options);
        }
        if (!currentContext) throw new Error('Provider authentication is unavailable');
        const raw = await currentContext.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_provider_auth', args: {provider: provider === 'xai' ? 'xai-oauth' : provider}}));
        if (!raw) throw new Error('Provider authentication interrupted');
        const reply = JSON.parse(raw);
        if (reply.error) throw new Error(reply.error);
        const headers = reply.result?.headers ?? {};
        const apiKey = headers['x-api-key'] || headers.authorization?.replace(/^Bearer /, '');
        if (!apiKey) throw new Error('Provider authentication returned no token');
        return native.streamSimple(model, context, {...options, apiKey, headers: {...options.headers, ...headers}});
      }, undefined, options.signal);
    }});
  }
  let fallbackUsed = false;
  let recovered = false;
  // What the run's latest failed model request said, for agent_before_settle.
  let lastError: string | undefined;
  let iterations = 0;
  let limitReached = false;
  const maxTurns = Number(config.maxTurns);
  // Pi needs a result for every tool before it can do more work. Leave the
  // dialog open and append its answer after a complete batch of tool results.
  // Only the daemon's safe Vault result crosses this bridge, never form data.
  type Card = {key: string, label: string, question: boolean, stopped?: boolean, reply?: {text: string, isError: boolean}};
  const cards = new Map<string, Card>();
  const stopInProgress = () => [...cards.values()].some(card => card.stopped);
  let cardNumber = 0;
  let dialogs = new AbortController();
  let wakeForCard: (() => void) | undefined;
  async function readCard(ctx: any, title: string, card: Card) {
    const {signal} = dialogs;
    try {
      const raw = await ctx.ui.input(title, undefined, {signal});
      if (raw === undefined) {
        // Stop cancels dialogs before Pi receives the abort.
        card.stopped = true;
      } else if (card.question) {
        card.reply = {text: raw, isError: false};
      } else {
        const {result, error, stopped} = JSON.parse(raw);
        card.stopped = stopped;
        if (stopped && result === undefined && !error) return;
        card.reply = {text: error ?? JSON.stringify(result), isError: !!error};
      }
    } catch {
      card.reply = {text: 'Could not read the card response.', isError: true};
    } finally {
      // Stop sends accepted saves one by one, then aborts Pi. Only the
      // abort can wake a parked turn once that drain has started.
      if (!signal.aborted && !card.stopped) wakeForCard?.();
    }
  }
  function askOnCard(ctx: any, name: string, args: any, id: string) {
    const question = name === 'clarify';
    const key = JSON.stringify([name, args]);
    const existing = [...cards.values()].find(card => card.key === key);
    if (existing) throw new Error(`${existing.label} is already pending. Do not ask again.`);
    const cardId = randomUUID();
    const label = `${question ? 'Question' : 'Vault request'} ${++cardNumber}`;
    const card: Card = {key, label, question};
    cards.set(cardId, card);
    const title = question ? '__HEXBOT_CLARIFY__' + JSON.stringify(args)
      : '__HEXBOT_TOOL__' + JSON.stringify({name, args, id, card: true});
    void readCard(ctx, title, card);
    const text = `${label} pending. Continue independent work now. Do not assume an answer, repeat the request or poll. When blocked, end your response. Hexbot will resume you with the result.`;
    return {content: [{type: 'text', text}], details: {hexbotCard: cardId, label}};
  }
  function sendCardReply(cardId: string, card: Pick<Card, 'label' | 'question' | 'reply'>) {
    // Preserve the cancelled-question result the apps use for expired cards.
    const reply = card.reply ?? {cancelled: true, isError: !card.question,
      text: card.question ? 'The question was cancelled.' : 'The Vault request was cancelled.'};
    const status = !card.reply ? 'cancelled' : reply.isError ? 'failed' : 'answered';
    pi.sendMessage({customType: 'hexbot_card_reply', display: false,
      content: `${card.label} ${status}: ${reply.text}`, details: {cardId, ...reply}}, {triggerTurn: false});
  }
  // A crashed Pi cannot finish its dialogs. Close only unmatched receipts
  // on the branch we actually resumed, before the next model request.
  let resumed = false;
  function closeInterruptedCards(ctx: any) {
    if (resumed) return;
    resumed = true;
    const pending = new Map<string, Pick<Card, 'label' | 'question'>>();
    for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
      const message = entry.message;
      if (message?.role === 'toolResult' && message.details?.hexbotCard) {
        pending.set(message.details.hexbotCard, {label: message.details.label, question: message.toolName === 'clarify'});
      } else if (entry.customType === 'hexbot_card_reply') {
        pending.delete(entry.details.cardId);
      }
    }
    for (const [id, card] of pending) sendCardReply(id, card);
  }
  pi.on('turn_end', async (event: any, ctx: any) => {
    lastError = event.message?.stopReason === 'error' ? String(event.message.errorMessage ?? '') : undefined;
    iterations++;
    const signal = ctx.signal;
    const active = event.outcome === 'completed';
    // A reply with no more work parks here without spending tokens. The
    // first answer wakes it, even if another card is still outstanding.
    const waiting = () => !event.toolResults.length && !ctx.hasPendingMessages()
      && ![...cards.values()].some(card => card.reply);
    // An answer can arrive in the same batch as Stop. Recheck before
    // continuing so the daemon can finish all accepted saves and abort.
    while (cards.size && active && !signal?.aborted && (stopInProgress() || waiting())) {
      await new Promise<void>(resolve => {
        wakeForCard = resolve;
        signal?.addEventListener('abort', resolve, {once:true});
      });
      signal?.removeEventListener('abort', wakeForCard);
      wakeForCard = undefined;
    }
    // Stop may be waiting for a Vault write before it can abort Pi. An
    // earlier question answer must not start a request during that wait.
    if (active && signal && !signal.aborted && [...cards.values()].some(card => !card.question && !card.reply)) {
      const resume = await bridge(ctx, 'hexbot_resume_cards').catch(error => {
        if (!error.interrupted) throw error;
        return false;
      });
      if ((!resume || stopInProgress()) && !signal.aborted) {
        await new Promise<void>(resolve => signal.addEventListener('abort', resolve, {once:true}));
      }
    }
    const answered = [...cards.values()].some(card => card.reply);
    if (!signal?.aborted && Number.isFinite(maxTurns) && maxTurns > 0 && iterations >= maxTurns
      && (event.message?.stopReason === 'toolUse' || (active && answered))) {
      limitReached = true;
      await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_turn_limit', args: {limit: maxTurns}}));
      ctx.abort();
      return;
    }
    for (const [id, card] of cards) {
      if (!card.reply) continue;
      cards.delete(id);
      sendCardReply(id, card);
    }
    if (answered && active && !signal?.aborted) {
      return {continue: true};
    }
  });
  const bridge = async (ctx: any, name: string, args: any = {}) => {
    const raw = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name, args}));
    // Stop cancels pending requests; callers skip warnings for it.
    if (!raw) throw Object.assign(new Error('Daemon request interrupted'), {interrupted: true});
    const reply = JSON.parse(raw);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  };
  let live = config;
  let primary: any;
  // Pi holds its forced prompt for the whole run. Only adopt a rebuilt
  // prompt if the first request after compaction starts a new run. A resumed
  // request caches the old prompt again, so discard the replacement then.
  let prompt = config.prompt;
  let pendingPrompt: string | undefined;
  // Whether this run has made a provider request yet; compaction before that is
  // compaction before the run's first message.
  let requested = false;
  const refresh = async (ctx: any, turn = false) => { live = {...config, ...await bridge(ctx, 'hexbot_session_settings', turn ? {turn} : {})}; };
  // Resolve credentials in memory on the first prompt. RPC cannot answer a
  // bridge request during session_start, before its stdin reader is attached.
  let mcpRegistered = false;
  let mcpState = '';
  const mcpRegistrations = new Map<string, {revision: string, credential?: string, notion: boolean}>();
  const registerMcp = async (ctx: any) => {
    if (Array.isArray(config.restricted) || !config.mcpServers?.length) return;
    const state = JSON.stringify(live.mcpState);
    if (mcpRegistered && state === mcpState) return;
    let servers: any[];
    try { servers = await bridge(ctx, 'hexbot_mcp_servers'); }
    catch (error: any) { if (!error.interrupted) ctx.ui.notify(`Connected tools are unavailable: ${error.message}`, 'warning'); return; }
    for (const name of mcpRegistrations.keys()) {
      if (!servers.some(server => server.name === name && server.config)) {
        pi.unregisterMcpServer(name);
        mcpRegistrations.delete(name);
        sessionAllowed.delete(`mcp:${name}`);
      }
    }
    let complete = true;
    for (const {name, config: entry, revision, credential, error} of servers) {
      if (error) { ctx.ui.notify(error, 'warning'); continue; }
      const known = mcpRegistrations.get(name);
      if (known?.revision === revision && known?.credential === credential) continue;
      try {
        const resolved = {...entry, ...(entry.env && {env: escapeMcpValues(entry.env)}), ...(entry.headers && {headers: escapeMcpValues(entry.headers)})};
        pi.registerMcpServer(name, resolved);
        mcpRegistrations.set(name, {revision, credential, notion: entry.url === 'https://mcp.notion.com/mcp'});
        // A renewed sign-in is the same server: what the user allowed stands.
        if (known?.revision !== revision) sessionAllowed.delete(`mcp:${name}`);
      } catch (error: any) { complete = false; ctx.ui.notify(`Connected tool ${name}: ${error.message}`, 'warning'); }
    }
    mcpRegistered = complete;
    mcpState = state;
    // Pi hides old tools and closes their client before awaiting reconnect.
    // A call during reconnect may be unavailable, but cannot use the old client.
    // Deferred registrations never change the model's declarations.
    await new Promise(resolve => setImmediate(resolve));
  };
  const mcpServer = (tool: string) => config.mcpServers?.filter((name: string) => tool.startsWith(`mcp__${name.replace(/-/g, '_')}__`)).sort((a: string, b: string) => b.length - a.length)[0];
  const mcpDenial = (tool: string) => serverDenial(mcpServer(tool));
  const serverDenial = (server: string) => {
    const current = live.mcpState?.[server];
    if (!current) return 'This connected tool was removed or disabled.';
    if (current.error) return current.error;
    if (!mcpRegistrations.has(server) || mcpRegistrations.get(server)?.revision !== current.revision) return 'This connected tool changed. Try again in the next message to reconnect.';
  };
  // Only visible chats and rooms get broader local access in Auto and Manual.
  const interactive = () => live.canAsk === true && !live.job && !live.heartbeat;
  // Windows Bypass uses Pi's native paths. The Unix symlink walker refuses
  // Windows, where Auto and Manual stop before any file access.
  const fileTarget = (path: string, cwd: string) => live.approvalMode === 'off' && process.platform === 'win32'
    ? resolve(cwd, path) : canonicalPath(path, cwd);
  const workspaceRoots = () => [live.cwd ?? config.cwd, ...live.outputDirs ?? [], tmpdir(), '/tmp'];
  const workspace = () => live.approvalMode === 'manual' ? [] : workspaceRoots();
  const inWorkspace = (path: string) => {
    const target = canonicalPath(path, process.cwd());
    return workspaceRoots().some(root => under(target, canonicalPath(root, process.cwd())));
  };
  type Level = 'none' | 'base' | 'local' | 'confined';
  type AllowedCall = {mode: string, cwd: string, level: Level, command?: string, target?: string, overwrites?: boolean, scanApproved?: boolean, computer?: string, servicePort?: number, vault?: Record<string, unknown>, connector?: {name: string, input: string}};
  const levelFor = (input: any): Level => live.approvalMode === 'off' ? 'none' : input?.full_access === true ? 'base' : interactive() ? 'local' : 'confined';
  // What the gate allowed for each call: the mode it decided under, how bash
  // runs, and the file it checked. Pi may gate several calls before running
  // them, so execution refuses a call whose mode or target has changed since.
  const allowedCalls = new Map<string, AllowedCall>();
  const wrapped = new Set<string>();
  const sessionAllowed = new Set<string>();
  // The step last blocked or denied in this turn. Auto then reviews each later
  // command and Python run, so the same effect cannot come back unseen.
  let stepStopped = '';
  const computerOf = (input: any) => terminalComputer(input, config.computers);
  const terminalAllowed = (computer: string) => frozenTerminal(computer, config.computers)
    && (!Array.isArray(live.computersNow) || live.computersNow.some((item: any) => item?.id === computer && item?.terminal === true));
  // The vault's tool is frozen with the conversation's tools, like every daemon tool.
  const vaultOffered = Array.isArray(config.tools) && config.tools.some((tool: any) => tool?.name === 'hexbot_vault');
  const gate = async (event: any, ctx: any) => {
    // A card the user answers in the chat comes from the bot's own call, never
    // from code: only its own call keeps the answered card in the chat's history.
    // A question for a bot too: the room reads whom it asked from that call.
    if (event.parentToolCallId && showsCard(event.toolName, event.input)) {
      const where = event.toolName === 'clarify' ? 'its answer comes back in the chat' : 'the user answers it on a card in the chat';
      return {block: true, reason: `Call ${event.toolName} yourself, not from code: ${where}.`};
    }
    const allowed: AllowedCall = {mode: live.approvalMode, cwd: live.cwd ?? config.cwd, level: levelFor(event.input),
      ...(event.toolName === 'bash' ? {computer: computerOf(event.input), command: event.input?.command, servicePort: event.input.service_port ?? undefined} : {})};
    const denial = await check(event, ctx, call => Object.assign(allowed, call));
    if (!denial && event.toolCallId && (wrapped.has(event.toolName) || allowed.connector)) allowedCalls.set(event.toolCallId, allowed);
    return denial;
  };
  // What Auto's reviewer reads beside the step: workspace scripts the command
  // names, so a helper is judged by what it does, and the bot's last commands.
  // `cwd` is left out for a command on another computer, whose files are not here.
  const reviewContext = (event: any, ctx: any, cwd?: string) => {
    if (event.toolName !== 'bash') return {};
    const scripts: {path: string, content: string}[] = [];
    let room = 12_000;
    for (const name of cwd ? new Set<string>(event.input.command.match(/[\w.~/+-]+/g) ?? []) : []) {
      if (scripts.length === 4) break;
      try {
        const path = canonicalPath(name, cwd!);
        const file = statSync(path);
        if (!file.isFile() || file.size > room || !inWorkspace(path) || credentialPath(path, live.home)) continue;
        const content = readFileSync(path, 'utf8');
        if (content.includes('\0') || !content.startsWith('#!') && !/\.(?:[cm]?[jt]s|sh|bash|zsh|py|rb|pl|php)$/.test(path) && !(file.mode & 0o111)) continue;
        room -= content.length;
        scripts.push({path: name, content});
      } catch { /* Not a file here. */ }
    }
    // Only what finished without an error on this computer: a failed, waiting or
    // distant backup is no backup. Call ids can repeat, so go in order.
    const waiting = new Map<string, string>(), recent: string[] = [];
    for (const {type, message} of (ctx.sessionManager?.getBranch?.() ?? []).slice(-60)) {
      if (type !== 'message') continue;
      if (message.role === 'toolResult') {
        const command = waiting.get(message.toolCallId);
        waiting.delete(message.toolCallId);
        if (command !== undefined && !message.isError) recent.push(command.slice(0, 500));
      }
      if (message.role === 'assistant' && Array.isArray(message.content)) for (const part of message.content) {
        if (part.type !== 'toolCall') continue;
        waiting.delete(part.id);
        if (part.name === 'bash' && typeof part.arguments?.command === 'string' && computerOf(part.arguments) === computerOf(event.input)) waiting.set(part.id, part.arguments.command);
      }
    }
    return {...scripts.length ? {scripts} : {}, ...recent.length ? {recent: recent.slice(-8)} : {}};
  };
  const check = async (event: any, ctx: any, checked: (call: Partial<AllowedCall>) => void = () => {}) => {
    let flag: string | undefined;
    const askUser = async (event: any, ctx: any, ask: {key: string, command: string, reason: string, once?: boolean, input?: any}) => {
      const mcp = event.toolName.startsWith('mcp__');
      const cwd = live.cwd ?? config.cwd;
      if (live.canAsk === false || live.job || live.heartbeat) return {block: true, reason: 'This action needs approval. Run it in a visible section.'};
      const mode = live.approvalMode;
      // In Auto the daemon's reviewer checks flagged steps
      // one at a time, so a grant remembered in another mode does not cover them.
      // Incomplete scans ask the user every time.
      const review = mode === 'smart' && !ask.once && (REVIEWED.includes(ask.key) || ask.key.startsWith('mcp:') || ask.key.startsWith('connector:') || ask.key.endsWith(':review'));
      if (sessionAllowed.has(ask.key) && !ask.once && !review) return;
      // The reviewer reads the whole input the tool will run with, not the card's preview,
      // and uses the model Pi runs now, which is the fallback after the primary failed.
      const overwrites = event.toolName === 'write' ? existsSync(ask.command) : undefined;
      if (overwrites !== undefined) checked({overwrites});
      const model = ctx.model ? {model: {provider: ctx.model.provider, model: ctx.model.id}} : {};
      // A command on another computer is reviewed where it runs: that
      // computer, from its home folder, not the daemon's workspace.
      const elsewhere = event.toolName === 'bash' ? computerOf(event.input) : 'host';
      const input = ask.input ?? event.input;
      const reviewInput = elsewhere === 'host' ? input : {...input, computer: elsewhere};
      const reviewCwd = elsewhere === 'host' ? cwd : `${live.computersNow?.find((item: any) => item?.id === elsewhere)?.name ?? elsewhere} (computer ${elsewhere}), from its home folder`;
      const reviewed = review ? {review: true, input: reviewInput, cwd: reviewCwd, flag, ...reviewContext(event, ctx, elsewhere === 'host' ? cwd : undefined), ...model, ...overwrites !== undefined ? {overwrites} : {}} : {};
      const choice = await ctx.ui.select('__HEXBOT_APPROVAL__' + JSON.stringify({tool: event.toolName, command: ask.command, reason: ask.reason, ...reviewed}),
        ask.once ? ['once', 'deny'] : ['once', 'session', 'deny']);
      if (mcp || review) {
        // Pi emits execution_start before tool_call. Its public API has no MCP
        // execute wrapper; the last blocking hook is this gate. Recheck after UI,
        // and after a review: the user may change the mode or working directory.
        await refresh(ctx);
        if (mode !== live.approvalMode) return {block: true, reason: 'The approval mode changed before this ran. Try again.'};
        if (cwd !== (live.cwd ?? config.cwd)) return {block: true, reason: 'The working directory changed before this ran. Try again.'};
        const reason = mcp && mcpDenial(event.toolName);
        if (reason) return {block: true, reason};
      }
      // Auto's review sent the step back: the bot goes on without the user.
      if (review && choice?.startsWith(BLOCKED)) {
        stepStopped = ask.command || event.toolName;
        return {block: true, reason: `Auto mode stopped this step. The reviewer says: ${choice.slice(BLOCKED.length)} The user was not asked. Do not get the same effect another way. Take a safer step, go on without this one, or ask the user if only they can decide.`};
      }
      if (choice === 'session' && !ask.once && !review) sessionAllowed.add(ask.key);
      else if (choice !== 'once' && choice !== 'session' && choice !== 'always') {
        stepStopped = ask.command || event.toolName;
        return {block: true, reason: 'The user denied this action.'};
      }
    };
    const browser = event.toolName === 'browser_console' && typeof event.input.expression === 'string';
    const mcp = event.toolName.startsWith('mcp__');
    const resource = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].includes(event.toolName);
    const script = event.toolName === 'codemode' && typeof event.input?.code === 'string' && config.mcpServers?.length;
    // Notion and GitHub changes the daemon sends with the bot's key.
    const connector = event.toolName === 'hexbot_connector_write';
    // A change to the user's calendar, tasks, files or documents: every
    // action of these tools that is not one of its reads.
    const reads = ACCOUNT_READS[event.toolName];
    const account = reads !== undefined && !reads.includes(event.input?.action);
    if (!['bash', 'read', 'grep', 'find', 'ls', 'write', 'edit'].includes(event.toolName) && !browser && !mcp && !resource && !script && !connector && !account && event.toolName !== 'execute_code') return;
    try {
      await refresh(ctx);
      // A tool's own card can be refused too; only the daemon sees that.
      stepStopped ||= live.stepDenied ?? '';
      // Retain what this check saw, even if another gate refreshes live settings.
      const modeChecked = live.approvalMode;
      checked({mode: live.approvalMode, cwd: live.cwd ?? config.cwd, level: levelFor(event.input)});
      if (connector) {
        // A bot can mistake Notion's POST searches for writes. Dispatch those
        // through the daemon's read-only tool, which checks the route itself.
        const {connector: id, method, path} = event.input ?? {};
        const read = modeChecked === 'smart' && id === 'notion' && method === 'POST'
          && typeof path === 'string' && /^\/v1\/(search|(?:databases|data_sources)\/[^/?]+\/query)$/.test(path.split('?')[0]);
        checked({connector: {name: read ? 'hexbot_connector_read' : event.toolName, input: JSON.stringify(event.input)}});
        if (read) return;
      }
      if (script) {
        // A revoked server's tools are gone once the next prompt unregisters it,
        // so a script naming them would fail inside the VM with a bare TypeError.
        const named = config.mcpServers.filter((name: string) => event.input.code.includes(`mcp__${name.replace(/-/g, '_')}__`));
        const reason = named.map(serverDenial).find(Boolean);
        return reason ? {block: true, reason} : undefined;
      }
      if (resource) {
        // Resources need no approval, but a revoked or changed server's open
        // client must not answer before the next prompt reconnects it.
        const named = typeof event.input?.server === 'string' ? [event.input.server] : [...mcpRegistrations.keys()];
        const reason = named.filter(server => mcpRegistrations.has(server)).map(serverDenial).find(Boolean);
        return reason ? {block: true, reason} : undefined;
      }
      if (mcp) {
        const reason = mcpDenial(event.toolName);
        if (reason) return {block: true, reason};
      }
      // Which computer a command runs on, and whether the bot may use its
      // terminal now: a grant taken away applies at once.
      // It must be one this section started with and one the bot has now.
      const computer = event.toolName === 'bash' ? computerOf(event.input) : undefined;
      if (computer !== undefined && !terminalAllowed(computer)) {
        // No terminal this conversation can reach, such as the bots' computer
        // when it can't run: say so rather than naming a computer.
        const none = Array.isArray(config.computers) && !config.computers.some((item: any) => item?.terminal === true);
        return {block: true, reason: none
          ? "No computer with a terminal is available in this conversation (the bots' computer is off or can't run here). Tell the user; they change it in Settings, Environments."
          : `You can't use the terminal of ${computer}. Your Computers list says what you may use; the user changes it in Settings, Environments.`};
      }
      // The local hard blocks run before Bypass, saved grants or any review.
      const cwd = live.cwd ?? config.cwd;
      const local = interactive() && !event.fromCode;
      // Code's own terminal calls stay confined; they are reviewed once a step was stopped.
      const watched = local || !!stepStopped && interactive() && live.approvalMode === 'smart';
      const finding = computer === 'host' ? commandPolicy(event.input.command, cwd) : undefined;
      if (finding?.block) { if (finding !== unreadable) stepStopped = event.input.command; return {block:true, reason:finding.reason}; }
      // Saved keys a command asks for: checked even in Bypass, asked or
      // reviewed every time otherwise, and never covered by Allow for now.
      const vault = event.toolName === 'bash' ? vaultIds(event.input) : [];
      let vaultAsk: {key: string, command: string, reason: string, once?: boolean, input?: any} | undefined;
      if (vault.length) {
        if (!vaultOffered) return {block: true, reason: "You can't use the vault in this conversation."};
        if (computer !== 'host') return {block: true, reason: VAULT_HOST_ONLY};
        let checkedVault: any;
        try { checkedVault = await bridge(ctx, 'hexbot_vault_lease', {ids: vault, computer, check: true}); }
        catch (error: any) { return {block: true, reason: error.message}; }
        const titles: string[] = checkedVault?.titles ?? [];
        // The mode this check recorded is the one it decides with: a change
        // while the vault answered (another tool may refresh the settings)
        // stops it rather than skipping the card.
        const recorded = live.approvalMode;
        await refresh(ctx);
        if (live.approvalMode !== recorded || recorded !== modeChecked) return {block: true, reason: 'The approval mode changed before this ran. Try again.'};
        // What was approved is what runs: a key changed meanwhile is refused.
        checked({vault: checkedVault?.revisions ?? {}});
        // The reviewer and the card both see which keys go to the command.
        vaultAsk = {key: 'vault:review', command: event.input.command, reason: `This command gets your ${listed(titles)} from your vault. It never shows in the output, but the command itself can use it.`,
          input: {...event.input, vault: titles}, ...(live.approvalMode === 'manual' ? {once: true} : {})};
      }
      const servicePort = event.toolName === 'bash' ? event.input.service_port ?? undefined : undefined;
      if (servicePort !== undefined) {
        if (computer !== 'vm') return {block: true, reason: "Apps can only run on the bots' computer (vm)."};
        if (config.vmApps !== true) return {block: true, reason: "Apps aren't available in this conversation."};
        if (!Number.isInteger(servicePort) || servicePort < 1024 || servicePort > 65535)
          return {block: true, reason: 'Choose an app port between 1024 and 65535.'};
      }
      const remote = computer !== undefined && computer !== 'host';
      if (remote && event.input?.full_access === true) return {block: true, reason: `full_access is only for this computer's sandbox. Run the command on ${computer} without it.`};
      const write = event.toolName === 'write' || event.toolName === 'edit';
      if (live.approvalMode === 'off') {
        if (!write) return;
        const path = fileTarget(event.input.path, cwd);
        checked({target:path});
        if (instructionFile(event.input.path, path)) return await askUser(event, ctx, instructionApproval(path));
        return;
      }
      if (remote) {
        const name = live.computersNow?.find((item: any) => item?.id === computer)?.name ?? computer;
        let remoteAsk: {key: string, command: string, reason: string, once?: boolean} | undefined;
        if (computer === 'vm') {
          if (live.approvalMode !== 'smart') {
            const reason = servicePort === undefined
              ? "Manual mode asks before commands on the bots' computer; Allow for now lets the rest of this conversation's run."
              : `This starts an app on port ${servicePort} on the bots' computer. It keeps running until stopped.`;
            remoteAsk = {key: 'computer:vm', command: event.input.command, reason};
          }
        } else {
          // The user's own computer has no sandbox: each command asks, and
          // Allow for now never covers the next one.
          remoteAsk = live.approvalMode === 'manual'
            ? {key: `computer:${computer}`, command: event.input.command, reason: `Manual mode asks before every command on ${name}.`, once: true}
            : {key: `computer:${computer}:review`, command: event.input.command, reason: `This runs on ${name}, one of your own computers, outside any sandbox.`};
        }
        if (!remoteAsk) return;
        return await askUser(event, ctx, remoteAsk);
      }
      if (process.platform === 'win32' && ['bash', 'read', 'grep', 'find', 'ls', 'write', 'edit'].includes(event.toolName)) {
        // No approvals or remembered grants can bypass an unavailable boundary.
        return {block: true, reason: WINDOWS_ISOLATION_UNAVAILABLE};
      }
      // `once` approvals cannot be remembered for the section.
      let ask: {key: string, command: string, reason: string, once?: boolean} | undefined;
      if (mcp) {
        const tool = pi.getAllTools().find((candidate: any) => candidate.name === event.toolName);
        const namespace = tool?.namespace?.name ?? event.toolName;
        const server = mcpServer(event.toolName) ?? namespace;
        const notion = mcpRegistrations.get(server)?.notion === true;
        if (live.approvalMode === 'manual' || !mcpReadOnly(event.toolName, tool, notion)) {
          const label = `${server}/${event.toolName.slice(namespace.length + 2) || event.toolName}`;
          const args = JSON.stringify(event.input ?? {});
          ask = {key: `mcp:${server}`, command: args === '{}' ? label : `${label} ${args.length > 300 ? args.slice(0, 300) + '…' : args}`,
            reason: live.approvalMode === 'manual' ? 'Manual mode asks before a connected tool runs.' : 'This connected tool can change something.'};
        }
      }
      if (connector) {
        const {connector: id, method, path, body} = event.input ?? {};
        const data = body === undefined ? '' : JSON.stringify(body);
        ask = {key: `connector:${id}`, command: `${id} ${method} ${path}${data ? ' ' + (data.length > 300 ? data.slice(0, 300) + '…' : data) : ''}`,
          reason: live.approvalMode === 'manual' ? 'Manual mode asks before a connector changes anything.' : 'This changes something in a connected service.'};
      }
      if (account) {
        ask = {key: `connector:${event.toolName}`, command: accountChange(event.toolName, event.input),
          reason: live.approvalMode === 'manual' ? 'Manual mode asks before a connector changes anything.' : 'This changes something in a connected service.'};
      }
      if (['read', 'grep', 'find', 'ls', 'write', 'edit'].includes(event.toolName)) {
        const input = event.input.path ?? '.';
        const path = canonicalPath(input, cwd);
        checked({target: path});
        if (credentialPath(resolve(cwd, input), live.home) || credentialPath(path, live.home)) return {block: true, reason: 'Credential files are private.'};
        if (write) {
          const scan = fileScan(input, path, cwd, live.outputDirs);
          const denial = writeDenial(input, cwd, live.home, live.outputDirs, scan);
          if (denial) return {block: true, reason: denial};
          if (instructionFile(input, path)) ask = instructionApproval(path);
          else if (hostWriteTier(input, cwd) === 'ask') ask = {key: 'file:host-config', command: path, reason: flag = 'This changes a shell profile, login item or other host configuration file.'};
          else if (interactive() && modeChecked === 'smart' && !inWorkspace(path)) {
            if (existsSync(path)) ask = {key: 'file:outside', command: path, reason: 'This changes a file outside the workspace.'};
            else checked({overwrites: false});
          }
          else if (!interactive() && (modeChecked === 'manual' || !inWorkspace(path))) {
            return {block:true, reason:'This action needs approval. Run it in a visible section.'};
          }
          // An incomplete scan is about this destination alone, so it asks every
          // time and never widens what the section already allows.
          const uncertain = scan.failure ?? (scan.exhausted ? SCAN_FILE_REASON : undefined);
          if (uncertain) {
            checked({scanApproved: true});
            ask = {key: ask?.key ?? 'file:scan', command: path, reason: ask ? `${ask.reason} ${uncertain}` : uncertain, once: true};
          }
        }
      }
      if (event.toolName === 'bash') {
        if (!isolationAvailable()) {
          // Requesting full access cannot bypass the missing-sandbox user card.
          ask = {key: 'shell:unsandboxed', command: event.input.command, reason: 'Hexbot has no OS sandbox on this system, so this command can read and change any file you can. Install bubblewrap and restart the daemon to restore isolation.'};
        } else if (event.input.full_access === true) {
          const why = typeof event.input.reason === 'string' && event.input.reason.trim() ? event.input.reason.trim() : 'No reason given.';
          ask = {key: 'shell:full-access', command: event.input.command, reason: 'Run with fewer file and credential protections. ' + why};
        }
        let risk = finding?.reason;
        if (live.approvalMode === 'smart' && watched && isolationAvailable() && event.input.full_access !== true) {
          // The sandbox contains inline code as it does a script. What it opens
          // outside the workspace is what a review must see.
          if (finding?.inline) risk = undefined;
          if (!risk && stepStopped) risk = stoppedReason();
          let outside: string[] = [];
          try { if (!risk) outside = outsidePaths(event.input.command, live.home, live.outputDirs ?? [], [cwd, ...live.outputDirs ?? []]); }
          catch (error: any) { return {block: true, reason: error.message}; }
          if (outside.length) risk = `This names a path outside the workspace: ${outside.slice(0, 3).join(', ')}.`;
        }
        if (risk && (watched || !isolationAvailable())) {
          flag = risk;
          // Remember a flagged command only for this exact command, working
          // folder and access level. An earlier broad grant cannot cover it.
          const key = createHash('sha256').update(JSON.stringify([cwd, event.input.command, levelFor(event.input)])).digest('hex');
          ask = {key: `shell:${key}:review`, command:event.input.command, reason:[risk, ask?.reason].filter(Boolean).join(' '),
            ...(!isolationAvailable() ? {once:true} : {})};
        }
      }
      if (vaultAsk) {
        // One card for both: a command without a sandbox still asks the user.
        ask = !ask ? vaultAsk : !isolationAvailable()
          ? {...ask, reason: `${vaultAsk.reason} ${ask.reason}`, once: true}
          : {...vaultAsk, reason: `${vaultAsk.reason} ${ask.reason}`};
      }
      if (process.platform === 'linux' && event.toolName === 'bash' && ['confined', 'local'].includes(levelFor(event.input)) && isolationAvailable()) {
        try {
          const scan = workspaceProtected([cwd, ...live.outputDirs ?? []], undefined, local && 'bubblewrap');
          if (scan.exhausted || scan.failure) return {block: true, reason: scan.exhausted ? SCAN_REASON : scanFailureReason(scan)};
          // A missing hooks folder that would pin a whole repository read-only, or a
          // replaceable link to Git metadata, asks instead.
          lockedGit(scan, (local ? [cwd, ...live.outputDirs ?? []] : workspace()).filter(existsSync).map(root => realpathSync(root)).filter(root => root !== '/tmp'), true, local);
        }
        catch (error: any) { return {block: true, reason: error.message}; }
      }
      if (event.toolName === 'execute_code' && stepStopped && watched && live.approvalMode === 'smart' && isolationAvailable()) {
        flag = stoppedReason();
        ask = {key: 'code:review', command: String(event.input?.code ?? ''), reason: flag};
      }
      if (browser) ask = {key: 'browser_console', command: event.input.expression, reason: 'This runs code in a web page.'};
      if (!ask) return;
      return await askUser(event, ctx, ask);
    } catch {
      return {block: true, reason: 'The approval settings could not be checked. Try again.'};
    }
  };
  const stoppedReason = () => `Another step was stopped in this turn: ${stepStopped.slice(0, 300)}`;
  // The user's own commands and the code runtime's terminal have no full_access.
  const spawnFor = (level: Level, command: string, sshSocket?: string) => level === 'none' ? command :
    isolatedCommand(command, live.home, live.outputDirs, level === 'local' ? 'local' : level === 'confined' ? workspace() : undefined, [live.cwd ?? config.cwd, ...live.outputDirs ?? []], sshSocket);
  const sandboxNote = '[Unattended commands run without internet access and cannot write outside the workspace.]';

  // Keep the built-in schemas and select tools only from the frozen configuration.
  // Refresh cwd at execution time without rewriting the cached prompt or history.
  // The bash schema gains Codex's escalation fields in every mode, so a mode
  // change never changes the cached tool list.
  const factories: any = {bash: createBashTool, read: createReadTool, write: createWriteTool, edit: createEditTool, grep: createGrepTool, find: createFindTool, ls: createLsTool};
  // A heartbeat reads files but never writes them or runs commands.
  const enabled = (name: string) => Array.isArray(config.restricted) ? config.restricted.includes(name) :
    !(config.heartbeat && ['write', 'edit', 'bash'].includes(name)) &&
    config.enabledToolsets?.includes(name === 'bash' ? 'terminal' : 'file');
  for (const [name, factory] of Object.entries(factories) as [string, any][]) {
    if (!enabled(name)) continue;
    wrapped.add(name);
    const bypass = () => live.approvalMode === 'off';
    // A command's saved keys join its environment after the inherited list.
    const options = (level: Level = 'confined', extra?: Record<string, string>) => name === 'bash' ? {spawnHook: (c: any) => level === 'none'
      ? (extra ? {...c, env: {...c.env, ...extra}} : c)
      : {...c, command: spawnFor(level, c.command, extra?.SSH_AUTH_SOCK), env: {...shellEnvironment(c.env, level === 'base'), ...extra}}} : {};
    const tool = factory(config.cwd, options());
    const definition = name === 'bash' ? {
      description: tool.description + (process.platform === 'win32'
        ? ' On this computer (host), Windows is unsupported: Auto and Manual refuse local tools, including full_access. In Bypass this is Pi\'s Bash shell, such as Git Bash, with no sandbox; there, use Bash syntax, not cmd.exe or PowerShell syntax. Other computers use their own shell, as your Computers list says.'
        : ' On this computer (host), ordinary commands in chats and rooms have network access and can write outside the workspace. Name outside destinations explicitly in the command. Use the file tools for ordinary files when a folder is read-only, including the home folder on Linux. Risky commands may need approval. This replaces earlier instructions to request full_access for routine writes or network access. Use full_access with a short reason for protected files, Git metadata, installs that need to write to system or user folders, or local sockets such as Docker or a database. On macOS it also lets you stop a process started by an earlier command. Unattended commands stay in the workspace without network access.') +
        ' Name another computer from your Computers list in computer to run the command there instead.',
      parameters: {type: 'object', properties: {
        command: {type: 'string', description: 'Shell command to execute'},
        timeout: {type: 'number', description: 'Timeout in seconds. On this computer there is no default; on other computers it is 120 by default and at most 1800, so start longer jobs in the background.'},
        computer: {type: 'string', description: 'Which computer to run on, by its id in your Computers list. Leave it out for the first one listed with a terminal.'},
        ...(config.vmApps === true ? {
          service_port: {type: 'integer', minimum: 1024, maximum: 65535, description: "To host a web app, set computer to vm and service_port to a free port. Run a foreground server on 127.0.0.1 at this port ($HOST and $PORT are set). Use a single listener that preserves its environment, such as Node or Python. nginx is unsupported. Use relative URLs. On phones and browsers avoid custom headers, cookies and browser storage. Hexbot backgrounds the app and returns a private Markdown link. Include that exact target in your reply. To stop it, send TERM to its process group on vm."}
        } : {}),
        full_access: {type: 'boolean', description: "On this computer (host): relax protections for files, Git metadata, system or user installs, local service sockets or, on macOS, processes started earlier. Ordinary writes and network requests do not need this."},
        reason: {type: 'string', description: 'With full_access: one short sentence, shown to the user, saying why the command needs it.'},
        // Only where the vault is offered, so rooms, threads and delegates keep the schema they started with.
        ...(vaultOffered ? {vault: {type: 'array', items: {type: 'string'}, description: "On this computer (host): ids of API keys and SSH keys from hexbot_vault list that the command needs. Each API key is set as its environment variable and each SSH key is loaded into an ssh-agent for this command only; you never see them, and they are hidden from the output. The user may be asked first."}} : {})
      }, required: ['command']}
    } : {};
    pi.registerTool({...tool, ...definition, async execute(id: string, args: any, signal: any, update: any, ctx: any) {
      const allowed = allowedCalls.get(id);
      allowedCalls.delete(id);
      if (ctx) await refresh(ctx);
      const elsewhere = name === 'bash' && terminalComputer(args, config.computers) !== 'host';
      if (!bypass() && !elsewhere) requireSupportedExecution();
      if (!allowed || allowed.mode !== live.approvalMode) throw new Error('The approval mode changed before this ran. Try again.');
      if (allowed.cwd !== (live.cwd ?? config.cwd)) throw new Error('The working directory changed before this ran. Try again.');
      const cwd = live.cwd ?? config.cwd;
      if (name === 'bash') {
        const computer = terminalComputer(args, config.computers);
        if ((args.service_port ?? undefined) !== allowed.servicePort) throw new Error('The app port changed before this ran. Try again.');
        if (args.command !== allowed.command || allowed.level !== levelFor(args)) throw new Error('The command or access level changed after it was checked. Try again.');
        if (computer !== allowed.computer) throw new Error('The computer changed before this ran. Try again.');
        if (!terminalAllowed(computer))
          throw new Error(`You can't use the terminal of ${computer} any more.`);
        if (computer !== 'host') {
          // The daemon runs it on the bots' computer or the user's computer.
          // The mode the gate decided under goes with it: the daemon refuses
          // the command if the mode changed before it could run.
          const result = await bridge(ctx, 'hexbot_terminal', {computer, command: args.command, mode: allowed.mode, ...(allowed.servicePort !== undefined ? {service_port: allowed.servicePort} : {}), ...(typeof args.timeout === 'number' ? {timeout: args.timeout} : {}), ...(vaultIds(args).length ? {vault: vaultIds(args)} : {})});
          const text = String(result?.output ?? '') || '(no output)';
          if (result?.exit_code !== 0) throw new Error(text);
          return {content: [{type: 'text', text}], details: {computer}};
        }
      }
      // Recheck at execution too, before a factory can touch files or launch.
      if (!bypass()) requireSupportedExecution();
      if (name === 'bash') {
        const level = allowed.level;
        // The daemon hands over the command's keys only now, and takes the
        // SSH agent back when it ends.
        const ids = vaultIds(args);
        const lease = ids.length ? await bridge(ctx, 'hexbot_vault_lease', {ids, computer: 'host', revisions: allowed.vault ?? {}}) : undefined;
        const hide = hider(lease?.blank ?? []);
        // Keys leave the output as it streams, before Pi buffers, truncates,
        // shows or spools any of it; `hide` checks the result again.
        // stderr joins stdout in the command itself, so the redactor reads one
        // stream and a diagnostic can't split a key it would otherwise find.
        const operations = lease?.blank?.length ? {operations: redactingOperations(lease.blank), commandPrefix: 'exec 2>&1'} : {};
        try {
          if (lease) {
            // Starting an agent takes a moment: what was allowed must still
            // hold when the keys go to the command.
            await refresh(ctx);
            if (allowed.mode !== live.approvalMode || allowed.cwd !== (live.cwd ?? config.cwd) || level !== levelFor(args) || !terminalAllowed('host'))
              throw new Error("The approval mode, working directory or this computer's terminal changed before this ran. Try again.");
          }
          const raw = await factory(cwd, {...options(level, lease?.env), ...operations}).execute(id, {command: args.command, timeout: args.timeout}, signal,
            update && lease ? (partial: any) => update(hide(partial)) : update);
          const result = hide(raw);
          if (level === 'confined' && result.isError) result.content.push({type: 'text', text: sandboxNote});
          return result;
        } catch (error: any) {
          const message = hide(String(error?.message ?? error));
          if (level !== 'confined' || !/Command exited with code/.test(message)) throw lease ? new Error(message) : error;
          throw new Error(message + '\n\n' + sandboxNote);
        } finally {
          if (lease) await bridge(ctx, 'hexbot_vault_release', {lease: lease.lease}).catch(() => {});
        }
      }
      // Pass the checked canonical target to Pi too: normalizing '..' after a
      // symlink must not select a different file from the one we checked.
      const path = fileTarget(args.path ?? '.', cwd);
      const write = name === 'write' || name === 'edit';
      if (write) {
        if (path !== allowed.target) throw new Error('The file changed after it was checked. Try again.');
        if (allowed.overwrites !== undefined && existsSync(path) !== allowed.overwrites) throw new Error('The file changed after it was reviewed. Try again.');
      }
      if (bypass()) return factory(cwd, options()).execute(id, write && process.platform !== 'win32' ? {...args, path} : args, signal, ['grep', 'find', 'ls'].includes(name) ? undefined : update);
      if (credentialPath(resolve(cwd, args.path ?? '.'), live.home) || credentialPath(path, live.home)) throw new Error('Credential files are private.');
      if (write) {
        const scan = fileScan(args.path ?? '.', path, cwd, live.outputDirs);
        if ((scan.failure || scan.exhausted) && !allowed.scanApproved) throw new Error('The file safety scan could not finish. Try again for approval.');
        const denial = writeDenial(args.path ?? '.', cwd, live.home, live.outputDirs, scan);
        if (denial) throw new Error(denial);
      }
      const named = write ? resolve(cwd, expandHome(args.path ?? '.')) : path;
      args = {...args, path};
      // Reuse the same read-deny roots for every candidate and the output filter.
      const denied = readDenied();
      // Avoid streaming unfiltered search output.
      const operations = write ? {operations:fileOperations(ctx, id, name, path, {
        approvalMode:live.approvalMode, cwd, outputDirs:live.outputDirs ?? [], fileWorkdir:live.fileWorkdir, fileEpoch:live.fileEpoch, scanApproved:allowed.scanApproved,
        namedPath:named !== path ? named : undefined,
      }, allowed.overwrites === false)} : options();
      const result = await factory(cwd, operations).execute(id, args, signal, ['grep', 'find', 'ls'].includes(name) ? undefined : update);
      if (['grep', 'find', 'ls'].includes(name)) {
        const base = statSync(path).isDirectory() ? path : dirname(path);
        return sanitizeSearchResult(result, name, base, live.home, denied);
      }
      return result;
    }});
  }
  pi.on('user_bash', async (event: any, ctx: any) => {
    // Pi routes the Python terminal helper through user_bash with
    // excludeFromContext. It never gets broader interactive permissions.
    const approvedCommand = event.command;
    const fromCode = event.excludeFromContext === true;
    const allowed: Partial<AllowedCall> = {};
    const denial = await check({toolName: 'bash', fromCode, input: {command: approvedCommand, computer: 'host'}}, ctx, call => Object.assign(allowed, call));
    if (denial) return {result: {output: denial.reason, exitCode: 1, cancelled: false, truncated: false}};
    return {operations: {exec: async (command: string, cwd: string, opts: any) => {
      const {createLocalBashOperations} = await import('@earendil-works/pi-coding-agent');
      await refresh(ctx);
      const level = levelFor({});
      if (command !== approvedCommand) throw new Error('The command changed after it was checked. Try again.');
      if (allowed.mode !== live.approvalMode || allowed.level !== level || allowed.cwd !== (live.cwd ?? config.cwd)) throw new Error('The approval mode or working directory changed before this ran. Try again.');
      if (!terminalAllowed('host')) throw new Error("You can't use the terminal of host any more.");
      if (level !== 'none') requireSupportedExecution();
      if (level === 'none') return createLocalBashOperations().exec(command, live.cwd ?? cwd, opts);
      return createLocalBashOperations().exec(spawnFor(fromCode ? 'confined' : level, command), live.cwd ?? cwd, {...opts, env: shellEnvironment(opts.env ?? process.env)});
    }}};
  });

  // Anthropic prices fast mode at twice its standard rate and Pi bills the
  // standard one, so a reply that ran fast is billed again here. Pi already
  // prices ChatGPT's Fast tier from the reply.
  let ranFast = false;
  // The model this run asks to run fast, fixed as the run starts: tool gates
  // refresh the settings mid-run, and a new speed waits for the next message.
  let fastModel: string | undefined;
  pi.on('provider_stream_event', (event: any) => {
    if (event.api !== 'anthropic-messages') return;
    const speed = event.data?.usage?.speed ?? event.data?.message?.usage?.speed;
    if (speed) ranFast = speed === 'fast';
  });
  pi.on('message_end', (event: any) => {
    const message = event.message;
    if (message?.role !== 'assistant' || !ranFast) return;
    ranFast = false;
    const cost = message.usage?.cost;
    if (!cost) return;
    const doubled = {input: cost.input * 2, output: cost.output * 2, cacheRead: cost.cacheRead * 2, cacheWrite: cost.cacheWrite * 2};
    return {message: {...message, usage: {...message.usage, cost: {...cost, ...doubled, total: doubled.input + doubled.output + doubled.cacheRead + doubled.cacheWrite}}}};
  });
  pi.on('before_provider_request', async (event: any, ctx: any) => {
    pendingPrompt = undefined;
    requested = true;
    ranFast = false;
    const provider = ctx.model?.provider ?? config.provider;
    // The daemon says when this section runs fast; a fallback model never does.
    const payload = fastModel !== undefined && ctx.model?.id === fastModel ? fastPayload(ctx.model?.api, event.payload) : event.payload;
    if (!['qwen-oauth', 'nous', 'openrouter', 'kimi-coding', 'kimi-coding-cn', 'moonshotai', 'moonshotai-cn', 'deepseek', 'zai', 'minimax', 'minimax-cn', 'minimax-oauth', 'custom', 'ollama'].includes(provider) && !(config.servers ?? []).includes(provider)) return payload === event.payload ? undefined : payload;
    const raw = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_provider_request', args: {provider, model: ctx.model?.id, thinking: pi.getThinkingLevel(), payload}}));
    if (!raw) throw new Error('Provider request interrupted');
    const reply = JSON.parse(raw);
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  });
  pi.on('before_provider_headers', async (event: any, ctx: any) => {
    const provider = ctx.model?.provider ?? config.provider;
    // A server from Settings gets its key for the address this request goes to.
    const server = (config.servers ?? []).includes(provider);
    if (!['nous', 'qwen-oauth', 'minimax-oauth'].includes(provider) && !server) return;
    // Pi holds a placeholder key for it; never send that, even if the daemon cannot answer.
    if (server) Object.assign(event.headers, {authorization: null, 'x-api-key': null});
    let result: any;
    try {
      const raw = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_provider_auth', args: {provider, base_url: ctx.model?.baseUrl}}));
      if (!raw) throw new Error('Provider authentication interrupted');
      const reply = JSON.parse(raw);
      if (reply.error) throw new Error(reply.error);
      result = reply.result;
    } finally {
      if (server) trustServer(ctx.model?.baseUrl, result?.certificate);
    }
    Object.assign(event.headers, result?.headers ?? {});
  });
  const selectModel = async (ctx: any) => {
    primary ??= ctx.model;
    const model = ctx.modelRegistry.find(live.provider, live.model) ?? primary;
    if (model && (ctx.model?.provider !== model.provider || ctx.model?.id !== model.id)) await pi.setModel(model);
  };
  // The owner's message to a large chat whose cache has expired summarises the
  // chat first, so the reply does not reread all of it at full price. Nothing
  // runs until they write. It happens here because Pi is still idle: during
  // before_agent_start, compact() would wait for the run it is holding up. If
  // the summary fails, the reply goes ahead without it.
  let compactSignal: AbortSignal | undefined;
  let optionalSummary = false;
  let summarising = false;
  let stopped = false;
  pi.on('session_before_compact', (event: any, ctx: any) => {
    // Pi checks a full context again before the stopped run begins.
    if (stopped && event.reason !== 'manual') return {cancel: true};
    compactSignal = event.signal;
    // Above Pi's own threshold it would immediately have to try again.
    optionalSummary = event.preparation.tokensBefore <= ctx.model.contextWindow - event.preparation.settings.reserveTokens;
  });
  pi.on('input', async (event: any, ctx: any) => {
    // Pi also runs this hook for follow_up while the first message is
    // summarising. It reports no streaming behaviour until that run starts.
    if (summarising) return;
    if (event.streamingBehavior) {
      // Give Pi time to enqueue the input before leaving the turn boundary.
      setImmediate(() => { if (ctx.hasPendingMessages()) wakeForCard?.(); });
      return;
    }
    stopped = false;
    if ((ctx.getContextUsage()?.tokens ?? 0) < COLD_CHAT_TOKENS) return;
    try {
      await refresh(ctx);
      if (live.chatMessage !== true) return;
      await selectModel(ctx);
      // Pi refuses the message itself when the model has no sign-in.
      if (!ctx.model || !ctx.modelRegistry.hasConfiguredAuth(ctx.model)) return;
      if (!cacheExpired(ctx.sessionManager.getEntries(), ctx.model)) return;
      compactSignal = undefined;
      summarising = true;
      let timedOut = false;
      const timer = setTimeout(() => {
        if (!optionalSummary || !compactSignal || compactSignal.aborted || ctx.isIdle()) return;
        timedOut = true;
        ctx.abort();
      }, COLD_CHAT_SUMMARY_MS);
      try {
        // Wait for Pi to finish cancelling before starting the reply. Pi
        // discards an incomplete summary and keeps the original context.
        await new Promise<void>(done => ctx.compact({
          customInstructions: COLD_CHAT_INSTRUCTIONS,
          onComplete: () => done(), onError: () => done(),
        }));
      } finally {
        summarising = false;
        clearTimeout(timer);
      }
      stopped = !timedOut && compactSignal?.aborted === true;
    } catch (error: any) { stopped = error?.interrupted === true; }
  });
  pi.on('before_agent_start', async (_event: any, ctx: any) => {
    // Stop came before this run existed, and Pi's abort does not carry over to
    // it. Aborting now keeps the message and asks the model for nothing. A
    // prompt offered after a summary waits for a run that sends a request.
    if (stopped) { stopped = false; ctx.abort(); return {systemPrompt: prompt}; }
    // Pi drops the result of a handler that throws and runs on its
    // launch prompt, which is stale once a section adopts a refreshed one.
    // Whatever fails here, still return the prompt Pi is running.
    try {
      await refresh(ctx, true);
      fastModel = live.fast === true ? live.model : undefined;
      await registerMcp(ctx);
      await selectModel(ctx);
    } catch (error: any) {
      if (!error?.interrupted) ctx.ui.notify(`Could not load this bot's latest settings, so this message uses the previous ones.\n${error?.message ?? error}`, 'warning');
    }
    closeInterruptedCards(ctx);
    stepStopped = '';
    fallbackUsed = false; recovered = false; lastError = undefined; iterations = 0; limitReached = false;

    if (pendingPrompt !== undefined) {
      // The daemon saves the prompt as our adoption arrives, before an
      // interrupt can cancel it, so a reopened section starts on the prompt
      // Pi used. Switch unless it refuses: an interrupted or lost reply means
      // it was saved. A refused offer waits for the next compaction.
      const adopt = createHash('sha256').update(pendingPrompt).digest('hex');
      let reply: any;
      try {
        const raw = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_session_prompt', args: {adopt}}));
        if (raw) reply = JSON.parse(raw);
      } catch {}
      if (!reply?.error) prompt = pendingPrompt;
      pendingPrompt = undefined;
    }

    // What the bot's heartbeat posted in this chat, while the user was away.
    // Pi adds it after the user's message, so the cached prefix stays intact.
    if (live.pendingHeartbeat === true) {
      try {
        const posted = await bridge(ctx, 'hexbot_heartbeat_context');
        if (typeof posted?.text === 'string' && posted.text) {
          // The ids come back on message_end, which tells the daemon Pi has it.
          return {systemPrompt: prompt, message: {customType: 'hexbot_heartbeat', content: posted.text, display: false, details: {heartbeat: posted.ids ?? []}}};
        }
      } catch {}
    }
    // What the model still reads: a note a summary folded away is told again.
    const sessions = ctx.sessionManager;
    const note = peerNote(live.peerBot, config.tools, () => sessions?.buildContextEntries?.() ?? sessions?.getEntries?.() ?? []);
    if (note) return {systemPrompt: prompt, message: {customType: 'hexbot_peer', content: note, display: false}};
    return {systemPrompt: prompt};
  });
  pi.on('session_compact', async (_event: any, ctx: any) => {
    pendingPrompt = undefined;
    // The todo list and the prompt are two requests; one failing or empty
    // never stops the other.
    try {
      const todo = await bridge(ctx, 'hexbot_todo_context');
      // Pi counts a starting run as streaming, so a plain message steers in
      // after the user's. Held, it goes before them; during a run it still steers.
      if (todo?.text) pi.sendMessage({customType: 'hexbot_todo', content: todo.text, display: false}, requested ? undefined : {triggerTurn: false});
    } catch {}
    // Compare with the live prompt: an earlier offer may have been lost, or a
    // mid-run request discarded it.
    try {
      const current = createHash('sha256').update(prompt).digest('hex');
      const fresh = await bridge(ctx, 'hexbot_session_prompt', {current});
      if (typeof fresh?.text === 'string' && fresh.text) pendingPrompt = fresh.text;
    } catch {}
  });
  // Recall (runtime_recall.rs): the chat returns to just before the owner's
  // latest message, so the next request keeps the cached prefix. Pi resumes a
  // conversation from its file's last entry, so a custom entry records the move.
  // Pi always has commands; the security fixtures' stand-ins do not.
  pi.registerCommand?.('hexbot-recall', {
    description: 'Take back the latest user message',
    handler: async (args: string, ctx: any) => {
      const id = args.trim();
      const latest = ctx.sessionManager.getBranch().findLast((entry: any) => entry.type === 'message' && entry.message.role === 'user');
      if (!id || latest?.id !== id) throw new Error('Only the latest message can be recalled');
      const {cancelled} = await ctx.navigateTree(id, {summarize: false});
      if (cancelled) throw new Error('The message could not be recalled');
      pi.appendEntry('hexbot_recall', {entryId: id});
    },
  });
  pi.on('agent_settled', async (event: any, ctx: any) => {
    requested = false;
    if (!cards.size) return;
    // Stop can skip both the turn and retry boundaries. It already drains
    // accepted saves. A failure or Pi's own turn limit still needs to.
    if ((!event.aborted || limitReached) && !stopInProgress()) {
      try { await bridge(ctx, 'hexbot_finish_cards'); } catch {}
    }
    for (const [id, card] of cards) sendCardReply(id, card);
    dialogs.abort();
    dialogs = new AbortController();
    cards.clear();
  });
  // A run whose model request failed, after Pi's own retries for transient
  // errors, carries on once with the same model, which keeps its cache, and
  // then once with the fallback model. Pi leaves the failed reply out of the
  // next request, so the run picks up from its last tool result.
  const carryOn = () => {
    pi.sendMessage({customType: 'hexbot_fallback', content: 'The model service failed. Continue the current task from the existing conversation and tool results. Do not repeat completed actions.', display: false}, {triggerTurn: true, deliverAs: 'followUp'});
    return {continue: true};
  };
  pi.on('agent_before_settle', async (event: any, ctx: any) => {
    if (limitReached || event.outcome !== 'error' || fallbackUsed) return;
    if (!recovered && !(lastError && PERSISTENT_PROVIDER_ERROR.test(lastError))) {
      recovered = true;
      return carryOn();
    }
    await refresh(ctx);
    if (!live.fallback?.provider || !live.fallback?.model) return;
    fallbackUsed = true;
    const model = ctx.modelRegistry.find(live.fallback.provider, live.fallback.model);
    if (!model || (ctx.model?.provider === model.provider && ctx.model?.id === model.id)) return;
    if (!await pi.setModel(model)) return;
    return carryOn();
  });
  pi.on('tool_call', gate);
  for (const tool of config.tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.label ?? tool.name,
      description: tool.description,
      parameters: tool.parameters ?? tool.inputSchema ?? { type: 'object', properties: {} },
      async execute(id: string, args: any, signal: AbortSignal | undefined, _update: any, ctx: any) {
        if (signal?.aborted) throw new Error('Tool interrupted');
        if (tool.name === 'hexbot_vault' && args.action === 'ssh') {
          // SSH starts in the account's home. Apply bash's hard blocks to
          // relative paths there, even in Bypass.
          const finding = commandPolicy(args.command, homedir());
          if (finding?.block) throw new Error(finding.reason);
        }
        if (tool.name === 'clarify') {
          if (!args.question && !args.questions?.length) throw new Error('A question is required');
          // A question for a bot is never a card: the daemon says how to ask
          // it. One for a person comes back as `person` and shows the card.
          // Bare `user` is the person; `@user` may name a bot called user.
          const to = typeof args.to === 'string' ? args.to.trim() : '';
          if (to && to.toLowerCase() !== 'user') {
            const reply = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({ name: tool.name, args, id }), undefined, { signal });
            if (reply === undefined) throw new Error('Tool interrupted');
            const result = JSON.parse(reply);
            if (result.error) throw new Error(result.error);
            if (result.result?.person !== true) return { content: [{ type: 'text', text: String(result.result?.text ?? '') }], details: result.result ?? {} };
          }
          return askOnCard(ctx, tool.name, args, id);
        }
        let name = tool.name;
        if ((name === 'hexbot_vault' || name === 'hexbot_passwords') && args.action === 'ask' && interactive()) {
          return askOnCard(ctx, name, args, id);
        }
        if (name === 'hexbot_connector_write') {
          const allowed = allowedCalls.get(id);
          allowedCalls.delete(id);
          if (!allowed?.connector || allowed.connector.input !== JSON.stringify(args)) throw new Error('The connector request changed before it ran. Try again.');
          name = allowed.connector.name;
        }
        // The call's id goes along, so a card the tool shows names the call it belongs to.
        const reply = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({ name, args, id }), undefined, { signal });
        if (reply === undefined) throw new Error('Tool interrupted');
        const result = JSON.parse(reply);
        if (result.error) throw new Error(result.error);
        const content = Array.isArray(result.result?.content) ? result.result.content.filter((item: any) => item.type === 'text' || item.type === 'image') : undefined;
        return { content: content?.length ? content : [{ type: 'text', text: JSON.stringify(result.result) }], details: result.result ?? {} };
      }
    });
  }
}

// Filenames can contain grep's line delimiters too (for example owl-2-beta).
// Check every possible path prefix, including text nested in truncation details.
export function sanitizeSearchResult(value: any, name: string, base: string, home: string, denied = readDenied()): any {
  if (typeof value === 'string') return value.split('\n').filter(line => {
    const paths = name === 'grep' ? [...line.matchAll(/(:\d+:|-\d+-)/g)].map(match => line.slice(0, match.index)) : [line.replace(/\/$/, '')];
    return !paths.some(path => credentialPath(resolve(base, path), home, denied) || credentialPath(canonicalPath(path, base), home, denied));
  }).join('\n');
  if (Array.isArray(value)) return value.map(part => sanitizeSearchResult(part, name, base, home, denied));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, sanitizeSearchResult(part, name, base, home, denied)]));
  return value;
}

// Shell spellings of the user's home: ~, ~/x, ~user/x, $HOME and ${HOME}.
export function expandHome(path: string): string {
  const user = process.env.USER ?? basename(homedir());
  return path.replace(/\$\{HOME\}|\$HOME\b/g, homedir())
    .replace(/^~([^/]*)/, (_match, name) => !name || name === user ? homedir() : join(dirname(homedir()), name));
}
// realpathSync.native returns the on-disk case; comparisons fold it (isolation.ts).
export function canonicalPath(path: string, cwd: string, depth = 0): string {
  // The Unix component walker is not a Windows handle-based file boundary.
  // Refuse drive-relative, UNC, device, ADS and reparse paths alike until one exists.
  requireSupportedExecution();
  if (depth > 40) throw new Error("Too many symbolic links");
  const expanded = expandHome(path);
  // Resolve each component before '..', including a symlink followed by a parent.
  let current = expanded.startsWith(sep) ? sep : cwd;
  for (const part of expanded.split(sep)) {
    if (!part || part === '.') continue;
    current = part === '..' ? dirname(current) : join(current, part);
    try { current = realpathSync.native(current); }
    catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
      try {
        if (lstatSync(current).isSymbolicLink()) current = canonicalPath(readlinkSync(current), dirname(current), depth + 1);
      } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return current;
}
const under = (path: string, root: string) => fold(path) === fold(root) || fold(path).startsWith(fold(root) + sep);
export function credentialPath(path: string, home: string, denied = readDenied()): boolean {
  const lexical = resolve(path);
  path = canonicalPath(path, process.cwd());
  if (lexical !== path && credentialName(lexical, home, denied)) return true;
  return credentialName(path, home, denied);
}
function credentialName(path: string, home: string, denied: string[]): boolean {
  for (const ssh of userHomes().flatMap(user => [join(user, '.ssh'), canonicalPath(join(user, '.ssh'), process.cwd())])) {
    if (under(path, ssh) && (fold(dirname(path)) !== fold(ssh) || privateKeyName(basename(path)))) return true;
  }
  if (userHomes().some(user => credentialPolicy.user.some((local: string) => {
    const secret = join(user, local);
    return under(path, secret) || under(path, canonicalPath(secret, process.cwd()));
  }))) return true;
  // Cua's folder when CUA_HOME moved it: its host token is a shell on this computer.
  const cua = process.env.HEXBOT_CUA_HOME;
  if (cua && (under(path, cua) || under(path, canonicalPath(cua, process.cwd())))) return true;
  // Credential stores such as ~/.aws and ~/.netrc are private to reads too.
  if ((credentialPolicy.write.deny as string[]).flatMap(policyRoots).some(store => {
    return under(path, store) || under(path, canonicalPath(store, process.cwd()));
  })) return true;
  if (denied.some(store => under(path, store))) return true;
  const name = basename(path);
  if (secretFileName(name)) {
    try { if (!statSync(path).isDirectory()) return true; } catch { return true; }
  }

  if (!home) throw new Error('Hexbot home is unavailable');
  const root = under(path, resolve(home)) ? resolve(home) : canonicalPath(home, process.cwd());
  const local = relative(fold(root), fold(path)).split(sep).join('/');
  return !local.startsWith('../') && (policyRegex(credentialPolicy.basename).test(name) || policyRegex(credentialPolicy.home).test(local));
}
// Steps outside the sandbox that Auto's reviewer may let through; connected tools and connector changes too.
const REVIEWED = ['shell:full-access', 'browser_console', 'file:host-config', 'file:outside'];
const BLOCKED = '__HEXBOT_BLOCKED__';
const instructionFile = (...paths: string[]) => paths.some(path =>
  credentialPolicy.instructions.some(name => basename(path).toLowerCase() === name.toLowerCase()));
const instructionApproval = (path: string) => ({key:'file:instructions', command:path, once:true,
  reason:'This file can change the instructions bots follow in future chats.'});

export const VAULT_HOST_ONLY = 'Saved keys can be given only to commands on this computer (host) for now. Run the command there.';

/** The vault items a bash call asks for: ids from hexbot_vault list. */
export function vaultIds(input: any): string[] {
  const ids = Array.isArray(input?.vault) ? input.vault : typeof input?.vault === 'string' ? [input.vault] : [];
  return [...new Set(ids.filter((id: any) => typeof id === 'string' && id.trim()).map((id: string) => id.trim()))] as string[];
}

/** Item titles as a sentence names them: "A", "A and B", "A, B and C". */
export function listed(titles: string[]): string {
  return titles.length <= 1 ? titles.join('') : `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

export const HIDDEN = '[hidden]';

/** A command's output with saved keys replaced as it streams, in bytes.
 * Every byte any occurrence of any key covers, overlapping or not, is
 * covered; each run of covered bytes becomes one `[hidden]`. Only the last
 * (longest key - 1) bytes wait for the next chunk: an occurrence reaching
 * past them would be longer than any key, so nothing already sent can turn
 * out to be part of one, and memory stays bounded. */
export function redactor(secrets: string[], emit: (chunk: Buffer) => void) {
  const needles = [...new Set(secrets.filter(secret => typeof secret === 'string' && secret.length >= 4))].map(secret => Buffer.from(secret));
  const marker = Buffer.from(HIDDEN);
  const keep = needles.length ? Math.max(...needles.map(needle => needle.length)) - 1 : 0;
  let carry = Buffer.alloc(0);
  let carried: Uint8Array = new Uint8Array(0);
  // Whether the last byte sent was hidden, so a run that goes on stays one.
  let hiding = false;
  const scan = (data: Buffer, settled: number) => {
    const covered = new Uint8Array(data.length);
    covered.set(carried);
    for (const needle of needles) {
      for (let at = data.indexOf(needle); at !== -1; at = data.indexOf(needle, at + 1)) covered.fill(1, at, at + needle.length);
    }
    const out: Buffer[] = [];
    let plain = 0;
    for (let i = 0; i < settled; i++) {
      if (covered[i]) {
        if (plain < i) out.push(data.subarray(plain, i));
        if (!hiding) out.push(marker);
        hiding = true;
        plain = i + 1;
      } else {
        hiding = false;
      }
    }
    if (plain < settled) out.push(data.subarray(plain, settled));
    carry = Buffer.from(data.subarray(settled));
    carried = covered.slice(settled);
    return Buffer.concat(out);
  };
  return {
    write(chunk: Buffer | string) {
      if (!needles.length) return emit(Buffer.from(chunk));
      const data = Buffer.concat([carry, Buffer.from(chunk)]);
      const out = scan(data, Math.max(0, data.length - keep));
      if (out.length) emit(out);
    },
    flush() {
      if (!carry.length) return;
      const out = scan(carry, carry.length);
      if (out.length) emit(out);
    },
  };
}

/** Pi's own way of running a command, with its output passed through `redactor`. */
export function redactingOperations(secrets: string[], local: any = createLocalBashOperations()) {
  return {exec: async (command: string, cwd: string, options: any) => {
    const stream = redactor(secrets, chunk => options.onData?.(chunk));
    try { return await local.exec(command, cwd, {...options, onData: (chunk: Buffer) => stream.write(chunk)}); }
    finally { stream.flush(); }
  }};
}

/** Replaces saved keys in a command's output, its streamed updates and its
 * errors: every string anywhere in the result (its content, details and
 * structured output), longest key first so a key inside another goes too.
 * Images stay whole. The daemon refuses keys shorter than eight characters. */
export function hider(secrets: string[]) {
  const keys = [...new Set(secrets.filter(secret => typeof secret === 'string' && secret.length >= 4))].sort((a, b) => b.length - a.length);
  const text = (value: string) => keys.reduce((out, key) => out.split(key).join(HIDDEN), value);
  const walk = (value: any, depth: number): any => {
    if (typeof value === 'string') return text(value);
    if (depth > 32 || !value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => walk(item, depth + 1));
    if (value.type === 'image') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [text(key), walk(item, depth + 1)]));
  };
  return <T>(value: T): T => (keys.length ? walk(value, 0) : value);
}

/** Whether a section's frozen computers let it use a computer's terminal. A
 * section frozen before computers had this computer's terminal only. */
export function frozenTerminal(computer: string, computers: any[] | undefined): boolean {
  if (!Array.isArray(computers)) return computer === 'host';
  return computers.some(item => item?.id === computer && item?.terminal === true);
}

/** The computer a bash call runs on: the one it names, or the first of the
 * section's frozen computers with a terminal. A section frozen before
 * computers runs on this computer, as it always did. */
export function terminalComputer(input: any, computers: any[] | undefined): string {
  const named = typeof input?.computer === 'string' ? input.computer.trim() : '';
  if (named) return named;
  if (!Array.isArray(computers)) return 'host';
  return computers.find(computer => computer?.terminal === true)?.id ?? 'host';
}

// Whether an MCP tool is read-only in Auto mode. Explicit MCP annotations always
// win; when a server omits annotations, obvious read-only tool names run freely
// while anything ambiguous or mutating goes through Auto Review.
const MCP_READ_PREFIX = /^(get|list|search|read|find|fetch|describe|show|view|lookup|count|inspect|whoami|status|info)($|[_-]|[A-Z])/;
const MCP_WRITE_TOKEN = /(?:^|[_-])(and|or|create|add|new|insert|write|edit|update|patch|put|post|set|delete|remove|rm|drop|destroy|clear|purge|send|reply|publish|deploy|merge|rebase|commit|push|force|reset|revert|checkout|fork|close|reopen|resolve|archive|unarchive|trash|move|rename|copy|share|invite|grant|revoke|run|exec|execute|eval|call|trigger|start|stop|restart|kill|terminate|pay|buy|purchase|transfer|charge|approve|reject|sign|login|logout|sync|import|export|upload|submit|mutate|modify|change|toggle|enable|disable|install|uninstall|mark|label|unlabel|tag|untag|assign|unassign|ack|acknowledge|star|unstar|pin|unpin|comment|react|mute|unmute|flag|unflag|subscribe|unsubscribe|follow|unfollow|bookmark|lock|unlock|replace|upsert|save|store|append|prepend|apply|cancel|abort|schedule|complete|dismiss|notify|notification|generate|restore|undo|redo)(?:$|[_-])/;
export function mcpReadOnly(toolName: string, tool?: any, notion = false): boolean {
  if (tool?.annotations?.readOnlyHint === false || tool?.annotations?.destructiveHint === true) return false;
  if (tool?.annotations?.readOnlyHint === true) return true;
  const match = /^mcp__[^_]+(?:_[^_]+)*__(.+)$/.exec(toolName) ?? /^mcp__.*?__(.+)$/.exec(toolName);
  const local = match?.[1] ?? toolName;
  // Pi normalizes Notion's hyphenated names. Only trust aliases on its own server.
  if (notion && ['notion_search', 'notion_fetch', 'notion_connector_search'].includes(local)) return true;
  if (!MCP_READ_PREFIX.test(local)) return false;
  const normalized = local.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return !MCP_WRITE_TOKEN.test(normalized);
}

// The actions of each Google, Microsoft and Mac app tool that only read; the gate
// treats every other action as a change. Kept in step with `TOOLS` in
// runtime_workspace.rs, where a test holds the two together.
export const ACCOUNT_READS: Record<string, string[]> = {
  hexbot_calendar: ['list', 'calendars'],
  hexbot_tasks: ['lists', 'list'],
  hexbot_drive: ['search', 'read', 'download'],
  hexbot_documents: ['search', 'read'],
  hexbot_spreadsheets: ['search', 'read'],
  hexbot_presentations: ['search', 'read'],
  hexbot_contacts: ['search', 'read'],
  hexbot_apple_notes: ['search', 'read'],
};
const ACCOUNT_NAMES: Record<string, string> = {
  hexbot_calendar: 'Calendar', hexbot_tasks: 'Tasks', hexbot_drive: 'Files',
  hexbot_documents: 'Documents', hexbot_spreadsheets: 'Spreadsheets', hexbot_presentations: 'Presentations',
  hexbot_contacts: 'Contacts', hexbot_apple_notes: 'Notes',
};
// What a change does, as its approval card words it: the tool, the action,
// then what it was given, with long text cut short.
export const accountChange = (tool: string, input: any) => {
  const {action, account, ...rest} = input ?? {};
  const short = (value: any): any => typeof value === 'string' && value.length > 120 ? value.slice(0, 120) + '…'
    : Array.isArray(value) ? value.length > 6 ? [...value.slice(0, 6).map(short), `… ${value.length - 6} more`] : value.map(short)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, short(item)]))
    : value;
  const details = Object.entries(rest).filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? short(value) : JSON.stringify(short(value))}`).join(', ');
  const text = `${ACCOUNT_NAMES[tool] ?? tool}${account ? ` (${account})` : ''}: ${action ?? 'change'}${details ? ` · ${details}` : ''}`;
  return text.length > 600 ? text.slice(0, 600) + '…' : text;
};
const NEVER_WRITTEN = 'Credential and system configuration files are never written by tools.';
// credential-policy.json "write": deny entries are credential stores that tools
// never write; ask entries (shell profiles, login items) prompt in Manual and
// Auto; fileDeny entries (system configuration) are denied to the file tools.
export function hostWriteTier(input: string, cwd: string, fileTool = false): 'deny' | 'ask' | undefined {
  const targets = [resolve(cwd, expandHome(input)), canonicalPath(input, cwd)];
  const tiers = [['deny', 'deny'], [fileTool ? 'deny' : 'ask', 'fileDeny'], ['ask', 'ask']] as const;
  for (const [tier, list] of tiers) {
    for (const root of (credentialPolicy.write[list] as string[]).flatMap(policyRoots)) {
      if (targets.some(target => under(target, root) || under(target, canonicalPath(root, cwd)))) return tier;
    }
  }
}
// A configured hook directory may be a symlink out of the destination repository.
function fileScan(input: string, path: string, cwd: string, outputs: string[] = []) {
  return workspaceProtected([cwd, ...outputs], undefined, true, {filePaths:[resolve(cwd, expandHome(input)), path]});
}
// Inside the home only the daemon-chosen output folders are writable, never the cwd.
export function writeDenial(input: string, cwd: string, home: string, outputs: string[] = [], scan?: WorkspaceScan): string | undefined {
  const path = canonicalPath(input, cwd);
  scan ??= fileScan(input, path, cwd, outputs);
  for (let parent = path; dirname(parent) !== parent; parent = dirname(parent)) {
    if (gitDirectory(parent)) return 'Git metadata is read-only. Use an approved full_access command.';
  }
  // A repository config can name any folder as its hooks path. One that holds a
  // writable root (hooksPath = / or the home) would refuse every write, so it is
  // ignored here as it is in the sandboxes; the folders it can name outside the
  // workspace stay refused.
  const roots = [cwd, ...outputs, tmpdir(), '/tmp'].map(root => canonicalPath(root, cwd));
  const git = scan.git.filter(target => !roots.some(root => within(root, [target]) && fold(root) !== fold(target)));
  if (git.some(root => under(path, root) || under(root, path))) return 'Git metadata is read-only. Use an approved full_access command.';
  if (protectedPath(path, home, outputs)) return 'This path is protected. Use the soul or memory tool for bot notes.';
  if (hostWriteTier(input, cwd, true) === 'deny') return NEVER_WRITTEN;
}
function protectedHomePath(path: string, home: string, writable: string[]): boolean {
  const root = canonicalPath(home, process.cwd());
  path = canonicalPath(path, process.cwd());
  // Runtime selection and immutable builds must never become an output exception.
  if (managedRuntimeRoots(home).some(managed => under(path, managed) || under(managed, path))) return true;
  return under(path, root) && !writable.some(p => {
    const allowed = canonicalPath(p, process.cwd());
    return allowed !== root && under(allowed, root) && under(path, allowed);
  });
}
export function protectedPath(path: string, home: string, writable: string[] = []): boolean {
  path = canonicalPath(path, process.cwd());
  return protectedHomePath(path, home, writable) || path.split(sep).some(part => secretFileName(part) || ['.git', 'node_modules', '.ssh'].includes(fold(part)));
}
export function shellEnvironment(env: NodeJS.ProcessEnv, fullAccess = false): NodeJS.ProcessEnv {
  // Explicit inheritance prevents unfamiliar connector keys and runtime injection
  // variables (BASH_ENV, NODE_OPTIONS, etc.) from reaching code children. The
  // daemon applies the same list from credential-policy.json to its children.
  const inherited = new Set((credentialPolicy.environment as string[]).map(name => name.toUpperCase()));
  // Ordinary commands receive an agent only from their own Vault lease.
  if (!fullAccess) inherited.delete('SSH_AUTH_SOCK');
  if (process.platform === 'win32') for (const name of credentialPolicy.windowsEnvironment) inherited.add(name.toUpperCase());
  return Object.fromEntries(Object.entries(env).filter(([name]) => inherited.has(name.toUpperCase()) || /^LC_/i.test(name)));
}

export function escapeMcpValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(/\$/g, '$$$$').replace(/^!/, '$!')]));
}
