/** Hexbot's frozen session tools and approval bridge. Pi owns the agent loop. */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, lstatSync, readlinkSync, statSync, existsSync } from 'node:fs';
import { resolve, dirname, basename, relative, sep, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createBashTool, createReadTool, createWriteTool, createEditTool, createGrepTool, createFindTool, createLsTool, createLocalBashOperations } from '@earendil-works/pi-coding-agent';
import {credentialPolicy, fold, isolatedCommand, isolationAvailable, policyRegex, policyRoots, userHomes, managedRuntimeRoots, requireSupportedExecution, WINDOWS_ISOLATION_UNAVAILABLE, privateKeyName, probeIsolation, readDenied, secretFileName, gitDirectory, SCAN_REASON, SCAN_FILE_REASON, within, workspaceProtected, lockedGit, scanFailureReason, type WorkspaceScan} from './isolation.ts';
import { registerAcp } from './acp.ts';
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
function fileOperations(ctx: any, callId: string, tool: string, target: string, snapshot: any) {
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
      const result = await request(tool === 'edit' ? 'edit_commit' : 'write', {content:Buffer.from(content,'utf8').toString('base64'), ...(parent ? {parent, opened:version} : {})});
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
  let scanEpoch = 0;
  let activeExecutions = 0;
  let activeGates = 0;
  const pendingExternalCalls = new Set<string>();
  pi.on('turn_end', async (event: any, ctx: any) => {
    allowedCalls.clear();
    pendingExternalCalls.clear();
    scanEpoch++;
    lastError = event.message?.stopReason === 'error' ? String(event.message.errorMessage ?? '') : undefined;
    iterations++;
    if (Number.isFinite(maxTurns) && maxTurns > 0 && iterations >= maxTurns && event.message?.stopReason === 'toolUse') {
      limitReached = true;
      await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_turn_limit', args: {limit: maxTurns}}));
      ctx.abort();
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
  const refresh = async (ctx: any) => { live = {...config, ...await bridge(ctx, 'hexbot_session_settings')}; };
  // Resolve credentials in memory on the first prompt. RPC cannot answer a
  // bridge request during session_start, before its stdin reader is attached.
  let mcpRegistered = false;
  let mcpState = '';
  const mcpRegistrations = new Map<string, {revision: string, notion: boolean}>();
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
    for (const {name, config: entry, revision, error} of servers) {
      if (error) { ctx.ui.notify(error, 'warning'); continue; }
      if (mcpRegistrations.has(name) && mcpRegistrations.get(name)?.revision === revision) continue;
      try {
        const resolved = {...entry, ...(entry.env && {env: escapeMcpValues(entry.env)}), ...(entry.headers && {headers: escapeMcpValues(entry.headers)})};
        pi.registerMcpServer(name, resolved);
        mcpRegistrations.set(name, {revision, notion: entry.url === 'https://mcp.notion.com/mcp'});
        sessionAllowed.delete(`mcp:${name}`);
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
  // Approval modes follow Codex. Auto ('smart'): commands run in a sandbox with
  // no network that writes only to the workspace, and the file tools write freely
  // inside it. Manual: the sandbox is read-only and every file change asks. Off
  // (Bypass): no approval prompts or sandbox. Revocation still applies. A command
  // that needs more sets full_access; Auto reviews it before asking the user.
  const workspaceRoots = () => [live.cwd ?? config.cwd, ...live.outputDirs ?? [], tmpdir(), '/tmp'];
  const workspace = () => live.approvalMode === 'manual' ? [] : workspaceRoots();
  const inWorkspace = (path: string) => {
    const target = canonicalPath(path, process.cwd());
    return workspaceRoots().some(root => under(target, canonicalPath(root, process.cwd())));
  };
  type Level = 'none' | 'base' | 'confined';
  type AllowedCall = {mode: string, cwd: string, level: Level, target?: string, overwrites?: boolean, computer?: string, vault?: Record<string, unknown>, connector?: {name: string, input: string}, scan?: WorkspaceScan, scanRoots?: string[], scanEpoch?: number};
  const sameRoots = (a?: string[], b?: string[]) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);
  const levelFor = (input: any): Level => live.approvalMode === 'off' ? 'none' : input?.full_access === true ? 'base' : 'confined';
  // What the gate allowed for each call: the mode it decided under, how bash
  // runs, and the file it checked. Pi may gate several calls before running
  // them, so execution refuses a call whose mode or target has changed since.
  const allowedCalls = new Map<string, AllowedCall>();
  const wrapped = new Set<string>();
  const sessionAllowed = new Set<string>();
  const computerOf = (input: any) => terminalComputer(input, config.computers);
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
    const batched = allowedCalls.size > 0 || pendingExternalCalls.size > 0 || activeExecutions > 0 || activeGates > 0;
    const epoch = ++scanEpoch;
    activeGates++;
    try {
      const allowed: AllowedCall = {mode: live.approvalMode, cwd: live.cwd ?? config.cwd, level: levelFor(event.input),
        ...(event.toolName === 'bash' ? {computer: computerOf(event.input)} : {})};
      const denial = await check(event, ctx, call => Object.assign(allowed, call), epoch, batched);
      if (!denial && event.toolCallId) {
        if (wrapped.has(event.toolName) || allowed.connector) allowedCalls.set(event.toolCallId, allowed);
        else pendingExternalCalls.add(event.toolCallId);
      }
      return denial;
    } finally {
      activeGates--;
    }
  };
  const check = async (event: any, ctx: any, checked: (call: Partial<AllowedCall>) => void = () => {}, epoch?: number, batched = false) => {
    const askUser = async (event: any, ctx: any, ask: {key: string, command: string, reason: string, once?: boolean, input?: any}) => {
      const mcp = event.toolName.startsWith('mcp__');
      const cwd = live.cwd ?? config.cwd;
      if (live.canAsk === false) return {block: true, reason: 'This action needs approval. Run it in a visible section.'};
      const mode = live.approvalMode;
      // In Auto the daemon's reviewer answers routine steps outside the sandbox
      // one at a time, so a grant remembered in another mode does not cover them.
      // Host configuration uses user approvals; incomplete scans ask every time.
      const review = mode === 'smart' && !ask.once && (REVIEWED.includes(ask.key) || ask.key.startsWith('mcp:') || ask.key.startsWith('connector:') || ask.key.endsWith(':review'));
      if (sessionAllowed.has(ask.key) && !ask.once && !review) return;
      // The reviewer reads the whole input the tool will run with, not the card's preview,
      // and uses the model Pi runs now, which is the fallback after the primary failed.
      const overwrites = review && event.toolName === 'write' ? existsSync(ask.command) : undefined;
      if (overwrites !== undefined) checked({overwrites});
      const model = ctx.model ? {model: {provider: ctx.model.provider, model: ctx.model.id}} : {};
      // A command on another computer is reviewed where it runs: that
      // computer, from its home folder, not the daemon's workspace.
      const elsewhere = event.toolName === 'bash' ? computerOf(event.input) : 'host';
      const input = ask.input ?? event.input;
      const reviewInput = elsewhere === 'host' ? input : {...input, computer: elsewhere};
      const reviewCwd = elsewhere === 'host' ? cwd : `${live.computersNow?.find((item: any) => item?.id === elsewhere)?.name ?? elsewhere} (computer ${elsewhere}), from its home folder`;
      const reviewed = review ? {review: true, input: reviewInput, cwd: reviewCwd, ...model, ...overwrites !== undefined ? {overwrites} : {}} : {};
      // Waiting on an interactive prompt or Auto review can outlive any pending scan snapshot.
      scanEpoch++;
      const choice = await ctx.ui.select('__HEXBOT_APPROVAL__' + JSON.stringify({tool: event.toolName, command: ask.command, reason: ask.reason, ...reviewed}),
        ask.once ? ['once', 'deny'] : ['once', 'session', 'deny']);
      scanEpoch++;
      checked({scan: undefined, scanRoots: undefined, scanEpoch: undefined});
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
      if (choice === 'session' && !ask.once && !review) sessionAllowed.add(ask.key);
      else if (choice !== 'once' && choice !== 'session' && choice !== 'always') return {block: true, reason: 'The user denied this action.'};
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
    if (!['bash', 'read', 'grep', 'find', 'ls', 'write', 'edit'].includes(event.toolName) && !browser && !mcp && !resource && !script && !connector && !account) return;
    try {
      await refresh(ctx);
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
      if (computer !== undefined && (!frozenTerminal(computer, config.computers) || (Array.isArray(live.computersNow)
        && !live.computersNow.some((item: any) => item?.id === computer && item?.terminal === true)))) {
        // No terminal this conversation can reach, such as the bots' computer
        // when it can't run: say so rather than naming a computer.
        const none = Array.isArray(config.computers) && !config.computers.some((item: any) => item?.terminal === true);
        return {block: true, reason: none
          ? "No computer with a terminal is available in this conversation (the bots' computer is off or can't run here). Tell the user; they change it in Settings, Environments."
          : `You can't use the terminal of ${computer}. Your Computers list says what you may use; the user changes it in Settings, Environments.`};
      }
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
      const remote = computer !== undefined && computer !== 'host';
      if (remote && event.input?.full_access === true) return {block: true, reason: `full_access is only for this computer's sandbox. Run the command on ${computer} without it.`};
      if (live.approvalMode === 'off') return;
      if (remote) {
        const name = live.computersNow?.find((item: any) => item?.id === computer)?.name ?? computer;
        let remoteAsk: {key: string, command: string, reason: string, once?: boolean} | undefined;
        if (computer === 'vm') {
          if (live.approvalMode !== 'smart') remoteAsk = {key: 'computer:vm', command: event.input.command, reason: "Manual mode asks before commands on the bots' computer; Allow for now lets the rest of this conversation's run."};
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
      const cwd = live.cwd ?? config.cwd;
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
        if (['write', 'edit'].includes(event.toolName)) {
          const roots = [cwd, ...live.outputDirs ?? []];
          const scan = workspaceProtected(roots);
          if (!batched && epoch !== undefined) checked({scan, scanRoots: roots, scanEpoch: epoch});
          const denial = writeDenial(input, cwd, live.home, live.outputDirs, scan);
          if (denial) return {block: true, reason: denial};
          if (live.approvalMode === 'manual') ask = {key: 'file', command: path, reason: 'Manual mode asks before every file change.'};
          else if (hostWriteTier(input, cwd) === 'ask') ask = {key: 'file:host-config', command: path, reason: 'This changes a shell profile, login item or other host configuration file.'};
          else if (!inWorkspace(path)) ask = {key: 'file:outside', command: path, reason: 'This changes a file outside the workspace.'};
          // An incomplete scan is about this destination alone, so it asks every
          // time and never widens what the section already allows.
          const uncertain = scan.failure ?? (scan.exhausted ? SCAN_FILE_REASON : undefined);
          if (uncertain) ask = {key: ask?.key ?? 'file:scan', command: path, reason: ask ? `${ask.reason} ${uncertain}` : uncertain, once: true};
        }
      }
      if (event.toolName === 'bash') {
        if (!isolationAvailable()) {
          // Requesting full access cannot bypass the missing-sandbox user card.
          ask = {key: 'shell:unsandboxed', command: event.input.command, reason: 'Hexbot has no OS sandbox on this system, so this command can read and change any file you can. Install bubblewrap and restart the daemon to restore isolation.'};
        } else if (event.input.full_access === true) {
          const why = typeof event.input.reason === 'string' && event.input.reason.trim() ? event.input.reason.trim() : 'No reason given.';
          ask = {key: 'shell:full-access', command: event.input.command, reason: 'Run outside the sandbox, with internet access and writes outside the workspace. ' + why};
        }
      }
      if (vaultAsk) {
        // One card for both: a command without a sandbox still asks the user.
        ask = !ask ? vaultAsk : ask.key === 'shell:unsandboxed'
          ? {...ask, reason: `${vaultAsk.reason} ${ask.reason}`, once: true}
          : {...vaultAsk, reason: `${vaultAsk.reason} ${ask.reason}`};
      }
      if (process.platform === 'linux' && event.toolName === 'bash' && levelFor(event.input) === 'confined' && isolationAvailable()) {
        try {
          const roots = [cwd, ...live.outputDirs ?? []];
          const scan = workspaceProtected(roots);
          if (!batched && epoch !== undefined) checked({scan, scanRoots: roots, scanEpoch: epoch});
          if (scan.exhausted || scan.failure) return {block: true, reason: scan.exhausted ? SCAN_REASON : scanFailureReason(scan)};
          // A missing hooks folder that would pin a whole repository read-only, or a
          // replaceable link to Git metadata, asks instead.
          lockedGit(scan, workspace().filter(existsSync).map(root => realpathSync(root)).filter(root => root !== '/tmp'), true);
        }
        catch (error: any) { return {block: true, reason: error.message}; }
      }
      if (browser) ask = {key: 'browser_console', command: event.input.expression, reason: 'This runs code in a web page.'};
      if (!ask) return;
      return await askUser(event, ctx, ask);
    } catch {
      return {block: true, reason: 'The approval settings could not be checked. Try again.'};
    }
  };
  // The user's own commands and the code runtime's terminal have no full_access.
  const spawnFor = (level: Level, command: string, scan?: WorkspaceScan) => level === 'none' ? command :
    isolatedCommand(command, live.home, live.outputDirs, level === 'confined' ? workspace() : undefined, [live.cwd ?? config.cwd, ...live.outputDirs ?? []], scan);
  const sandboxNote = () => live.approvalMode === 'manual'
    ? '[The command ran in the read-only sandbox, without internet access. If it failed for that reason, run it again with full_access and a reason.]'
    : `[The command ran in the sandbox, without internet access and with writes only in ${live.cwd ?? config.cwd}, its output folders, and temporary folders. If it failed for that reason, run it again with full_access and a reason.]`;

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
    const options = (level: Level = 'confined', extra?: Record<string, string>, scan?: WorkspaceScan) => name === 'bash' ? {spawnHook: (c: any) => level === 'none'
      ? (extra ? {...c, env: {...c.env, ...extra}} : c)
      : {...c, command: spawnFor(level, c.command, scan), env: {...shellEnvironment(c.env), ...extra}}} : {};
    const tool = factory(config.cwd, options());
    const definition = name === 'bash' ? {
      description: tool.description + (process.platform === 'win32'
        ? ' On this computer (host), Windows is unsupported: Auto and Manual refuse local tools, including full_access. In Bypass this is Pi\'s Bash shell, such as Git Bash, with no sandbox; there, use Bash syntax, not cmd.exe or PowerShell syntax. Other computers use their own shell, as your Computers list says.'
        : ' On this computer (host), commands run in a sandbox that blocks internet access and writes outside the workspace; when a command needs either, set full_access and give a short reason on the first try.') +
        ' Name another computer from your Computers list in computer to run the command there instead.',
      parameters: {type: 'object', properties: {
        command: {type: 'string', description: 'Shell command to execute'},
        timeout: {type: 'number', description: 'Timeout in seconds. On this computer there is no default; on other computers it is 120 by default and at most 1800, so start longer jobs in the background.'},
        computer: {type: 'string', description: 'Which computer to run on, by its id in your Computers list. Leave it out for the first one listed with a terminal.'},
        full_access: {type: 'boolean', description: "On this computer (host): run outside the sandbox, with internet access and writes outside the workspace. The user may be asked first."},
        reason: {type: 'string', description: 'With full_access: one short sentence, shown to the user, saying why the command needs it.'},
        // Only where the vault is offered, so rooms, threads and delegates keep the schema they started with.
        ...(vaultOffered ? {vault: {type: 'array', items: {type: 'string'}, description: "On this computer (host): ids of API keys and SSH keys from hexbot_vault list that the command needs. Each API key is set as its environment variable and each SSH key is loaded into an ssh-agent for this command only; you never see them, and they are hidden from the output. A command that reaches the network, as SSH and most API calls do, also needs full_access. The user may be asked first."}} : {})
      }, required: ['command']}
    } : {};
    pi.registerTool({...tool, ...definition, async execute(id: string, args: any, signal: any, update: any, ctx: any) {
      const allowed = allowedCalls.get(id);
      allowedCalls.delete(id);
      activeExecutions++;
      try {
        if (ctx) await refresh(ctx);
        const scanValid = activeExecutions === 1 && allowedCalls.size === 0 && pendingExternalCalls.size === 0 && activeGates === 0 && allowed?.scanEpoch !== undefined && allowed.scanEpoch === scanEpoch;
        scanEpoch++;
        const elsewhere = name === 'bash' && terminalComputer(args, config.computers) !== 'host';
        if (!bypass() && !elsewhere) requireSupportedExecution();
        if (!allowed || allowed.mode !== live.approvalMode) throw new Error('The approval mode changed before this ran. Try again.');
        if (allowed.cwd !== (live.cwd ?? config.cwd)) throw new Error('The working directory changed before this ran. Try again.');
        const cwd = live.cwd ?? config.cwd;
        if (name === 'bash') {
          const computer = terminalComputer(args, config.computers);
          if (computer !== allowed.computer) throw new Error('The computer changed before this ran. Try again.');
          if (!frozenTerminal(computer, config.computers) || (Array.isArray(live.computersNow) && !live.computersNow.some((item: any) => item?.id === computer && item?.terminal === true)))
            throw new Error(`You can't use the terminal of ${computer} any more.`);
          if (computer !== 'host') {
            // The daemon runs it on the bots' computer or the user's computer.
            // The mode the gate decided under goes with it: the daemon refuses
            // the command if the mode changed before it could run.
            const result = await bridge(ctx, 'hexbot_terminal', {computer, command: args.command, mode: allowed.mode, ...(typeof args.timeout === 'number' ? {timeout: args.timeout} : {}), ...(vaultIds(args).length ? {vault: vaultIds(args)} : {})});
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
              const host = !Array.isArray(live.computersNow) || live.computersNow.some((item: any) => item?.id === 'host' && item?.terminal === true);
              if (allowed.mode !== live.approvalMode || allowed.cwd !== (live.cwd ?? config.cwd) || !frozenTerminal('host', config.computers) || !host)
                throw new Error("The approval mode, working directory or this computer's terminal changed before this ran. Try again.");
            }
            const scan = scanValid && !lease && level === 'confined' && sameRoots(allowed.scanRoots, [cwd, ...live.outputDirs ?? []]) ? allowed.scan : undefined;
            const raw = await factory(cwd, {...options(level, lease?.env, scan), ...operations}).execute(id, {command: args.command, timeout: args.timeout}, signal,
              update && lease ? (partial: any) => update(hide(partial)) : update);
            const result = hide(raw);
            if (level === 'confined' && result.isError) result.content.push({type: 'text', text: sandboxNote()});
            return result;
          } catch (error: any) {
            const message = hide(String(error?.message ?? error));
            if (level !== 'confined' || !/Command exited with code/.test(message)) throw lease ? new Error(message) : error;
            throw new Error(message + '\n\n' + sandboxNote());
          } finally {
            if (lease) await bridge(ctx, 'hexbot_vault_release', {lease: lease.lease}).catch(() => {});
          }
        }
        if (bypass()) return await factory(cwd, options()).execute(id, args, signal, ['grep', 'find', 'ls'].includes(name) ? undefined : update);
        // Pass the checked canonical target to Pi too: its lexical normalization
        // of '..' must not select a different file after a symlink was checked.
        const path = canonicalPath(args.path ?? '.', cwd);
        if (credentialPath(resolve(cwd, args.path ?? '.'), live.home) || credentialPath(path, live.home)) throw new Error('Credential files are private.');
        if (['write', 'edit'].includes(name)) {
          // The approval covered the file the gate resolved, not a link swapped in since.
          if (path !== allowed.target) throw new Error('The file changed after it was checked. Try again.');
          if (allowed.overwrites !== undefined && existsSync(path) !== allowed.overwrites) throw new Error('The file changed after it was reviewed. Try again.');
          const scan = scanValid && sameRoots(allowed.scanRoots, [cwd, ...live.outputDirs ?? []]) ? allowed.scan : undefined;
          const denial = writeDenial(args.path ?? '.', cwd, live.home, live.outputDirs, scan);
          if (denial) throw new Error(denial);
        }
        args = {...args, path};
        // Reuse the same read-deny roots for every candidate and the output filter.
        const denied = readDenied();
        // Avoid streaming unfiltered search output.
        const operations = ['write','edit'].includes(name) ? {operations:fileOperations(ctx, id, name, path, {
          approvalMode:live.approvalMode, cwd, outputDirs:live.outputDirs ?? [], fileWorkdir:live.fileWorkdir, fileEpoch:live.fileEpoch,
        })} : options();
        const result = await factory(cwd, operations).execute(id, args, signal, ['grep', 'find', 'ls'].includes(name) ? undefined : update);
        if (['grep', 'find', 'ls'].includes(name)) {
          const base = statSync(path).isDirectory() ? path : dirname(path);
          return sanitizeSearchResult(result, name, base, live.home, denied);
        }
        return result;
      } finally {
        activeExecutions--;
        scanEpoch++;
      }
    }});
  }
  pi.on('user_bash', async (event: any, ctx: any) => {
    // A user's own ! command always runs here, so it is gated as this computer's.
    const denial = await gate({toolName: 'bash', input: {command: event.command, computer: 'host'}}, ctx);
    if (denial) return {result: {output: denial.reason, exitCode: 1, cancelled: false, truncated: false}};
    const level = levelFor({});
    const approvedCwd = live.cwd ?? config.cwd;
    return {operations: {exec: async (command: string, cwd: string, opts: any) => {
      activeExecutions++;
      scanEpoch++;
      try {
        await refresh(ctx);
        if (level !== levelFor({}) || approvedCwd !== (live.cwd ?? config.cwd)) throw new Error('The approval mode or working directory changed before this ran. Try again.');
        if (level !== 'none') requireSupportedExecution();
        const {createLocalBashOperations} = await import('@earendil-works/pi-coding-agent');
        if (level === 'none') return await createLocalBashOperations().exec(command, live.cwd ?? cwd, opts);
        return await createLocalBashOperations().exec(spawnFor(level, command), live.cwd ?? cwd, {...opts, env: shellEnvironment(opts.env ?? process.env)});
      } finally {
        activeExecutions--;
        scanEpoch++;
      }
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
    const raw = await ctx.ui.input('__HEXBOT_TOOL__' + JSON.stringify({name: 'hexbot_provider_auth', args: {provider, base_url: ctx.model?.baseUrl}}));
    if (!raw) throw new Error('Provider authentication interrupted');
    const reply = JSON.parse(raw);
    if (reply.error) throw new Error(reply.error);
    Object.assign(event.headers, reply.result?.headers ?? {});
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
  let stopped = false;
  pi.on('session_before_compact', (event: any) => {
    // Pi checks a full context again before the stopped run begins.
    if (stopped && event.reason !== 'manual') return {cancel: true};
    compactSignal = event.signal;
  });
  pi.on('input', async (event: any, ctx: any) => {
    if (event.streamingBehavior) return;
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
      await new Promise<void>(done => ctx.compact({onComplete: () => done(), onError: () => done()}));
      stopped = compactSignal?.aborted === true;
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
      await refresh(ctx);
      fastModel = live.fast === true ? live.model : undefined;
      await registerMcp(ctx);
      await selectModel(ctx);
    } catch (error: any) {
      if (!error?.interrupted) ctx.ui.notify(`Could not load this bot's latest settings, so this message uses the previous ones.\n${error?.message ?? error}`, 'warning');
    }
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
  pi.on('agent_settled', () => { requested = false; allowedCalls.clear(); pendingExternalCalls.clear(); scanEpoch++; });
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
  const finishCall = (event: any) => {
    scanEpoch++;
    if (event?.toolCallId) {
      allowedCalls.delete(event.toolCallId);
      pendingExternalCalls.delete(event.toolCallId);
    }
  };
  pi.on('tool_result', finishCall);
  pi.on('tool_execution_end', finishCall);
  for (const tool of config.tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.label ?? tool.name,
      description: tool.description,
      parameters: tool.parameters ?? tool.inputSchema ?? { type: 'object', properties: {} },
      async execute(id: string, args: any, signal: AbortSignal | undefined, _update: any, ctx: any) {
        activeExecutions++;
        scanEpoch++;
        try {
          if (signal?.aborted) throw new Error('Tool interrupted');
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
            const answer = await ctx.ui.input('__HEXBOT_CLARIFY__' + JSON.stringify(args));
            return { content: [{ type: 'text', text: answer ?? 'The question was cancelled.' }], details: {} };
          }
          let name = tool.name;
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
        } finally {
          activeExecutions--;
          scanEpoch++;
          allowedCalls.delete(id);
          pendingExternalCalls.delete(id);
        }
      }
    });
  }
}

// Filenames can contain grep's line delimiters too (for example owl-2-beta).
// Check every possible path prefix, including text nested in truncation details.
export function sanitizeSearchResult(value: any, name: string, base: string, home: string, denied = readDenied()): any {
  const seen = new Map<string, boolean>();
  const blocked = (path: string) => {
    let result = seen.get(path);
    if (result === undefined) {
      const lexical = resolve(base, path);
      if (credentialPath(lexical, home, denied)) result = true;
      else {
        const canonical = canonicalPath(path, base);
        result = canonical !== lexical && credentialPath(canonical, home, denied);
      }
      seen.set(path, result);
    }
    return result;
  };
  const sanitize = (part: any): any => {
    if (typeof part === 'string') return part.split('\n').filter(line => {
      const paths = name === 'grep' ? [...line.matchAll(/(:\d+:|-\d+-)/g)].map(match => line.slice(0, match.index)) : [line.replace(/\/$/, '')];
      return !paths.some(blocked);
    }).join('\n');
    if (Array.isArray(part)) return part.map(sanitize);
    if (part && typeof part === 'object') return Object.fromEntries(Object.entries(part).map(([key, item]) => [key, sanitize(item)]));
    return part;
  };
  return sanitize(value);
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
  const full = expanded.startsWith(sep) ? expanded : cwd ? (cwd.endsWith(sep) ? cwd + expanded : cwd + sep + expanded) : expanded;
  if (full) {
    try { return realpathSync.native(full); }
    catch { /* Fall back to component walk for ENOENT, dangling links, trailing '/' on files, or '..'. */ }
  }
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
const CREDENTIAL_ROOTS_TTL = 5000;
const CREDENTIAL_ROOTS_MAX = 64;
type ProtectedRoots = {at: number, ssh: string[], stores: string[]};
const protectedRootsCache = new Map<string, ProtectedRoots>();
const homeRootCache = new Map<string, {at: number, canonical: string}>();
function protectedRoots(): ProtectedRoots {
  requireSupportedExecution();
  const homes = userHomes();
  const cua = process.env.HEXBOT_CUA_HOME ?? '';
  const cuaBase = cua && !cua.startsWith(sep) ? process.cwd() : '';
  const key = JSON.stringify([homes, cua, cuaBase]);
  const now = Date.now();
  const cached = protectedRootsCache.get(key);
  if (cached && now >= cached.at && now - cached.at < CREDENTIAL_ROOTS_TTL) return cached;
  const addBoth = (set: Set<string>, root: string) => {
    set.add(root);
    try { set.add(canonicalPath(root, process.cwd())); } catch { /* Keep the name. */ }
  };
  const ssh = new Set<string>();
  for (const user of homes) addBoth(ssh, join(user, '.ssh'));
  const stores = new Set<string>();
  for (const user of homes) for (const local of credentialPolicy.user as string[]) addBoth(stores, join(user, local));
  if (cua) addBoth(stores, cua);
  for (const store of (credentialPolicy.write.deny as string[]).flatMap(policyRoots)) addBoth(stores, store);
  const entry: ProtectedRoots = {at: now, ssh: [...ssh], stores: [...stores]};
  if (protectedRootsCache.size >= CREDENTIAL_ROOTS_MAX) protectedRootsCache.delete(protectedRootsCache.keys().next().value!);
  protectedRootsCache.set(key, entry);
  return entry;
}
function canonicalHomeRoot(home: string): string {
  const expanded = expandHome(home);
  const key = expanded.startsWith(sep) ? expanded : JSON.stringify([expanded, process.cwd()]);
  const now = Date.now();
  const cached = homeRootCache.get(key);
  if (cached && now >= cached.at && now - cached.at < CREDENTIAL_ROOTS_TTL) return cached.canonical;
  const canonical = canonicalPath(home, process.cwd());
  if (homeRootCache.size >= CREDENTIAL_ROOTS_MAX) homeRootCache.delete(homeRootCache.keys().next().value!);
  homeRootCache.set(key, {at: now, canonical});
  return canonical;
}
export function credentialPath(path: string, home: string, denied = readDenied()): boolean {
  const lexical = resolve(path);
  path = canonicalPath(path, process.cwd());
  if (lexical !== path && credentialName(lexical, home, denied)) return true;
  return credentialName(path, home, denied);
}
function credentialName(path: string, home: string, denied: string[]): boolean {
  const {ssh, stores} = protectedRoots();
  for (const dir of ssh) {
    if (under(path, dir) && (fold(dirname(path)) !== fold(dir) || privateKeyName(basename(path)))) return true;
  }
  // User auth stores, moved Cua folder, and write-deny credential stores (~/.aws, ~/.netrc).
  if (stores.some(store => under(path, store))) return true;
  if (denied.some(store => under(path, store))) return true;
  const name = basename(path);
  if (secretFileName(name)) {
    try { if (!statSync(path).isDirectory()) return true; } catch { return true; }
  }

  if (!home) throw new Error('Hexbot home is unavailable');
  const resolvedHome = resolve(home);
  const root = under(path, resolvedHome) ? resolvedHome : canonicalHomeRoot(home);
  const local = relative(fold(root), fold(path)).split(sep).join('/');
  return !local.startsWith('../') && (policyRegex(credentialPolicy.basename).test(name) || policyRegex(credentialPolicy.home).test(local));
}
// Steps outside the sandbox that Auto's reviewer may let through; connected tools and connector changes too.
const REVIEWED = ['shell:full-access', 'file:outside', 'browser_console'];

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
// Inside the home only the daemon-chosen output folders are writable, never the cwd.
export function writeDenial(input: string, cwd: string, home: string, outputs: string[] = [], scan = workspaceProtected([cwd, ...outputs])): string | undefined {
  const path = canonicalPath(input, cwd);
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
export function shellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Explicit inheritance prevents unfamiliar connector keys and runtime injection
  // variables (BASH_ENV, NODE_OPTIONS, etc.) from reaching code children. The
  // daemon applies the same list from credential-policy.json to its children.
  const inherited = new Set((credentialPolicy.environment as string[]).map(name => name.toUpperCase()));
  if (process.platform === 'win32') for (const name of credentialPolicy.windowsEnvironment) inherited.add(name.toUpperCase());
  return Object.fromEntries(Object.entries(env).filter(([name]) => inherited.has(name.toUpperCase()) || /^LC_/i.test(name)));
}

export function escapeMcpValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(/\$/g, '$$$$').replace(/^!/, '$!')]));
}
