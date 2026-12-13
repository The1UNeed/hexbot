import { Select } from '../../components/ui/select'
import { Switch } from '../../components/ui/switch'
import { providerModels } from '../../lib/api'
import { reasoningOptions, runningLevel } from '../../lib/reasoning'
import type { ModelOption, Provider, ReasoningEffort, Settings } from '../../lib/types'
import { Row } from '../bot-settings/shared'

export interface ModelChoice {
  label: string
  model: ModelOption
  value: string
}

/** Keep the capabilities from the same list that populated the picker. */
export async function loadModelChoices(providers: Provider[]): Promise<ModelChoice[]> {
  const lists = await Promise.all(
    providers.map(async provider => {
      const models = await providerModels(provider.id).catch(() => [])

      return models.map(model => ({
        label: `${provider.label} · ${model.label}`,
        model,
        value: `${provider.id}/${model.id}`
      }))
    })
  )

  return lists.flat()
}

export type ModelDefaults = Pick<Settings, 'default_fast' | 'default_reasoning_effort'>

export function DefaultModelOptions({
  className,
  model,
  onChange,
  settings
}: {
  className?: string
  model?: ModelOption
  onChange: (patch: ModelDefaults) => void
  settings: ModelDefaults | null
}) {
  if (!model || !settings) {
    return null
  }

  const levels = reasoningOptions(model)

  return (
    <>
      {'default_reasoning_effort' in settings && levels.length > 1 ? (
        <Row
          className={className}
          control={
            <div className="w-[min(260px,42vw)]">
              <Select
                label="Reasoning"
                onValueChange={value =>
                  onChange({ default_reasoning_effort: value as ReasoningEffort })
                }
                options={levels}
                value={runningLevel(settings.default_reasoning_effort ?? 'medium', model)}
              />
            </div>
          }
          title="Reasoning"
        />
      ) : null}
      {model.fast && typeof settings.default_fast === 'boolean' ? (
        <Row
          className={className}
          control={
            <Switch
              aria-label="Fast mode"
              checked={settings.default_fast}
              onCheckedChange={fast => onChange({ default_fast: fast })}
            />
          }
          description="Faster replies cost more per token."
          title="Fast mode"
        />
      ) : null}
    </>
  )
}
