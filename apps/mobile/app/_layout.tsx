import App from '../App'
import { PhoneStack } from '../src/shell/PhoneStack'

/** Android: one stack of Hexbot's own screens (`src/shell/PhoneStack.tsx`). */
export default function RootLayout() {
  return (
    <App>
      <PhoneStack />
    </App>
  )
}
