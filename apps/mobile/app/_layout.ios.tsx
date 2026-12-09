import App from '../App'
import { useSplitLayout } from '../src/shell/layout'
import { PhoneStack } from '../src/shell/PhoneStack'
import { SplitView } from '../src/shell/SplitView'

/**
 * iOS: the list beside the chat where there is room (iPad, iPhone Duo open),
 * placed by SwiftUI's split view; otherwise the same stack of Hexbot's own
 * screens as Android.
 */
export default function RootLayout() {
  const split = useSplitLayout()

  return <App>{split ? <SplitView /> : <PhoneStack />}</App>
}
