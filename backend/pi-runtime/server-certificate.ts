/** Model requests to a server whose own certificate the user trusted. */
import { createRequire } from 'node:module';

/** Dispatchers by origin, each accepting one certificate and no other. */
const trusted = new Map<string, {certificate: string, agent: any}>();
let installed: any;

function trustingAgent(undici: any, certificate: string) {
  // No cached sessions: a resumed one would skip showing the certificate.
  const connect = undici.buildConnector({allowH2: false, rejectUnauthorized: false, maxCachedSessions: 0});
  // A client can emit "error" when a reply is stopped midway; the reply already
  // reports it, and with no listener it would end Pi.
  const quiet = (dispatcher: any) => dispatcher.on('error', () => {});
  const client = (origin: any, options: any) => quiet(new undici.Client(origin, options));
  const factory = (origin: any, options: any) => quiet(new undici.Pool(origin, {...options, factory: client}));
  const agent = new undici.Agent({factory, connect(options: any, callback: any) {
    connect(options, (error: any, socket: any) => {
      // Checked before the request, with its key and messages, is written.
      if (!error && socket.getPeerCertificate?.().fingerprint256 !== certificate) {
        socket.destroy();
        error = new Error("The server's certificate is not the one you trusted. Open Settings, Providers and test the server.");
      }
      callback(error, error ? null : socket);
    });
  }});
  // fetch would send the message again to wherever a redirect points, which
  // this certificate says nothing about. The daemon follows none either.
  class NoRedirect extends undici.DecoratorHandler {
    onResponseStart(controller: any, status: number, ...rest: any[]) {
      if ([301, 302, 303, 307, 308].includes(status)) return controller.abort(new Error('The server redirected the request to another address.'));
      return super.onResponseStart(controller, status, ...rest);
    }
  }
  return agent.compose((dispatch: any) => (options: any, handler: any) => dispatch(options, new NoRedirect(handler)));
}

/**
 * Trust `certificate`, a SHA-256 fingerprint, for requests to `baseUrl`'s
 * origin alone; none trusts public authorities again. Called before each
 * request, so an open chat follows Settings, and with none when the daemon
 * cannot say, as Pi sends the request even when a header hook fails.
 */
export function trustServer(baseUrl: string | undefined, certificate: string | null | undefined): void {
  if (!baseUrl || (!certificate && !trusted.size)) return;
  const {origin} = new URL(baseUrl);
  const known = trusted.get(origin);
  if (known && known.certificate !== certificate) {
    trusted.delete(origin);
    known.agent.close().catch(() => {});
  }
  if (!certificate) return;
  // Pi's own undici, which it also gives to fetch.
  const undici = createRequire(process.argv[1])('undici');
  if (!trusted.has(origin)) trusted.set(origin, {certificate, agent: trustingAgent(undici, certificate)});
  // Pi replaces the global dispatcher when its settings load.
  if (undici.getGlobalDispatcher() === installed) return;
  installed = undici.getGlobalDispatcher().compose((dispatch: any) => (options: any, handler: any) => {
    const server = trusted.get(String(options.origin));
    return server ? server.agent.dispatch(options, handler) : dispatch(options, handler);
  });
  undici.setGlobalDispatcher(installed);
}
