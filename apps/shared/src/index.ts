export {
  DeviceAuthError,
  DeviceProofError,
  isDeviceProofCode,
  type PairingReply,
  readDeviceProofError
} from './device-proof-error'
export { DeviceRoutes, type RouteHints, type SocketTicket } from './device-routes'
export {
  type ConnectionState,
  type GatewayClientOptions,
  type GatewayEvent,
  type GatewayEventName,
  JsonRpcGatewayClient,
  JsonRpcGatewayError,
  type LinkState,
  type RequestOptions
} from './json-rpc-gateway'
export {
  sendUsageEvent,
  USAGE_CAPTURE_URL,
  USAGE_DOCS_URL,
  type UsageContext,
  usageDay,
  usageEvent,
  type UsageProperties,
  type UsageSurface
} from './usage-data'
export { buildHermesWebSocketUrl } from './websocket-url'

/** Keep automatic reads with large tool results from delaying other replies on slow links. */
export const SCROLL_HISTORY_BYTES = 192 * 1024
