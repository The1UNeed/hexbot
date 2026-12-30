export { approvalHelp } from './approvals'
export {
  DeviceAuthError,
  DeviceProofError,
  isDeviceProofCode,
  type PairingReply,
  readDeviceProofError
} from './device-proof-error'
export { DeviceRoutes, firstAnswer, type RouteHints, type SocketTicket } from './device-routes'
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
export * from './notification-sounds'
export { replyPlace } from './reply-place'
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

/** Keep automatic reads with large tool results from delaying other replies on slow links. */
export const SCROLL_HISTORY_BYTES = 192 * 1024
export { buildHermesWebSocketUrl } from './websocket-url'
