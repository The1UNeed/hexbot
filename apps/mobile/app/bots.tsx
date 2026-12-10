import { useAppScreens } from '../App'
import { Pushed } from '../src/shell/PhoneStack'

/** Every bot's profile, scheduled jobs, and all rooms. */
export default function Bots() {
  return (
    <Pushed background="grouped" testID="library-bar" title="Bots & jobs">
      {useAppScreens().library}
    </Pushed>
  )
}
