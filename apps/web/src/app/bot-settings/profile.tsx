import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'

import { Button } from '../../components/ui/button'
import type { Bot } from '../../lib/types'
import { DuplicateDialog, useCanDuplicate } from '../roster/duplicate-dialog'

import { Group, Heading, IdentityFields, ProfileFace, Row, type SaveBot } from './shared'

export function ProfileTab({ bot, onSave }: { bot: Bot; onSave: SaveBot }) {
  const navigate = useNavigate()
  const canDuplicate = useCanDuplicate(bot)
  const [duplicating, setDuplicating] = useState(false)

  return (
    <div>
      <Heading description="How this bot appears in the roster and in rooms.">Profile</Heading>
      <div className="space-y-8">
        <ProfileFace bot={bot} />
        <IdentityFields bot={bot} onSave={onSave} />
        {canDuplicate ? (
          <Group>
            <Row
              control={
                <Button onClick={() => setDuplicating(true)} size="sm">
                  Duplicate…
                </Button>
              }
              description="A new bot with the same soul, face, model, skills and tools, and none of its chat or memory."
              title="Duplicate this bot"
            />
          </Group>
        ) : null}
      </div>
      <DuplicateDialog
        bot={duplicating ? bot : null}
        onClose={() => setDuplicating(false)}
        onCreated={(copy, section) =>
          void navigate({
            params: { bot: copy.name, section: section.id },
            to: '/b/$bot/s/$section'
          })
        }
      />
    </div>
  )
}
