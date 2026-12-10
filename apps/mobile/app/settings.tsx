import { useAppScreens } from '../App'
import { Pushed } from '../src/shell/PhoneStack'

/** The daemon and every settings area. */
export default function Settings() {
  return (
    <Pushed background="grouped" testID="settings-bar" title="Settings">
      {useAppScreens().settings}
    </Pushed>
  )
}
