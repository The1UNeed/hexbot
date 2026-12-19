import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'

import { AppShell } from '../app/app-shell'
import { SettingsShell } from '../components/ui/settings-shell'
import { useRoomOrLeave } from '../lib/room-or-leave'

const RoomSettingsPanel = lazy(() =>
  import('../app/room-settings').then(module => ({ default: module.RoomSettingsPanel }))
)

export const Route = createFileRoute('/r/$room_/settings')({ component: RoomSettingsDialog })

function RoomSettingsDialog() {
  const { room: roomId } = Route.useParams()
  const navigate = useNavigate()
  const room = useRoomOrLeave(roomId, 'refresh')

  const close = () => void navigate({ params: { room: roomId }, to: '/r/$room' })

  return (
    <>
      <AppShell />
      <SettingsShell
        closeLabel="Close room settings"
        label={`${room?.name ?? 'Room'} settings`}
        onClose={close}
        width="narrow"
      >
        {room ? (
          <Suspense fallback={<p className="p-10 text-muted">Loading…</p>}>
            <RoomSettingsPanel room={room} />
          </Suspense>
        ) : (
          <p className="p-10 text-muted">Loading…</p>
        )}
      </SettingsShell>
    </>
  )
}
