import { requireOptionalNativeModule } from 'expo'

import type { Alerts } from './alerts'

export const alerts = requireOptionalNativeModule<Alerts>('HexbotAlerts')
